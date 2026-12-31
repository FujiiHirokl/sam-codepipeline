/**
 * CodePipeline のイベント（実行失敗・承認待ち）を日本語のメールにして SNS に送る。
 *
 * EventBridge から次のイベントを受け取る:
 * - CodePipeline Pipeline Execution State Change（state: FAILED）
 * - CodePipeline Action Execution State Change（state: STARTED, category: Approval）
 *
 * 本文に必要な情報（Plan の出力変数、コミット、失敗したアクション）は ListActionExecutions で集める。
 */
import {
  type ActionExecutionDetail,
  CodePipelineClient,
  paginateListActionExecutions,
} from '@aws-sdk/client-codepipeline';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';

export interface PipelineEvent {
  readonly 'detail-type': string;
  readonly region: string;
  readonly detail: {
    readonly pipeline: string;
    readonly 'execution-id': string;
    readonly state: string;
    readonly stage?: string;
    readonly action?: string;
  };
}

export interface Mail {
  readonly subject: string;
  readonly body: string;
}

/** 承認アクションの名前（lib/pipeline-stack.ts の ManualApprovalAction と合わせる） */
const APPROVAL_ACTION_NAME = 'Approve';

const consoleBase = (region: string) =>
  `https://${region}.console.aws.amazon.com/codesuite/codepipeline/pipelines`;

/** buildspec に埋め込んだスクリプト（base64 の長いコマンド）をエラーメッセージから取り除く */
export function cleanError(message: string, max = 600): string {
  const cleaned = message
    .replace(
      /echo '[A-Za-z0-9+/=]{40,}' \| base64 -d > \/tmp\/(\w+)\.sh && bash \/tmp\/\w+\.sh/g,
      'scripts/$1.sh',
    )
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

/** SNS の件名は改行不可・100 文字未満 */
function subjectOf(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > 99 ? `${oneLine.slice(0, 98)}…` : oneLine;
}

function sourceVars(actions: ActionExecutionDetail[]): Record<string, string> | undefined {
  return actions.find((a) => a.output?.outputVariables?.CommitId)?.output?.outputVariables;
}

/** コミットメッセージの 1 行目（件名用） */
function commitTitle(actions: ActionExecutionDetail[]): string {
  return (sourceVars(actions)?.CommitMessage ?? '').split('\n')[0].trim();
}

function commitLines(actions: ActionExecutionDetail[]): string[] {
  const vars = sourceVars(actions);
  if (!vars) return [];
  return [
    `ブランチ: ${vars.BranchName ?? '-'}`,
    `コミット: ${vars.CommitId.slice(0, 7)} ${commitTitle(actions)}`,
    `作成者: ${vars.AuthorDisplayName ?? '-'}`,
  ];
}

/** 「追加 0 / 変更 1 / 削除 0 / 置き換え 0」を件名用に「変更 1」のように 0 件を省いて縮める */
export function shortSummary(summary: string | undefined): string {
  if (!summary) return '';
  const parts = summary
    .split('/')
    .map((p) => p.trim())
    .filter((p) => /\d+$/.test(p) && !/\s0$/.test(p));
  return parts.join('・');
}

/** 件名の末尾にコミットメッセージを付ける（長い場合は subjectOf で末尾から切られる） */
function withCommit(head: string, actions: ActionExecutionDetail[]): string {
  const title = commitTitle(actions);
  return title ? `${head} ${title}` : head;
}

/** 承認待ちのメール。Deploy-<target> の承認には、同じ実行の Plan-<target> の出力を添える */
export function approvalMail(event: PipelineEvent, actions: ActionExecutionDetail[]): Mail {
  const { pipeline, stage = '', 'execution-id': executionId } = event.detail;
  const target = stage.replace(/^Deploy-/, '');
  const plan = actions.find(
    (a) => a.stageName === `Plan-${target}` && a.output?.outputVariables?.CHANGESET_URL,
  )?.output?.outputVariables;

  const body = [
    `${pipeline} パイプラインが、${target} へのデプロイの承認を待っています。`,
    '',
    `デプロイ先: ${target}（${stage} ステージ）`,
    `変更内容: ${plan?.CHANGE_SUMMARY ?? '不明'}`,
    ...commitLines(actions),
    '',
    '■ 変更内容を確認する（CloudFormation の変更セット）',
    plan?.CHANGESET_URL ?? '（取得できませんでした）',
    '',
    '■ 承認・却下する（CodePipeline）',
    `${consoleBase(event.region)}/${pipeline}/view?region=${event.region}`,
    '',
    `実行 ID: ${executionId}`,
  ].join('\n');

  const counts = shortSummary(plan?.CHANGE_SUMMARY);
  const head = `【承認待ち】${pipeline} → ${target}${counts ? `（${counts}）` : ''}`;
  return { subject: subjectOf(withCommit(head, actions)), body };
}

/**
 * 承認されずに終わったときのメール。却下と期限切れは実行履歴の状態がどちらも Failed で
 * 見分けられないので、断定せずに両方を書く
 */
function notApprovedMail(
  event: PipelineEvent,
  actions: ActionExecutionDetail[],
  approval: ActionExecutionDetail,
): Mail {
  const { pipeline, 'execution-id': executionId } = event.detail;
  const target = (approval.stageName ?? '').replace(/^Deploy-/, '');
  const comment = approval.output?.executionResult?.externalExecutionSummary;
  const body = [
    `${pipeline} パイプラインの ${target} へのデプロイは、承認されずに終了しました（却下または期限切れ）。`,
    'デプロイはしていません。',
    '',
    `コメント: ${comment || '（なし）'}`,
    ...commitLines(actions),
    '',
    '■ 実行の詳細（CodePipeline）',
    `${consoleBase(event.region)}/${pipeline}/executions/${executionId}/timeline?region=${event.region}`,
  ].join('\n');
  return { subject: subjectOf(withCommit(`【未承認】${pipeline} → ${target}`, actions)), body };
}

/** 実行失敗のメール。失敗したアクションとエラー、ログへのリンクを載せる */
export function failureMail(event: PipelineEvent, actions: ActionExecutionDetail[]): Mail {
  const { pipeline, 'execution-id': executionId } = event.detail;
  const failed = actions.filter((a) => a.status === 'Failed');

  if (failed.length === 1 && failed[0].actionName === APPROVAL_ACTION_NAME) {
    return notApprovedMail(event, actions, failed[0]);
  }

  const failedLines = failed.flatMap((a) => {
    const result = a.output?.executionResult;
    const error = result?.errorDetails?.message ?? result?.externalExecutionSummary ?? '';
    return [
      `・${a.stageName} / ${a.actionName}`,
      ...(error ? [`  ${cleanError(error).replace(/\n/g, '\n  ')}`] : []),
      ...(result?.externalExecutionUrl ? [`  ログ: ${result.externalExecutionUrl}`] : []),
    ];
  });
  const firstStage = failed[0]?.stageName;

  const body = [
    `${pipeline} パイプラインの実行が失敗しました。`,
    '',
    ...commitLines(actions),
    '',
    '■ 失敗したアクション',
    ...(failedLines.length ? failedLines : ['（取得できませんでした）']),
    '',
    '■ 実行の詳細（CodePipeline）',
    `${consoleBase(event.region)}/${pipeline}/executions/${executionId}/timeline?region=${event.region}`,
  ].join('\n');

  const where = firstStage ? `（${firstStage}）` : '';
  return { subject: subjectOf(withCommit(`【失敗】${pipeline}${where}`, actions)), body };
}

export function buildMail(event: PipelineEvent, actions: ActionExecutionDetail[]): Mail | undefined {
  if (event['detail-type'] === 'CodePipeline Action Execution State Change') {
    return event.detail.state === 'STARTED' ? approvalMail(event, actions) : undefined;
  }
  if (event['detail-type'] === 'CodePipeline Pipeline Execution State Change') {
    return event.detail.state === 'FAILED' ? failureMail(event, actions) : undefined;
  }
  return undefined;
}

const codepipeline = new CodePipelineClient({});
const sns = new SNSClient({});

export async function handler(event: PipelineEvent): Promise<void> {
  const { pipeline, 'execution-id': executionId } = event.detail;
  const actions: ActionExecutionDetail[] = [];
  for await (const page of paginateListActionExecutions(
    { client: codepipeline },
    { pipelineName: pipeline, filter: { pipelineExecutionId: executionId } },
  )) {
    actions.push(...(page.actionExecutionDetails ?? []));
  }

  const mail = buildMail(event, actions);
  if (!mail) return;
  await sns.send(
    new PublishCommand({ TopicArn: process.env.TOPIC_ARN, Subject: mail.subject, Message: mail.body }),
  );
}
