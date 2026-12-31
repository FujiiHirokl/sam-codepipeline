#!/usr/bin/env bash
# 変更セットを作成し、変更の有無を出力変数（HAS_CHANGES / CHANGESET_ARN / CHANGE_SUMMARY）で返す。
# 変更セットは実行しない（Deploy ステージの execute.sh が、承認後にこの変更セットをそのまま実行する）。
set -euo pipefail
# （common.sh は合成時に先頭に連結される）

: "${CFN_EXECUTION_ROLE_ARN:?}" "${ARTIFACT_BUCKET:?}"
PARAMETERS_JSON="${PARAMETERS_JSON:-[]}"
TAGS_JSON="${TAGS_JSON:-[]}"

status=$(stack_status)
case "$status" in
  NONE | REVIEW_IN_PROGRESS) change_set_type=CREATE ;;
  ROLLBACK_COMPLETE)
    echo "ERROR: $STACK_NAME は ROLLBACK_COMPLETE（初回作成に失敗）です。スタックを削除してから再実行してください" >&2
    exit 1
    ;;
  *_IN_PROGRESS)
    echo "ERROR: $STACK_NAME は処理中です（$status）。完了してから再実行してください" >&2
    exit 1
    ;;
  *) change_set_type=UPDATE ;;
esac
echo "stack: $STACK_NAME ($status) -> $change_set_type"

# 前回の実行で残った変更セット（承認で却下されたものなど）を削除する
if [ "$status" != NONE ]; then
  for old in $(aws cloudformation list-change-sets --stack-name "$STACK_NAME" \
    --query "Summaries[?starts_with(ChangeSetName, 'pipeline-')].ChangeSetId" --output text); do
    echo "delete stale change set: $old"
    aws cloudformation delete-change-set --change-set-name "$old"
  done
fi

# コードとテンプレートをデプロイ先アカウントのバケットにアップロード
# （中身が同じならキーも同じになるので、コードが変わっていなければ変更セットにも差分が出ない）
sam package \
  --template-file .aws-sam/build/template.yaml \
  --s3-bucket "$ARTIFACT_BUCKET" \
  --s3-prefix "$STACK_NAME" \
  --output-template-file packaged.yaml
template_key="templates/$STACK_NAME/${CODEBUILD_BUILD_NUMBER:-local}-$(date +%s).yaml"
aws s3 cp packaged.yaml "s3://$ARTIFACT_BUCKET/$template_key" --only-show-errors
template_url="https://$ARTIFACT_BUCKET.s3.$DEPLOY_REGION.amazonaws.com/$template_key"

args=(
  --stack-name "$STACK_NAME"
  --change-set-name "pipeline-$(date +%Y%m%d-%H%M%S)"
  --change-set-type "$change_set_type"
  --template-url "$template_url"
  --role-arn "$CFN_EXECUTION_ROLE_ARN"
  --capabilities CAPABILITY_IAM CAPABILITY_NAMED_IAM CAPABILITY_AUTO_EXPAND
)
if [ "$PARAMETERS_JSON" != "[]" ]; then
  printf '%s' "$PARAMETERS_JSON" >parameters.json
  args+=(--parameters file://parameters.json)
fi
if [ "$TAGS_JSON" != "[]" ]; then
  printf '%s' "$TAGS_JSON" >tags.json
  args+=(--tags file://tags.json)
fi

read -r change_set_arn stack_id < <(aws cloudformation create-change-set "${args[@]}" \
  --query '[Id, StackId]' --output text)
echo "change set: $change_set_arn"

if ! aws cloudformation wait change-set-create-complete --change-set-name "$change_set_arn" 2>/dev/null; then
  reason=$(aws cloudformation describe-change-set --change-set-name "$change_set_arn" \
    --query StatusReason --output text)
  if grep -qE "didn't contain changes|No updates are to be performed" <<<"$reason"; then
    echo "変更なし: デプロイをスキップします"
    aws cloudformation delete-change-set --change-set-name "$change_set_arn"
    write_vars HAS_CHANGES=false CHANGESET_ARN=none CHANGESET_URL=none "CHANGE_SUMMARY=変更なし"
    exit 0
  fi
  echo "ERROR: 変更セットの作成に失敗しました: $reason" >&2
  exit 1
fi

# 変更内容をログに表示し、承認画面用の要約を作る
aws cloudformation describe-change-set --change-set-name "$change_set_arn" \
  --query 'Changes[].ResourceChange.{Action:Action,LogicalId:LogicalResourceId,Type:ResourceType,Replacement:Replacement}' \
  --output table

# 変更が多いと結果が複数ページになる。--output text は --query をページごとに適用して
# 件数が複数行になるので、全ページをまとめてから数える json で出力する
count() {
  aws cloudformation describe-change-set --change-set-name "$change_set_arn" \
    --query "length(Changes[?$1])" --output json
}
add=$(count "ResourceChange.Action=='Add'")
modify=$(count "ResourceChange.Action=='Modify'")
remove=$(count "ResourceChange.Action=='Remove'")
replace=$(count "ResourceChange.Replacement=='True'")
# 実行するまで、置き換えになるか分からない変更
maybe_replace=$(count "ResourceChange.Replacement=='Conditional'")
summary="追加 $add / 変更 $modify / 削除 $remove / 置き換え $replace"
if [ "$maybe_replace" != 0 ]; then summary="$summary / 置き換えの可能性 $maybe_replace"; fi
if [ "$change_set_type" = CREATE ]; then summary="新規作成: $summary"; fi
if [ "$replace" != 0 ] || [ "$remove" != 0 ] || [ "$maybe_replace" != 0 ]; then summary="⚠ $summary"; fi
echo "$summary"

# 承認画面からレビューできるよう、変更セットのコンソール URL を出力する
urienc() { jq -rn --arg v "$1" '$v|@uri'; }
console="https://${DEPLOY_REGION}.console.aws.amazon.com/cloudformation/home?region=${DEPLOY_REGION}"
change_set_url="${console}#/stacks/changesets/changes?stackId=$(urienc "$stack_id")&changeSetId=$(urienc "$change_set_arn")"
echo "review: $change_set_url"

write_vars HAS_CHANGES=true "CHANGESET_ARN=$change_set_arn" "CHANGESET_URL=$change_set_url" \
  "CHANGE_SUMMARY=$summary"
