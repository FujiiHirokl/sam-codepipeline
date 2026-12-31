import { App } from 'aws-cdk-lib';
import { config } from '../config.js';
import { DeployTargetStack } from '../lib/deploy-target-stack.js';
import { PipelineStack } from '../lib/pipeline-stack.js';

const app = new App();

const PIPELINE_STACK = 'SamPipelines';

// パイプラインアカウントにデプロイ
new PipelineStack(app, PIPELINE_STACK, {
  env: { account: config.pipelineAccount, region: config.region },
  config,
});

// デプロイ先アカウント × リージョンごとにデプロイ（それぞれのアカウントの認証情報で）
const targets = new Map<string, { account: string; region: string }>();
for (const branch of config.branches) {
  for (const t of branch.targets) {
    const region = t.region ?? config.region;
    targets.set(`${t.account}-${region}`, { account: t.account, region });
  }
}
for (const [key, env] of targets) {
  new DeployTargetStack(app, `SamDeployTarget-${key}`, {
    env,
    pipelineAccount: config.pipelineAccount,
    pipelineStackName: PIPELINE_STACK,
    cloudFormationExecutionManagedPolicies:
      config.deployTarget.cloudFormationExecutionManagedPolicies,
    // デプロイロールが触れるのはこのリポジトリのサービスのスタックだけ
    stackNamePatterns: config.services.map((s) => `${s.name}-*`),
    enforcePermissionsBoundary: config.deployTarget.enforcePermissionsBoundary,
  });
}
