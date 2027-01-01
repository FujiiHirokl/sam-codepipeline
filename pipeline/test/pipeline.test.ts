import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { DeployTargetStack } from '../lib/deploy-target-stack.js';
import { PipelineStack } from '../lib/pipeline-stack.js';
import type { PipelineConfig } from '../lib/types.js';

const DEV = '111111111111';
const PROD = '222222222222';

const config: PipelineConfig = {
  pipelineAccount: '000000000000',
  region: 'ap-northeast-1',
  connectionArn: 'arn:aws:codeconnections:ap-northeast-1:000000000000:connection/x',
  owner: 'myorg',
  repo: 'my-sam-app',
  services: [
    { name: 'users', path: 'services/users', parameters: { prod: { LogLevel: 'WARN' } } },
    { name: 'orders', path: 'services/orders', extraTriggerPaths: ['shared/**'] },
  ],
  branches: [
    { branch: 'develop', targets: [{ name: 'dev', account: DEV }] },
    {
      branch: 'main',
      targets: [
        { name: 'stg', account: DEV },
        { name: 'prod', account: PROD, requireApproval: true, approvalEmails: ['ops@example.com'] },
      ],
    },
  ],
  deployTarget: { cloudFormationExecutionManagedPolicies: ['AWSLambda_FullAccess'] },
};

function synth(c: PipelineConfig = config) {
  const stack = new PipelineStack(new App(), 'SamPipelines', {
    env: { account: c.pipelineAccount, region: c.region },
    config: c,
  });
  return Template.fromStack(stack);
}

type Pipeline = {
  Properties: {
    Name: string;
    Stages: { Name: string; Actions: Record<string, unknown>[]; BeforeEntry?: unknown }[];
    Triggers: unknown[];
  };
};
function pipeline(t: Template, name: string): Pipeline['Properties'] {
  const found = Object.values(
    t.findResources('AWS::CodePipeline::Pipeline', { Properties: { Name: name } }),
  ) as Pipeline[];
  if (!found[0]) throw new Error(`pipeline ${name} not found`);
  return found[0].Properties;
}

describe('PipelineStack', () => {
  it('サービス × ブランチごとにパイプラインを作る', () => {
    const t = synth();
    t.resourceCountIs('AWS::CodePipeline::Pipeline', 4);
    for (const name of ['users-develop', 'users-main', 'orders-develop', 'orders-main']) {
      expect(pipeline(t, name)).toBeDefined();
    }
    t.hasResourceProperties('AWS::CodePipeline::Pipeline', {
      PipelineType: 'V2',
      ExecutionMode: 'QUEUED',
    });
  });

  it('対象ブランチの、サービスのディレクトリが変わったときだけ起動する', () => {
    expect(pipeline(synth(), 'orders-main').Triggers).toEqual([
      expect.objectContaining({
        ProviderType: 'CodeStarSourceConnection',
        GitConfiguration: expect.objectContaining({
          Push: [
            {
              Branches: { Includes: ['main'] },
              FilePaths: { Includes: ['services/orders/**', 'shared/**'] },
            },
          ],
        }),
      }),
    ]);
  });

  it('Build は型チェック・テストのあとに、サービスの esbuild で sam build する', () => {
    const projects = synth().findResources('AWS::CodeBuild::Project', {
      Properties: { Description: 'sam build: users (main)' },
    });
    const spec = JSON.parse(Object.values(projects)[0]?.Properties.Source.BuildSpec);
    expect(spec.phases.pre_build.commands).toEqual([
      'npm ci --prefix services/users',
      'npm run typecheck --prefix services/users',
      'npm test --prefix services/users',
    ]);
    expect(spec.phases.build.commands[0]).toContain('services/users/node_modules/.bin');
    expect(spec.phases.build.commands[0]).toContain(
      'sam build --parallel --template-file services/users/template.yaml',
    );
  });

  it('デプロイ先ごとに Plan → Deploy の順で並ぶ', () => {
    const names = pipeline(synth(), 'users-main').Stages.map((s) => s.Name);
    expect(names).toEqual([
      'Source',
      'Build',
      'Plan-stg',
      'Deploy-stg',
      'Plan-prod',
      'Deploy-prod',
    ]);
  });

  it('Deploy ステージは変更セットに変更があるときだけ入り、なければスキップする', () => {
    const deploy = pipeline(synth(), 'users-main').Stages.find((s) => s.Name === 'Deploy-prod');
    expect(deploy?.BeforeEntry).toEqual({
      Conditions: [
        {
          Result: 'SKIP',
          Rules: [
            expect.objectContaining({
              RuleTypeId: expect.objectContaining({ Provider: 'VariableCheck' }),
              Configuration: {
                Variable: '#{Plan_prod.HAS_CHANGES}',
                Value: 'true',
                Operator: 'EQ',
              },
            }),
          ],
        },
      ],
    });
  });

  it('承認ありのデプロイ先は、承認 → 変更セット実行の順になる', () => {
    const stages = pipeline(synth(), 'users-main').Stages;
    const prod = stages.find((s) => s.Name === 'Deploy-prod');
    expect(prod?.Actions.map((a) => [a.Name, a.RunOrder])).toEqual([
      ['Approve', 1],
      ['ExecuteChangeSet', 2],
    ]);
    expect(JSON.stringify(prod?.Actions[0])).toContain('#{Plan_prod.CHANGE_SUMMARY}');
    // 承認画面のレビュー用 URL から変更セットを開ける
    expect(JSON.stringify(prod?.Actions[0])).toContain('"ExternalEntityLink":"#{Plan_prod.CHANGESET_URL}"');
    // 実行するのは Plan で作った変更セット
    expect(JSON.stringify(prod?.Actions[1])).toContain('#{Plan_prod.CHANGESET_ARN}');

    const stg = stages.find((s) => s.Name === 'Deploy-stg');
    expect(stg?.Actions.map((a) => a.Name)).toEqual(['ExecuteChangeSet']);
  });

  it('Plan は出力変数を名前空間 Plan_<target> で公開する', () => {
    const plan = pipeline(synth(), 'users-main').Stages.find((s) => s.Name === 'Plan-prod');
    expect(plan?.Actions[0]).toMatchObject({ Name: 'CreateChangeSet', Namespace: 'Plan_prod' });
  });

  /** 説明が prefix で始まる CodeBuild プロジェクトの buildspec と環境変数 */
  function project(t: Template, prefix: string) {
    const found = Object.values(
      t.findResources('AWS::CodeBuild::Project', {
        Properties: { Description: Match.stringLikeRegexp(`^${prefix}`) },
      }),
    )[0];
    if (!found) throw new Error(`project ${prefix} not found`);
    const spec = JSON.parse(found.Properties.Source.BuildSpec);
    const script = (spec.phases.build.commands as string[])
      .map((c) => c.match(/^echo '([^']+)' \| base64 -d/)?.[1])
      .filter((b): b is string => !!b)
      .map((b) => Buffer.from(b, 'base64').toString('utf8'))
      .join('\n');
    return { json: JSON.stringify(found), spec, script };
  }

  it('Plan は Plan ロールで変更セットを作り、デプロイ先のスタック・パラメータを持つ', () => {
    const { json, spec, script } = project(synth(), 'plan: users-prod ');
    expect(json).toContain(`:iam::${PROD}:role/sam-pipeline-plan`);
    expect(json).not.toContain('sam-pipeline-deploy');
    expect(json).toContain(`:iam::${PROD}:role/sam-pipeline-cfn-execution`);
    expect(json).toContain(`sam-pipeline-artifacts-${PROD}-ap-northeast-1`);
    expect(json).toContain('"Value":"users-prod"');
    expect(json).toContain('LogLevel');
    expect(spec.env['exported-variables']).toEqual([
      'HAS_CHANGES',
      'CHANGESET_ARN',
      'CHANGESET_URL',
      'CHANGE_SUMMARY',
    ]);
    // スクリプトは埋め込まれていて、変更セットを実行しない
    expect(script).toContain('create-change-set');
    expect(script).not.toContain('execute-change-set');
  });

  it('Deploy は Deploy ロールで変更セットを実行するだけ', () => {
    const { json, script } = project(synth(), 'deploy: users-prod ');
    expect(json).toContain(`:iam::${PROD}:role/sam-pipeline-deploy`);
    expect(json).toContain('"TimeoutInMinutes":90');
    expect(script).toContain('execute-change-set');
    expect(script).not.toContain('create-change-set');
  });

  it('ブランチ上のスクリプトは使わない（Build の成果物に含めない）', () => {
    const { spec } = project(synth(), 'sam build: users \\(main\\)');
    expect(spec.artifacts.files).toEqual(['.aws-sam/build/**/*']);
    expect(JSON.stringify(synth().toJSON())).not.toContain('pipeline/scripts');
  });

  it('埋め込むスクリプトの改行は LF にそろえる（Windows で合成しても壊れない）', () => {
    const scripts = Object.values(synth().findResources('AWS::CodeBuild::Project'))
      .map((p) => JSON.stringify(p.Properties.Source.BuildSpec).match(/echo '([A-Za-z0-9+/=]+)'/)?.[1])
      .filter((s) => s !== undefined)
      .map((s) => Buffer.from(s, 'base64').toString('utf8'));
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      expect(script).toMatch(/^#!\/usr\/bin\/env bash\n/);
      expect(script).not.toContain('\r');
    }
  });

  it('Build はソースマップから一時ディレクトリのパスを取り除く', () => {
    const { spec } = project(synth(), 'sam build: users \\(main\\)');
    expect(spec.phases.build.commands[1]).toMatch(/sed -i -E .*tmp\[a-z0-9_\]\{8\}/);
  });

  it('各 CodeBuild はそのデプロイ先の、その役割のロールだけを引き受けられる', () => {
    const policies = synth().findResources('AWS::IAM::Policy');
    const assumeOf = (idPart: string) =>
      Object.entries(policies)
        .filter(([id]) => id.includes(idPart))
        .flatMap(([, p]) => p.Properties.PolicyDocument.Statement)
        .filter((s: { Action: unknown }) => s.Action === 'sts:AssumeRole')
        .map((s: { Resource: unknown }) => JSON.stringify(s.Resource));
    expect(assumeOf('usersmainPlanprod')).toEqual([
      expect.stringContaining(`:iam::${PROD}:role/sam-pipeline-plan`),
    ]);
    expect(assumeOf('usersmainDeployprod')).toEqual([
      expect.stringContaining(`:iam::${PROD}:role/sam-pipeline-deploy`),
    ]);
  });

  it('メールは EventBridge → Lambda で日本語にして SNS から送る', () => {
    const t = synth({ ...config, notifications: { emails: ['team@example.com'] } });
    t.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'team@example.com',
    });
    t.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.codepipeline'],
        'detail-type': ['CodePipeline Pipeline Execution State Change'],
        detail: Match.objectLike({ state: ['FAILED'] }),
      },
    });
    t.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.codepipeline'],
        'detail-type': ['CodePipeline Action Execution State Change'],
        detail: Match.objectLike({ state: ['STARTED'], type: { category: ['Approval'] } }),
      },
    });
    t.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Environment: { Variables: { TOPIC_ARN: Match.anyValue() } },
    });
    // メールだけなら CodeStar の通知ルール（生の JSON が届く）は作らない
    t.resourceCountIs('AWS::CodeStarNotifications::NotificationRule', 0);
  });

  it('通知 Lambda はこのスタックのパイプラインの実行履歴だけを読める', () => {
    const t = synth({ ...config, notifications: { emails: ['team@example.com'] } });
    const statements = Object.values(t.findResources('AWS::IAM::Policy'))
      .flatMap((p) => p.Properties.PolicyDocument.Statement)
      .filter((st: { Action: unknown }) => st.Action === 'codepipeline:ListActionExecutions');
    expect(statements).toHaveLength(1);
    expect(JSON.stringify(statements[0].Resource)).not.toContain('"*"');
  });

  it('Slack を設定すると Chatbot 向けの通知ルールを作る', () => {
    const t = synth({
      ...config,
      notifications: {
        slackChannelConfigurationArn:
          'arn:aws:chatbot::000000000000:chat-configuration/slack-channel/team',
      },
    });
    t.resourceCountIs('AWS::CodeStarNotifications::NotificationRule', 4);
    t.hasResourceProperties('AWS::CodeStarNotifications::NotificationRule', {
      EventTypeIds: [
        'codepipeline-pipeline-pipeline-execution-failed',
        'codepipeline-pipeline-manual-approval-needed',
      ],
      Targets: [
        {
          TargetType: 'AWSChatbotSlack',
          TargetAddress: 'arn:aws:chatbot::000000000000:chat-configuration/slack-channel/team',
        },
      ],
    });
    t.resourceCountIs('AWS::Lambda::Function', 0);
  });

  it('notifications を省略すると通知を作らない', () => {
    const t = synth();
    t.resourceCountIs('AWS::CodeStarNotifications::NotificationRule', 0);
    t.resourceCountIs('AWS::Events::Rule', 0);
  });

  describe('設定のバリデーション', () => {
    const t = { name: 'dev', account: DEV };
    it.each<[string, Partial<PipelineConfig>]>([
      ['services が空', { services: [] }],
      ['サービス名が重複', { services: [config.services[0]!, config.services[0]!] }],
      [
        'アカウント ID が不正',
        { branches: [{ branch: 'main', targets: [{ ...t, account: '1' }] }] },
      ],
      [
        '同じスタックを複数ブランチからデプロイ',
        {
          branches: [
            { branch: 'develop', targets: [t] },
            { branch: 'feature', targets: [t] },
          ],
        },
      ],
      [
        '承認なしで通知先',
        { branches: [{ branch: 'main', targets: [{ ...t, approvalEmails: ['a@b.c'] }] }] },
      ],
      [
        '存在しないデプロイ先のパラメータ',
        { services: [{ name: 'users', path: 'services/users', parameters: { qa: { A: 'b' } } }] },
      ],
    ])('%s ならエラー', (_, override) => {
      expect(() => synth({ ...config, ...override })).toThrow(/pipeline の設定に誤り/);
    });
  });
});

describe('DeployTargetStack', () => {
  const t = Template.fromStack(
    new DeployTargetStack(new App(), 'Target', {
      env: { account: PROD, region: 'ap-northeast-1' },
      pipelineAccount: '000000000000',
      pipelineStackName: 'SamPipelines',
      cloudFormationExecutionManagedPolicies: ['AWSLambda_FullAccess'],
      stackNamePatterns: ['users-*'],
    }),
  );

  const roleStatements = (roleName: string) => {
    const [roleId] = Object.keys(
      t.findResources('AWS::IAM::Role', { Properties: { RoleName: roleName } }),
    );
    return Object.values(t.findResources('AWS::IAM::Policy'))
      .filter((p) => JSON.stringify(p.Properties.Roles).includes(`"${roleId}"`))
      .flatMap((p) => p.Properties.PolicyDocument.Statement as Record<string, unknown>[]);
  };
  const actionsOf = (roleName: string) =>
    roleStatements(roleName)
      .filter((s) => s.Effect === 'Allow')
      .flatMap((s) => [s.Action].flat() as string[]);

  it('CloudFormation 実行ロールは SAM の変換だけを呼べる（スタックの変更セットは作れない）', () => {
    const stmts = roleStatements('sam-pipeline-cfn-execution').filter(
      (s) => s.Effect === 'Allow' && [s.Action].flat().includes('cloudformation:CreateChangeSet'),
    );
    expect(stmts).toHaveLength(1);
    expect(JSON.stringify(stmts[0].Resource)).toContain(':aws:transform/Serverless-2016-10-31');
  });

  it('パイプラインと同じ名前のロールとバケットを作る', () => {
    for (const name of ['sam-pipeline-plan', 'sam-pipeline-deploy', 'sam-pipeline-cfn-execution']) {
      t.hasResourceProperties('AWS::IAM::Role', { RoleName: name });
    }
    t.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: `sam-pipeline-artifacts-${PROD}-ap-northeast-1`,
    });
  });

  it('Plan ロールは変更セットを作れるが実行できない。Deploy ロールは実行だけ', () => {
    expect(actionsOf('sam-pipeline-plan')).toContain('cloudformation:CreateChangeSet');
    expect(actionsOf('sam-pipeline-plan')).not.toContain('cloudformation:ExecuteChangeSet');
    expect(actionsOf('sam-pipeline-deploy')).toContain('cloudformation:ExecuteChangeSet');
    expect(actionsOf('sam-pipeline-deploy')).not.toContain('cloudformation:CreateChangeSet');
    expect(actionsOf('sam-pipeline-deploy').some((a) => a.startsWith('s3:'))).toBe(false);
  });

  it('引き受けられるのはパイプラインスタックが作ったロールだけ', () => {
    for (const name of ['sam-pipeline-plan', 'sam-pipeline-deploy']) {
      const role = Object.values(
        t.findResources('AWS::IAM::Role', { Properties: { RoleName: name } }),
      )[0];
      const json = JSON.stringify(role?.Properties.AssumeRolePolicyDocument);
      expect(json).toContain(':iam::000000000000:root');
      expect(json).toContain('aws:PrincipalArn');
      expect(json).toContain(':iam::000000000000:role/SamPipelines-*');
    }
  });

  it('Plan ロールは他アカウントの S3 バケットにアクセスできない', () => {
    expect(roleStatements('sam-pipeline-plan')).toContainEqual(
      expect.objectContaining({
        Effect: 'Deny',
        Condition: { StringNotEquals: { 's3:ResourceAccount': PROD } },
      }),
    );
  });

  it('コードは消さず、テンプレートだけ期限で消す', () => {
    t.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({ Prefix: 'templates/', ExpirationInDays: 30 }),
        ]),
      },
    });
    const rules = JSON.stringify(t.findResources('AWS::S3::Bucket'));
    expect(rules.match(/ExpirationInDays/g)).toHaveLength(1);
  });

  it('デプロイロールが触れるスタックは指定したパターンだけ、PassRole は CloudFormation 向けだけ', () => {
    const json = JSON.stringify(t.findResources('AWS::IAM::Policy'));
    expect(json).toContain(':stack/users-*/*');
    expect(roleStatements('sam-pipeline-deploy')).toContainEqual(
      expect.objectContaining({
        Action: 'iam:PassRole',
        Condition: { StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } },
      }),
    );
  });

  it('テンプレートが作るロールには権限の境界を必須にする', () => {
    t.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: 'sam-pipeline-boundary',
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Action: ['iam:*', 'organizations:*', 'account:*', 'cloudformation:*'],
          }),
          // cdk bootstrap のロールを経由して境界を抜けられないようにする
          Match.objectLike({
            Effect: 'Deny',
            Action: 'sts:AssumeRole',
            Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::*:role/cdk-*']] },
          }),
        ]),
      },
    });
    const cfn = roleStatements('sam-pipeline-cfn-execution');
    const sids = cfn.filter((s) => s.Effect === 'Deny').map((s) => s.Sid);
    expect(sids).toEqual(
      expect.arrayContaining([
        'RolesMustHaveBoundary',
        'KeepBoundary',
        'ProtectBoundaryPolicy',
        'ProtectPipelineRoles',
        'PassOnlyOwnRoles',
        'NoGroups',
        'NoUsers',
      ]),
    );
    expect(cfn.find((s) => s.Sid === 'NoGroups')?.Action).toEqual([
      'iam:CreateGroup',
      'iam:PutGroupPolicy',
      'iam:AttachGroupPolicy',
    ]);
    const mustHave = cfn.find((s) => s.Sid === 'RolesMustHaveBoundary');
    expect(mustHave?.Action).toContain('iam:CreateRole');
    expect(JSON.stringify(mustHave?.Condition)).toContain('iam:PermissionsBoundary');
    // 渡せるロールはこのリポジトリのスタックが作ったものだけ
    expect(JSON.stringify(cfn.find((s) => s.Sid === 'PassOnlyOwnRoles'))).toContain(
      ':role/users-*',
    );
  });

  it('enforcePermissionsBoundary: false なら境界を作らない', () => {
    const t2 = Template.fromStack(
      new DeployTargetStack(new App(), 'Target2', {
        env: { account: PROD, region: 'ap-northeast-1' },
        pipelineAccount: '000000000000',
        pipelineStackName: 'SamPipelines',
        cloudFormationExecutionManagedPolicies: ['AWSLambda_FullAccess'],
        stackNamePatterns: ['users-*'],
        enforcePermissionsBoundary: false,
      }),
    );
    t2.resourceCountIs('AWS::IAM::ManagedPolicy', 0);
  });
});
