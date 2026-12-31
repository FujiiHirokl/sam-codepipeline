import type { ActionExecutionDetail } from '@aws-sdk/client-codepipeline';
import { describe, expect, it } from 'vitest';
import { buildMail, cleanError, type PipelineEvent, shortSummary } from '../lambda/notify.js';

const source: ActionExecutionDetail = {
  stageName: 'Source',
  actionName: 'GitHub',
  status: 'Succeeded',
  output: {
    outputVariables: {
      BranchName: 'develop',
      CommitId: 'cf67d3a80a374ae1fe862e29b154ec2226964b78',
      CommitMessage: 'users: 件数を追加\n\n詳細',
      AuthorDisplayName: 'hiroki',
    },
  },
};
const plan: ActionExecutionDetail = {
  stageName: 'Plan-dev',
  actionName: 'CreateChangeSet',
  status: 'Succeeded',
  output: {
    outputVariables: {
      HAS_CHANGES: 'true',
      CHANGE_SUMMARY: '追加 0 / 変更 1 / 削除 0 / 置き換え 0',
      CHANGESET_URL: 'https://example.com/changeset',
    },
  },
};

const event = (detailType: string, detail: Partial<PipelineEvent['detail']>): PipelineEvent => ({
  'detail-type': detailType,
  region: 'ap-northeast-1',
  detail: { pipeline: 'users-develop', 'execution-id': 'exec-1', state: 'STARTED', ...detail },
});

describe('通知メール', () => {
  it('承認待ち: 変更内容・レビュー URL・承認 URL・コミットを日本語で書く', () => {
    const mail = buildMail(
      event('CodePipeline Action Execution State Change', { stage: 'Deploy-dev', action: 'Approve' }),
      [source, plan],
    );
    expect(mail?.subject).toBe('【承認待ち】users-develop → dev（変更 1） users: 件数を追加');
    expect(mail?.body).toContain('dev へのデプロイの承認を待っています');
    expect(mail?.body).toContain('変更内容: 追加 0 / 変更 1 / 削除 0 / 置き換え 0');
    expect(mail?.body).toContain('https://example.com/changeset');
    expect(mail?.body).toContain('/codepipeline/pipelines/users-develop/view?region=ap-northeast-1');
    expect(mail?.body).toContain('コミット: cf67d3a users: 件数を追加');
    expect(mail?.body).not.toContain('詳細');
  });

  it('失敗: 失敗したアクションとエラー、ログ URL を書く', () => {
    const failed: ActionExecutionDetail = {
      stageName: 'Plan-dev',
      actionName: 'CreateChangeSet',
      status: 'Failed',
      output: {
        executionResult: {
          errorDetails: { code: 'JobFailed', message: 'Error while executing command: build failed' },
          externalExecutionUrl: 'https://example.com/logs',
        },
      },
    };
    const mail = buildMail(
      event('CodePipeline Pipeline Execution State Change', { state: 'FAILED' }),
      [source, failed],
    );
    expect(mail?.subject).toBe('【失敗】users-develop（Plan-dev） users: 件数を追加');
    expect(mail?.body).toContain('・Plan-dev / CreateChangeSet');
    expect(mail?.body).toContain('build failed');
    expect(mail?.body).toContain('ログ: https://example.com/logs');
    expect(mail?.body).toContain('/executions/exec-1/timeline');
  });

  it('未承認: 却下や期限切れは、失敗ではなく未承認として送る', () => {
    const rejected: ActionExecutionDetail = {
      stageName: 'Deploy-dev',
      actionName: 'Approve',
      status: 'Failed',
      output: { executionResult: { externalExecutionSummary: '内容を見直す' } },
    };
    const failedEvent = event('CodePipeline Pipeline Execution State Change', { state: 'FAILED' });
    const mail = buildMail(failedEvent, [source, plan, rejected]);
    expect(mail?.subject).toBe('【未承認】users-develop → dev users: 件数を追加');
    expect(mail?.body).toContain('コメント: 内容を見直す');
    expect(mail?.body).toContain('デプロイはしていません');
    // コメントは省略できる
    const noComment = buildMail(failedEvent, [source, plan, { ...rejected, output: {} }]);
    expect(noComment?.body).toContain('コメント: （なし）');
  });

  it('件名: 置き換えの可能性がある変更も残す', () => {
    expect(
      shortSummary('⚠ 追加 0 / 変更 2 / 削除 0 / 置き換え 0 / 置き換えの可能性 1'),
    ).toBe('変更 2・置き換えの可能性 1');
  });

  it('件名: 0 件の種類を省き、長いコミットメッセージは 100 文字未満に切る', () => {
    expect(shortSummary('追加 4 / 変更 1 / 削除 0 / 置き換え 0')).toBe('追加 4・変更 1');
    expect(shortSummary(undefined)).toBe('');
    const longSource: ActionExecutionDetail = {
      ...source,
      output: { outputVariables: { ...source.output?.outputVariables, CommitMessage: 'あ'.repeat(200) } },
    };
    const mail = buildMail(
      event('CodePipeline Action Execution State Change', { stage: 'Deploy-dev', action: 'Approve' }),
      [longSource, plan],
    );
    expect(mail?.subject.length).toBeLessThan(100);
    expect(mail?.subject.startsWith('【承認待ち】users-develop → dev（変更 1） あ')).toBe(true);
    expect(mail?.subject.endsWith('…')).toBe(true);
  });

  it('対象外のイベントはメールにしない', () => {
    expect(
      buildMail(event('CodePipeline Pipeline Execution State Change', { state: 'SUCCEEDED' }), []),
    ).toBeUndefined();
  });

  it('埋め込みスクリプトの長い base64 をエラーメッセージから取り除く', () => {
    const b64 = 'A'.repeat(200);
    expect(
      cleanError(`Error while executing command: echo '${b64}' | base64 -d > /tmp/plan.sh && bash /tmp/plan.sh. Reason: exit status 1`),
    ).toBe('Error while executing command: scripts/plan.sh. Reason: exit status 1');
  });
});
