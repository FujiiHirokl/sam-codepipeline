#!/usr/bin/env bash
# plan.sh / execute.sh の共通処理。
# CDK の合成時に plan.sh / execute.sh と連結して CodeBuild の buildspec に埋め込まれる
# （リポジトリのブランチ上のスクリプトは実行しない。変更は `cdk deploy SamPipelines` で反映する）
set -euo pipefail

: "${STACK_NAME:?}" "${DEPLOY_REGION:?}" "${ASSUME_ROLE_ARN:?}"

# CodeBuild のロールを元にデプロイ先アカウントのロール（Plan / Deploy）を引き受けるプロファイル。
# CLI が自動で更新するので、長時間のデプロイでも認証情報が切れない。
aws configure set profile.deploy.role_arn "$ASSUME_ROLE_ARN"
aws configure set profile.deploy.credential_source EcsContainer
aws configure set profile.deploy.role_session_name "sam-pipeline-${STACK_NAME:0:40}"
export AWS_PROFILE=deploy
export AWS_REGION="$DEPLOY_REGION" AWS_DEFAULT_REGION="$DEPLOY_REGION"

# スタックの状態（存在しなければ NONE）
stack_status() {
  local out
  if out=$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" \
    --query 'Stacks[0].StackStatus' --output text 2>&1); then
    echo "$out"
  elif grep -q 'does not exist' <<<"$out"; then
    echo NONE
  else
    echo "$out" >&2
    return 1
  fi
}

# buildspec に渡す変数（CodePipeline の出力変数になる）
write_vars() {
  : >pipeline-vars.env
  local kv
  for kv in "$@"; do
    printf 'export %s=%q\n' "${kv%%=*}" "${kv#*=}" >>pipeline-vars.env
  done
}
