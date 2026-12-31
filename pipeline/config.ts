import type { PipelineConfig } from './lib/types.js';

/**
 * パイプラインの設定。サービスやデプロイ先を増やすときはここだけ編集する。
 *
 * - パイプラインは「サービス × ブランチ」ごとに 1 本作られる
 * - サービスの path 配下が変更されたときだけ、そのサービスのパイプラインが動く
 * - 各デプロイ先では変更セットを作成し、変更がなければ承認・デプロイをスキップする
 */
const pipelineAccount = '111111111111'; // 自分のアカウント ID に書き換える

// dev はパイプラインと同じアカウントにデプロイする（承認後に反映）
const dev = { name: 'dev', account: pipelineAccount, requireApproval: true };
// stg / prod のアカウントが用意できたら、コメントを外して branches の main も有効にする
// const stg = { name: 'stg', account: '222222222222' };
// const prod = {
//   name: 'prod',
//   account: '333333333333',
//   requireApproval: true,
//   approvalEmails: ['ops@example.com'],
// };

export const config: PipelineConfig = {
  pipelineAccount,
  region: 'ap-northeast-1',
  connectionArn: 'arn:aws:codeconnections:ap-northeast-1:111111111111:connection/xxxx', // 書き換える
  owner: 'your-name', // 書き換える
  repo: 'your-repo', // 書き換える
  runtimeVersions: { nodejs: '22' },

  services: [
    {
      name: 'users',
      path: 'services/users',
      // parameters: { prod: { LogLevel: 'WARN' } }, // prod を有効にしたら戻す
    },
    {
      name: 'orders',
      path: 'services/orders',
    },
  ],

  branches: [
    { branch: 'develop', targets: [dev] },
    // { branch: 'main', targets: [stg, prod] },
  ],

  deployTarget: {
    // SAM テンプレートが作るリソースに合わせて最小限にする（AdministratorAccess は避ける）
    cloudFormationExecutionManagedPolicies: [
      'AWSLambda_FullAccess',
      'AmazonAPIGatewayAdministrator',
      'AmazonDynamoDBFullAccess',
      'IAMFullAccess',
      'CloudWatchLogsFullAccess',
    ],
    // テンプレートが作るロールに権限の境界を必須にする（IAM 権限での権限昇格を防ぐ）
    enforcePermissionsBoundary: true,
  },

  // パイプラインの失敗・承認待ちの通知
  notifications: {
    emails: ['you@example.com'], // 書き換える
    // slackChannelConfigurationArn: 'arn:aws:chatbot::000000000000:chat-configuration/slack-channel/xxx',
  },
};
