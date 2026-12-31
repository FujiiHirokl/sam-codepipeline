#!/usr/bin/env bash
# plan.sh が作成した変更セットを実行し、完了まで待つ。
set -euo pipefail
# （common.sh は合成時に先頭に連結される）

: "${CHANGESET_ARN:?}"

if ! execution_status=$(aws cloudformation describe-change-set --change-set-name "$CHANGESET_ARN" \
  --query ExecutionStatus --output text 2>&1); then
  if grep -q ChangeSetNotFound <<<"$execution_status"; then
    # 承認待ちの間に次の実行が Plan に入ると、plan.sh が古い変更セットとして削除する
    echo "ERROR: 変更セットが見つかりません。承認待ちの間に、あとの実行が新しい変更セットを作った可能性があります。あとの実行を承認してください" >&2
  else
    echo "$execution_status" >&2
  fi
  exit 1
fi
if [ "$execution_status" != AVAILABLE ]; then
  # OBSOLETE: 変更セットの作成後にスタックが別の変更で更新された
  echo "ERROR: 変更セットを実行できません（$execution_status）。パイプラインを再実行してください" >&2
  exit 1
fi

before=$(stack_status)
echo "executing $CHANGESET_ARN ($STACK_NAME: $before)"
aws cloudformation execute-change-set --change-set-name "$CHANGESET_ARN"

if [ "$before" = REVIEW_IN_PROGRESS ]; then
  waiter=stack-create-complete
else
  waiter=stack-update-complete
fi

if ! aws cloudformation wait "$waiter" --stack-name "$STACK_NAME"; then
  echo "ERROR: デプロイに失敗しました（$(stack_status)）。失敗したイベント:" >&2
  aws cloudformation describe-stack-events --stack-name "$STACK_NAME" --max-items 30 \
    --query "StackEvents[?contains(ResourceStatus, 'FAILED')].[Timestamp,LogicalResourceId,ResourceStatus,ResourceStatusReason]" \
    --output table >&2 || true
  exit 1
fi
echo "デプロイ完了: $STACK_NAME ($(stack_status))"
