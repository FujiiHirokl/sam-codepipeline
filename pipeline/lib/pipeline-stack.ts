import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as chatbot from 'aws-cdk-lib/aws-chatbot';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as actions from 'aws-cdk-lib/aws-codepipeline-actions';
import * as notifications from 'aws-cdk-lib/aws-codestarnotifications';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventTargets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import {
  artifactBucketName,
  type BranchConfig,
  CFN_EXECUTION_ROLE_NAME,
  DEPLOY_ROLE_NAME,
  type DeployTarget,
  PLAN_ROLE_NAME,
  type PipelineConfig,
  type ServiceConfig,
  sanitize,
  stackNameOf,
  validateConfig,
} from './types.js';

/**
 * scripts/common.sh + scripts/<name>.sh を連結し、buildspec に埋め込むコマンドにする。
 * ソース（ブランチ）上のスクリプトは使わない: ブランチに push できる人が
 * スクリプトを書き換えて、承認前に変更セットを実行するといったことをできなくするため。
 */
function embeddedScript(name: 'plan' | 'execute'): string {
  const dir = join(import.meta.dirname, '../scripts');
  const script = [
    readFileSync(join(dir, 'common.sh'), 'utf8'),
    readFileSync(join(dir, `${name}.sh`), 'utf8'),
  ]
    .join('\n')
    // Windows でチェックアウトすると改行が CRLF になり、CodeBuild の bash で動かないので LF にそろえる
    .replaceAll('\r\n', '\n');
  const encoded = Buffer.from(script, 'utf8').toString('base64');
  return `echo '${encoded}' | base64 -d > /tmp/${name}.sh && bash /tmp/${name}.sh`;
}

export interface PipelineStackProps extends StackProps {
  readonly config: PipelineConfig;
}

/**
 * パイプラインアカウントに置くスタック。「サービス × ブランチ」ごとにパイプラインを作る。
 */
export class PipelineStack extends Stack {
  /** `<service>/<branch>` → パイプライン */
  public readonly pipelines: Record<string, codepipeline.Pipeline> = {};

  constructor(scope: Construct, id: string, props: PipelineStackProps) {
    super(scope, id, props);
    validateConfig(props.config);
    const slack = props.config.notifications?.slackChannelConfigurationArn
      ? chatbot.SlackChannelConfiguration.fromSlackChannelConfigurationArn(
          this,
          'Slack',
          props.config.notifications.slackChannelConfigurationArn,
        )
      : undefined;

    for (const service of props.config.services) {
      for (const branch of props.config.branches) {
        const p = new ServiceBranchPipeline(this, `${service.name}-${sanitize(branch.branch)}`, {
          config: props.config,
          service,
          branch,
        });
        this.pipelines[`${service.name}/${branch.branch}`] = p.pipeline;

        // Slack は AWS Chatbot の形式で通知する（メールは下の日本語通知）
        if (slack) {
          new notifications.NotificationRule(p, 'Notify', {
            source: p.pipeline,
            events: [
              codepipeline.PipelineNotificationEvents.PIPELINE_EXECUTION_FAILED,
              codepipeline.PipelineNotificationEvents.MANUAL_APPROVAL_NEEDED,
            ],
            targets: [slack],
            detailType: notifications.DetailType.FULL,
          });
        }
      }
    }

    if (props.config.notifications?.emails?.length) {
      this.createMailNotifications(props.config.notifications.emails);
    }
  }

  /**
   * 失敗・承認待ちを日本語のメールで通知する。
   * EventBridge でパイプラインのイベントを受け、Lambda が本文（変更内容・レビュー URL・
   * 失敗したアクションとログなど）を組み立てて SNS に送る。
   */
  private createMailNotifications(emails: string[]) {
    const topic = new sns.Topic(this, 'Notifications', {
      displayName: 'sam-pipeline',
      enforceSSL: true,
    });
    for (const email of emails) {
      topic.addSubscription(new subscriptions.EmailSubscription(email));
    }

    const fn = new lambdaNodejs.NodejsFunction(this, 'NotifyFunction', {
      description: 'sam-pipeline: パイプラインのイベントを日本語のメールにして送る',
      entry: join(import.meta.dirname, '../lambda/notify.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(30),
      environment: { TOPIC_ARN: topic.topicArn },
      logGroup: new logs.LogGroup(this, 'NotifyFunctionLogs', {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      bundling: { format: lambdaNodejs.OutputFormat.ESM, minify: true, target: 'node22' },
    });
    topic.grantPublish(fn);

    const pipelines = Object.values(this.pipelines);
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['codepipeline:ListActionExecutions'],
        resources: pipelines.map((p) => p.pipelineArn),
      }),
    );

    const pipelineNames = pipelines.map((p) => p.pipelineName);
    const target = new eventTargets.LambdaFunction(fn, { retryAttempts: 2 });
    new events.Rule(this, 'NotifyFailedRule', {
      description: 'sam-pipeline: パイプラインの実行失敗',
      eventPattern: {
        source: ['aws.codepipeline'],
        detailType: ['CodePipeline Pipeline Execution State Change'],
        detail: { pipeline: pipelineNames, state: ['FAILED'] },
      },
      targets: [target],
    });
    new events.Rule(this, 'NotifyApprovalRule', {
      description: 'sam-pipeline: 手動承認の待ち',
      eventPattern: {
        source: ['aws.codepipeline'],
        detailType: ['CodePipeline Action Execution State Change'],
        detail: { pipeline: pipelineNames, state: ['STARTED'], type: { category: ['Approval'] } },
      },
      targets: [target],
    });
  }
}

interface ServiceBranchPipelineProps {
  readonly config: PipelineConfig;
  readonly service: ServiceConfig;
  readonly branch: BranchConfig;
}

/**
 * 1 サービス × 1 ブランチのパイプライン。
 *
 *   Source → Build → [Plan-<target> → Deploy-<target>] × デプロイ先
 *
 * - Plan:   デプロイ先のロールで変更セットを作成し、HAS_CHANGES などを出力変数で返す
 * - Deploy: HAS_CHANGES が true のときだけ実行（false ならステージごとスキップ）。
 *           承認が必要なら承認 → Plan で作った変更セットをそのまま実行する
 */
class ServiceBranchPipeline extends Construct {
  public readonly pipeline: codepipeline.Pipeline;

  constructor(scope: Construct, id: string, props: ServiceBranchPipelineProps) {
    super(scope, id);
    const { config, service, branch } = props;
    const templatePath = `${service.path}/${service.templateFile ?? 'template.yaml'}`;
    const buildImage = codebuild.LinuxBuildImage.STANDARD_7_0;

    const sourceOutput = new codepipeline.Artifact('Source');
    const buildOutput = new codepipeline.Artifact('Build');

    const source = new actions.CodeStarConnectionsSourceAction({
      actionName: 'GitHub',
      connectionArn: config.connectionArn,
      owner: config.owner,
      repo: config.repo,
      branch: branch.branch,
      output: sourceOutput,
    });

    this.pipeline = new codepipeline.Pipeline(this, 'Pipeline', {
      pipelineName: `${service.name}-${sanitize(branch.branch)}`,
      pipelineType: codepipeline.PipelineType.V2,
      // 実行を順番に処理する。ただし、ロックはステージ単位なので、承認待ち（Deploy）の間も次の実行は
      // Plan まで進み、承認待ちの変更セットを削除する。先の実行は承認しても失敗するので、あとの実行を承認する
      executionMode: codepipeline.ExecutionMode.QUEUED,
      crossAccountKeys: false,
      // このサービスのディレクトリが変更されたときだけ起動する
      triggers: [
        {
          providerType: codepipeline.ProviderType.CODE_STAR_SOURCE_CONNECTION,
          gitConfiguration: {
            sourceAction: source,
            pushFilter: [
              {
                branchesIncludes: [branch.branch],
                filePathsIncludes: [`${service.path}/**`, ...(service.extraTriggerPaths ?? [])],
              },
            ],
          },
        },
      ],
    });
    this.pipeline.addStage({ stageName: 'Source', actions: [source] });

    // ---- Build: 型チェック・テスト → sam build（結果とデプロイ用スクリプトを成果物にする）
    const install: Record<string, unknown> = {};
    if (config.runtimeVersions) install['runtime-versions'] = config.runtimeVersions;
    const buildProject = new codebuild.PipelineProject(this, 'Build', {
      description: `sam build: ${service.name} (${branch.branch})`,
      environment: { buildImage },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          ...(Object.keys(install).length ? { install } : {}),
          pre_build: {
            commands: service.preBuildCommands ?? [
              `npm ci --prefix ${service.path}`,
              `npm run typecheck --prefix ${service.path}`,
              `npm test --prefix ${service.path}`,
            ],
          },
          build: {
            commands: [
              // sam build（BuildMethod: esbuild）は esbuild を PATH から探すので、
              // サービスの lockfile で固定した esbuild を使えるようにする
              `export PATH="$CODEBUILD_SRC_DIR/${service.path}/node_modules/.bin:$PATH" && ` +
                `sam build --parallel --template-file ${templatePath} --build-dir .aws-sam/build`,
              // sam build は一時ディレクトリ（名前がランダム）でバンドルするため、ソースマップの
              // sources にそのパスが入る。放っておくと毎回コードの差分ありと判定されるので取り除く
              `find .aws-sam/build -name '*.map' -exec sed -i -E 's#"(\\.\\./)+([^"/]+/)*tmp[a-z0-9_]{8}/#"#g' {} +`,
            ],
          },
        },
        artifacts: { files: ['.aws-sam/build/**/*'] },
      }),
    });
    this.pipeline.addStage({
      stageName: 'Build',
      actions: [
        new actions.CodeBuildAction({
          actionName: 'SamBuild',
          project: buildProject,
          input: sourceOutput,
          outputs: [buildOutput],
        }),
      ],
    });

    // ---- デプロイ先ごとに Plan → Deploy
    for (const target of branch.targets) {
      this.addTarget(config, service, target, buildImage, buildOutput);
    }
  }

  private addTarget(
    config: PipelineConfig,
    service: ServiceConfig,
    target: DeployTarget,
    buildImage: codebuild.IBuildImage,
    buildOutput: codepipeline.Artifact,
  ) {
    const region = target.region ?? config.region;
    const { partition } = Stack.of(this);
    const roleArn = (name: string) => `arn:${partition}:iam::${target.account}:role/${name}`;
    const stackName = stackNameOf(service, target);
    const id = target.name.replace(/-/g, '_');
    const namespace = `Plan_${id}`;

    const parameters = Object.entries(service.parameters?.[target.name] ?? {}).map(
      ([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue }),
    );
    const tags = [
      { Key: 'Service', Value: service.name },
      { Key: 'DeployTarget', Value: target.name },
      { Key: 'ManagedBy', Value: 'sam-pipeline' },
    ];
    const common = {
      STACK_NAME: { value: stackName },
      DEPLOY_REGION: { value: region },
    };

    // ---- Plan: 変更セットを作るだけ（実行権限のないロールを使う）
    const planProject = new codebuild.PipelineProject(this, `Plan-${target.name}`, {
      description: `plan: ${stackName} -> ${target.account}/${region}`,
      environment: {
        buildImage,
        environmentVariables: {
          ...common,
          ASSUME_ROLE_ARN: { value: roleArn(PLAN_ROLE_NAME) },
          CFN_EXECUTION_ROLE_ARN: { value: roleArn(CFN_EXECUTION_ROLE_NAME) },
          ARTIFACT_BUCKET: { value: artifactBucketName(target.account, region) },
          // JSON はファイル経由で CLI に渡すので、値に記号が入っていてもシェルで壊れない。
          // CodeBuild の環境変数（平文）なので、秘密情報は入れない
          PARAMETERS_JSON: { value: JSON.stringify(parameters) },
          TAGS_JSON: { value: JSON.stringify(tags) },
        },
      },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        env: {
          shell: 'bash',
          'exported-variables': ['HAS_CHANGES', 'CHANGESET_ARN', 'CHANGESET_URL', 'CHANGE_SUMMARY'],
        },
        phases: {
          build: {
            commands: [
              embeddedScript('plan'),
              // スクリプトが書き出した変数を、この buildspec のシェルに読み込んで export する
              'source pipeline-vars.env',
            ],
          },
        },
      }),
    });
    planProject.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [roleArn(PLAN_ROLE_NAME)],
      }),
    );

    // ---- Deploy: 承認後に、Plan で作った変更セットを実行する
    const deployProject = new codebuild.PipelineProject(this, `Deploy-${target.name}`, {
      description: `deploy: ${stackName} -> ${target.account}/${region}`,
      // CloudFormation の待機は最大 60 分。CodeBuild のデフォルト（60 分）より長くしておく
      timeout: Duration.minutes(90),
      environment: {
        buildImage,
        environmentVariables: {
          ...common,
          ASSUME_ROLE_ARN: { value: roleArn(DEPLOY_ROLE_NAME) },
        },
      },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        env: { shell: 'bash' },
        phases: { build: { commands: [embeddedScript('execute')] } },
      }),
    });
    deployProject.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [roleArn(DEPLOY_ROLE_NAME)],
      }),
    );

    this.pipeline.addStage({
      stageName: `Plan-${target.name}`,
      actions: [
        new actions.CodeBuildAction({
          actionName: 'CreateChangeSet',
          project: planProject,
          input: buildOutput,
          variablesNamespace: namespace,
        }),
      ],
    });

    const deployActions: codepipeline.IAction[] = [];
    if (target.requireApproval) {
      deployActions.push(
        new actions.ManualApprovalAction({
          actionName: 'Approve',
          runOrder: 1,
          notifyEmails: target.approvalEmails,
          // 承認画面の「レビュー用 URL」。Plan が作った変更セットをコンソールで開ける
          externalEntityLink: `#{${namespace}.CHANGESET_URL}`,
          additionalInformation:
            `${stackName} (${target.account}/${region}) へのデプロイ: #{${namespace}.CHANGE_SUMMARY}\n` +
            `変更セット: #{${namespace}.CHANGESET_ARN}`,
        }),
      );
    }
    deployActions.push(
      new actions.CodeBuildAction({
        actionName: 'ExecuteChangeSet',
        runOrder: target.requireApproval ? 2 : 1,
        project: deployProject,
        input: buildOutput,
        environmentVariables: {
          CHANGESET_ARN: { value: `#{${namespace}.CHANGESET_ARN}` },
        },
      }),
    );

    this.pipeline.addStage({
      stageName: `Deploy-${target.name}`,
      actions: deployActions,
      // 変更セットに変更がなければ、承認もデプロイもせずにスキップする
      beforeEntry: {
        conditions: [
          {
            result: codepipeline.Result.SKIP,
            rules: [
              new codepipeline.Rule({
                name: `HasChanges_${id}`,
                provider: 'VariableCheck',
                version: '1',
                configuration: {
                  Variable: `#{${namespace}.HAS_CHANGES}`,
                  Value: 'true',
                  Operator: 'EQ',
                },
              }),
            ],
          },
        ],
      },
    });
  }
}
