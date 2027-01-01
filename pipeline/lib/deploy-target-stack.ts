import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import {
  artifactBucketName,
  CFN_EXECUTION_ROLE_NAME,
  DEPLOY_ROLE_NAME,
  PERMISSIONS_BOUNDARY_NAME,
  PLAN_ROLE_NAME,
} from './types.js';

export interface DeployTargetStackProps extends StackProps {
  /** パイプラインのアカウント */
  readonly pipelineAccount: string;
  /**
   * パイプラインスタックの名前。このスタックが作った CodeBuild のロール
   * （`<pipelineStackName>-*`）からだけ Plan / Deploy ロールを引き受けられるようにする
   */
  readonly pipelineStackName: string;
  /** CloudFormation 実行ロールに付ける AWS 管理ポリシー名 */
  readonly cloudFormationExecutionManagedPolicies: string[];
  /** 操作できるスタック名（ワイルドカード可） */
  readonly stackNamePatterns: string[];
  /**
   * テンプレートが作る IAM ロールに権限の境界を必須にする
   * @default true
   */
  readonly enforcePermissionsBoundary?: boolean;
}

/**
 * デプロイ先アカウント × リージョンごとに 1 回デプロイするスタック。
 *
 * - Plan ロール:   変更セットの「作成」だけ（承認前に動くので、実行はできない）
 * - Deploy ロール: 変更セットの「実行」だけ（承認後に動く）
 * - CloudFormation 実行ロール: 実際にリソースを作る（上の 2 つからは PassRole のみ）
 * - アーティファクトバケット: sam package がコードとテンプレートを置く
 */
export class DeployTargetStack extends Stack {
  constructor(scope: Construct, id: string, props: DeployTargetStackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'ArtifactBucket', {
      bucketName: artifactBucketName(this.account, this.region),
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [
        // テンプレートは変更セットの作成時にしか使わないので短期で消す。
        // コードは消さない（ロールバックで古いコードが必要になることがあるため）
        { prefix: 'templates/', expiration: Duration.days(30) },
        { abortIncompleteMultipartUploadAfter: Duration.days(7) },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const cfnRole = new iam.Role(this, 'CloudFormationExecutionRole', {
      roleName: CFN_EXECUTION_ROLE_NAME,
      assumedBy: new iam.ServicePrincipal('cloudformation.amazonaws.com'),
      managedPolicies: props.cloudFormationExecutionManagedPolicies.map((name) =>
        iam.ManagedPolicy.fromAwsManagedPolicyName(name),
      ),
    });
    bucket.grantRead(cfnRole);
    // サービスロールを指定して変更セットを作ると、SAM の変換（AWS::Serverless）は
    // このロールの権限で処理される。変換の呼び出しだけを許可する（スタックへの CreateChangeSet ではない）
    cfnRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SamTransform',
        actions: ['cloudformation:CreateChangeSet'],
        resources: [
          this.formatArn({
            service: 'cloudformation',
            account: 'aws',
            resource: 'transform/Serverless-2016-10-31',
          }),
        ],
      }),
    );
    if (props.enforcePermissionsBoundary ?? true) {
      this.restrictIam(cfnRole, props.stackNamePatterns);
    }

    // パイプラインスタックが作った CodeBuild のロールだけが引き受けられる
    const pipelinePrincipal = new iam.AccountPrincipal(props.pipelineAccount).withConditions({
      ArnLike: {
        'aws:PrincipalArn': `arn:${this.partition}:iam::${props.pipelineAccount}:role/${props.pipelineStackName}-*`,
      },
    });
    const stackArns = props.stackNamePatterns.map((name) =>
      this.formatArn({ service: 'cloudformation', resource: 'stack', resourceName: `${name}/*` }),
    );
    const passRole = new iam.PolicyStatement({
      sid: 'PassExecutionRole',
      actions: ['iam:PassRole'],
      resources: [cfnRole.roleArn],
      conditions: { StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } },
    });
    const describe = new iam.PolicyStatement({
      sid: 'Describe',
      actions: [
        'cloudformation:DescribeChangeSet',
        'cloudformation:DescribeStacks',
        'cloudformation:DescribeStackEvents',
      ],
      resources: stackArns,
    });

    // ---- Plan ロール
    const planRole = new iam.Role(this, 'PlanRole', {
      roleName: PLAN_ROLE_NAME,
      assumedBy: pipelinePrincipal,
      description: 'sam-pipeline: create change sets (cannot execute)',
    });
    planRole.addToPolicy(describe);
    planRole.addToPolicy(passRole);
    planRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'CreateChangeSets',
        actions: [
          'cloudformation:CreateChangeSet',
          'cloudformation:DeleteChangeSet',
          'cloudformation:ListChangeSets',
        ],
        resources: stackArns,
      }),
    );
    planRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SamTransform',
        actions: ['cloudformation:CreateChangeSet'],
        resources: [
          this.formatArn({ service: 'cloudformation', account: 'aws', resource: 'transform/*' }),
        ],
      }),
    );
    planRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'Templates',
        actions: ['cloudformation:GetTemplateSummary', 'cloudformation:ValidateTemplate'],
        resources: ['*'],
      }),
    );
    bucket.grantReadWrite(planRole);
    // バケット名は推測できるので、同名のバケットが他アカウントにあってもそこへは書き込ませない
    planRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'OnlyOwnAccountBuckets',
        effect: iam.Effect.DENY,
        actions: ['s3:*'],
        resources: ['*'],
        conditions: { StringNotEquals: { 's3:ResourceAccount': this.account } },
      }),
    );

    // ---- Deploy ロール
    const deployRole = new iam.Role(this, 'DeployRole', {
      roleName: DEPLOY_ROLE_NAME,
      assumedBy: pipelinePrincipal,
      description: 'sam-pipeline: execute approved change sets',
    });
    deployRole.addToPolicy(describe);
    deployRole.addToPolicy(passRole);
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ExecuteChangeSets',
        actions: ['cloudformation:ExecuteChangeSet'],
        resources: stackArns,
      }),
    );
  }

  /**
   * CloudFormation 実行ロールの IAM 権限に歯止めをかける。
   *
   * 実行ロールは SAM の関数用ロールを作るために IAM 権限が必要だが、そのままだと
   * 「強い権限のロールを作って Lambda に渡す」ことで何でもできてしまう（承認のない dev では特に問題）。
   * - テンプレートが作る／変更するロールには権限の境界（IAM・Organizations・CloudFormation と、cdk bootstrap のロールの引き受けを禁止）を必須にする
   * - Lambda などに渡せるロールは、このリポジトリのスタックが作ったもの（`<service>-*`）だけ
   * - 境界そのもの・パイプラインのロール・IAM ユーザーとグループは触らせない
   */
  private restrictIam(cfnRole: iam.Role, stackNamePatterns: string[]) {
    const boundary = new iam.ManagedPolicy(this, 'PermissionsBoundary', {
      managedPolicyName: PERMISSIONS_BOUNDARY_NAME,
      description: 'sam-pipeline: permissions boundary for roles created by SAM templates',
      statements: [
        new iam.PolicyStatement({ sid: 'AllowServices', actions: ['*'], resources: ['*'] }),
        new iam.PolicyStatement({
          sid: 'DenyIdentityAndAccount',
          effect: iam.Effect.DENY,
          // CloudFormation は、既存スタックに付いた強いサービスロールを PassRole なしで使えるので禁止する
          actions: ['iam:*', 'organizations:*', 'account:*', 'cloudformation:*'],
          resources: ['*'],
        }),
        // cdk bootstrap のロールは同じアカウントから引き受けられ、管理者権限でのデプロイに使えるので、
        // 境界の抜け道にならないように禁止する（bootstrap の qualifier を変えても cdk- で始まる）
        new iam.PolicyStatement({
          sid: 'DenyCdkBootstrapRoles',
          effect: iam.Effect.DENY,
          actions: ['sts:AssumeRole'],
          resources: [`arn:${this.partition}:iam::*:role/cdk-*`],
        }),
      ],
    });
    const roleArn = (name: string) =>
      this.formatArn({ service: 'iam', region: '', resource: 'role', resourceName: name });

    const deny = (sid: string, props: Omit<iam.PolicyStatementProps, 'sid' | 'effect'>) =>
      cfnRole.addToPrincipalPolicy(
        new iam.PolicyStatement({ sid, effect: iam.Effect.DENY, ...props }),
      );

    deny('RolesMustHaveBoundary', {
      actions: [
        'iam:CreateRole',
        'iam:PutRolePermissionsBoundary',
        'iam:PutRolePolicy',
        'iam:DeleteRolePolicy',
        'iam:AttachRolePolicy',
        'iam:DetachRolePolicy',
      ],
      resources: ['*'],
      conditions: { StringNotEquals: { 'iam:PermissionsBoundary': boundary.managedPolicyArn } },
    });
    deny('KeepBoundary', {
      actions: ['iam:DeleteRolePermissionsBoundary'],
      resources: ['*'],
    });
    deny('ProtectBoundaryPolicy', {
      actions: [
        'iam:CreatePolicyVersion',
        'iam:DeletePolicy',
        'iam:DeletePolicyVersion',
        'iam:SetDefaultPolicyVersion',
      ],
      resources: [boundary.managedPolicyArn],
    });
    deny('ProtectPipelineRoles', {
      actions: ['iam:*'],
      resources: [roleArn('sam-pipeline-*')],
    });
    deny('PassOnlyOwnRoles', {
      actions: ['iam:PassRole'],
      notResources: stackNamePatterns.map(roleArn),
    });
    // グループにポリシーを付けると、そのグループにいる既存のユーザーの権限を広げられる
    deny('NoGroups', {
      actions: [
        'iam:CreateGroup',
        'iam:PutGroupPolicy',
        'iam:AttachGroupPolicy',
      ],
      resources: ['*'],
    });
    deny('NoUsers', {
      actions: [
        'iam:CreateUser',
        'iam:CreateAccessKey',
        'iam:CreateLoginProfile',
        'iam:AttachUserPolicy',
        'iam:PutUserPolicy',
        'iam:AddUserToGroup',
      ],
      resources: ['*'],
    });
  }
}
