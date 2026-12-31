/** デプロイ先（アカウント × リージョン）1 つ分 */
export interface DeployTarget {
  /** デプロイ先の名前（dev / stg / prod など）。スタック名 `<service>-<name>` に使う */
  readonly name: string;
  /** デプロイ先の AWS アカウント ID */
  readonly account: string;
  /** デプロイ先のリージョン。省略時は config.region */
  readonly region?: string;
  /** デプロイ前に手動承認を必須にする */
  readonly requireApproval?: boolean;
  /** 承認依頼を通知するメールアドレス */
  readonly approvalEmails?: string[];
}

/** ブランチ 1 つ分。サービスごとに、このブランチ用のパイプラインが 1 本作られる */
export interface BranchConfig {
  readonly branch: string;
  /** 配列の順にデプロイする */
  readonly targets: DeployTarget[];
}

/** SAM アプリ（= CloudFormation スタック）1 つ分 */
export interface ServiceConfig {
  /** サービス名。スタック名 `<name>-<target>` に使う */
  readonly name: string;
  /** リポジトリのルートからのディレクトリ。ここが変更されたときだけパイプラインが動く */
  readonly path: string;
  /** `path` からのテンプレートのパス。省略時は template.yaml */
  readonly templateFile?: string;
  /** `path` 以外で、変更されたらこのサービスをデプロイしたいパス（glob） */
  readonly extraTriggerPaths?: string[];
  /**
   * sam build の前に実行するコマンド（リポジトリのルートで実行される）。失敗するとデプロイしない。
   * 省略時: `path` で npm ci → npm run typecheck → npm test
   */
  readonly preBuildCommands?: string[];
  /** デプロイ先ごとの CloudFormation パラメータ（キーは DeployTarget.name） */
  readonly parameters?: Record<string, Record<string, string>>;
}

export interface PipelineConfig {
  /** パイプラインを置くアカウント */
  readonly pipelineAccount: string;
  /** パイプラインのリージョン（デプロイ先の region のデフォルトにもなる） */
  readonly region: string;
  /** GitHub と接続した CodeConnections の ARN */
  readonly connectionArn: string;
  readonly owner: string;
  readonly repo: string;
  /** CodeBuild の runtime-versions（例: { nodejs: '22' }） */
  readonly runtimeVersions?: Record<string, string>;
  readonly services: ServiceConfig[];
  readonly branches: BranchConfig[];
  /** デプロイ先アカウントに作るロールの設定 */
  readonly deployTarget: {
    /** CloudFormation 実行ロールに付ける AWS 管理ポリシー名。SAM テンプレートが作るリソースに必要な権限 */
    readonly cloudFormationExecutionManagedPolicies: string[];
    /**
     * テンプレートが作る IAM ロールに権限の境界（PERMISSIONS_BOUNDARY_NAME）を必須にする。
     * 境界のないロールの作成や、このリポジトリ以外のロールの PassRole を CloudFormation 実行ロールに禁止する。
     * テンプレート側では関数に `PermissionsBoundary` を指定する（services/*\/template.yaml の Globals 参照）
     * @default true
     */
    readonly enforcePermissionsBoundary?: boolean;
  };
  /** パイプラインの通知（失敗・承認待ち）。省略時は通知しない */
  readonly notifications?: {
    /** 通知先のメールアドレス */
    readonly emails?: string[];
    /** AWS Chatbot の Slack チャンネル設定の ARN */
    readonly slackChannelConfigurationArn?: string;
  };
}

/** デプロイ先アカウントのリソース名（DeployTargetStack とパイプラインで共有） */
/** 変更セットの作成だけができるロール（Plan ステージ） */
export const PLAN_ROLE_NAME = 'sam-pipeline-plan';
/** 変更セットの実行だけができるロール（承認後の Deploy ステージ） */
export const DEPLOY_ROLE_NAME = 'sam-pipeline-deploy';
export const CFN_EXECUTION_ROLE_NAME = 'sam-pipeline-cfn-execution';
/** テンプレートが作る IAM ロールに付ける権限の境界（管理ポリシー名） */
export const PERMISSIONS_BOUNDARY_NAME = 'sam-pipeline-boundary';
export const artifactBucketName = (account: string, region: string) =>
  `sam-pipeline-artifacts-${account}-${region}`;

export const stackNameOf = (service: ServiceConfig, target: DeployTarget) =>
  `${service.name}-${target.name}`;

/** 英数字とハイフンだけにする（Construct ID 用） */
export const sanitize = (value: string) =>
  value.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** 設定の誤りを synth 時に検出する */
export function validateConfig(config: PipelineConfig): void {
  const errors: string[] = [];
  const isAccount = (v: string) => /^\d{12}$/.test(v);
  const isName = (v: string) => /^[a-z0-9][a-z0-9-]{0,30}$/.test(v);

  if (!isAccount(config.pipelineAccount))
    errors.push(`pipelineAccount が不正: ${config.pipelineAccount}`);
  if (config.services.length === 0) errors.push('services が空');
  if (config.branches.length === 0) errors.push('branches が空');
  if (config.deployTarget.cloudFormationExecutionManagedPolicies.length === 0) {
    errors.push('deployTarget.cloudFormationExecutionManagedPolicies が空');
  }

  const serviceNames = new Set<string>();
  for (const s of config.services) {
    if (!isName(s.name)) errors.push(`サービス名は英小文字・数字・ハイフン: ${s.name}`);
    if (serviceNames.has(s.name)) errors.push(`サービス名が重複: ${s.name}`);
    serviceNames.add(s.name);
    if (s.path.startsWith('/') || s.path.includes('..'))
      errors.push(`path はリポジトリ相対: ${s.path}`);
    if (1 + (s.extraTriggerPaths?.length ?? 0) > 8) {
      errors.push(`${s.name}: トリガーのパスは最大 8 個（path を含む）`);
    }
  }

  const branchIds = new Set<string>();
  const stacks = new Map<string, string>(); // `account/region/stack` -> branch
  for (const b of config.branches) {
    const id = sanitize(b.branch);
    if (!id) errors.push(`ブランチ名が不正: ${b.branch}`);
    if (branchIds.has(id)) errors.push(`ブランチが重複（記号を除くと同名）: ${b.branch}`);
    branchIds.add(id);
    if (b.targets.length === 0) errors.push(`${b.branch}: targets が空`);

    const targetNames = new Set<string>();
    for (const t of b.targets) {
      if (!isName(t.name))
        errors.push(`${b.branch}: デプロイ先の名前は英小文字・数字・ハイフン: ${t.name}`);
      if (targetNames.has(t.name)) errors.push(`${b.branch}: デプロイ先が重複: ${t.name}`);
      targetNames.add(t.name);
      if (!isAccount(t.account)) errors.push(`${b.branch}/${t.name}: account が不正: ${t.account}`);
      if (!t.requireApproval && t.approvalEmails?.length) {
        errors.push(`${b.branch}/${t.name}: approvalEmails には requireApproval: true が必要`);
      }
      // 同じスタックを複数のブランチからデプロイすると上書きし合うので禁止
      for (const s of config.services) {
        const key = `${t.account}/${t.region ?? config.region}/${stackNameOf(s, t)}`;
        const other = stacks.get(key);
        if (other && other !== b.branch) {
          errors.push(`スタック ${key} が ${other} と ${b.branch} の両方からデプロイされる`);
        }
        stacks.set(key, b.branch);
      }
    }
  }

  for (const s of config.services) {
    for (const [targetName, params] of Object.entries(s.parameters ?? {})) {
      if (!config.branches.some((b) => b.targets.some((t) => t.name === targetName))) {
        errors.push(`${s.name}.parameters: 存在しないデプロイ先 ${targetName}`);
      }
      for (const key of Object.keys(params)) {
        if (!/^[A-Za-z0-9]+$/.test(key)) errors.push(`${s.name}: パラメータ名は英数字: ${key}`);
      }
    }
  }

  if (errors.length > 0)
    throw new Error(`pipeline の設定に誤りがあります:\n- ${errors.join('\n- ')}`);
}
