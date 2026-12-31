# SAM アプリ

AWS SAM（TypeScript）で作った API 群と、それをデプロイする CodePipeline（CDK）のリポジトリです。
ブランチに push すると、変更のあったサービスだけがビルド・テストされ、承認を経てデプロイされます。

```
services/<name>/   # SAM アプリ 1 つ = CloudFormation スタック 1 つ（いまは users, orders）
pipeline/          # CodePipeline の CDK アプリ（サービス × ブランチごとにパイプラインを 1 本作る）
```

## はじめ方

必要なもの: Node.js 22 以上、AWS CLI の認証情報、AWS アカウント

1. このリポジトリの中身を、自分の GitHub に作った**非公開**のリポジトリへコピーし、`develop` ブランチを作る
   （アカウント ID やメールアドレスを書き込むので、公開されたままになる Fork は使わない）
2. CodePipeline のコンソールの「設定」→「接続」で GitHub と連携し、接続の ARN を控える
3. [pipeline/config.ts](pipeline/config.ts) の「書き換える」と書かれた 5 か所を自分の値にして、`develop` に push する
4. 手元からデプロイする

   ```bash
   cd pipeline
   npm ci
   npx cdk bootstrap   # そのアカウントとリージョンで CDK を初めて使うときだけ
   npx cdk deploy SamDeployTarget-<アカウントID>-ap-northeast-1
   npx cdk deploy SamPipelines
   ```
5. 届いた「Subscription Confirmation」メールのリンクを押す（押すまで通知は届かない）
6. コンソールで `users-develop` を開き、動いていなければ「変更をリリースする」を押す

最初の設定では、次の構成になります。

| 項目 | 値 |
| --- | --- |
| ブランチ → デプロイ先 | `develop` → `dev`（パイプラインと同じアカウント、承認あり） |
| `main` | 無効（stg / prod のアカウントを用意したら `pipeline/config.ts` で有効にする） |
| パイプライン | `users-develop`、`orders-develop` |
| スタック | `users-dev`、`orders-dev` |

## API

| サービス | メソッド・パス | 関数（`src/handlers/`） |
| --- | --- | --- |
| users | `GET /users` | `list-users.ts`。`{ users, count }` を返す |
| users | `GET /users/{id}` | `get-user.ts`。見つからなければ 404 |
| users | `GET /health` | `health.ts`。`{ status: "ok" }` を返す |
| orders | `GET /orders` | `list-orders.ts`。`{ orders, count }` を返す |

API の URL は各スタックの出力 `ApiUrl` で確認できます。

```bash
aws cloudformation describe-stacks --stack-name users-dev \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text
```

## 開発の流れ

1. `develop` から作業ブランチを切り、`services/<name>/` を変更する
2. 手元で型チェックとテストを通す

   ```bash
   cd services/users && npm ci && npm run typecheck && npm test
   ```
3. `develop` にマージ（push）すると、変更したサービスのパイプラインだけが動く
   （`services/users/**` が変われば `users-develop` が動く）
4. Build（型チェック・テスト・`sam build`）と Plan（変更セットの作成）が終わると、
   **「【承認待ち】users-develop → dev」という件名のメール**が届く
   - メールには変更の要約（追加・変更・削除の件数）、コミット、変更セットの確認 URL が載っている
   - コンソールの承認画面にも、変更セットを開くリンクが出る
5. 変更セットの中身を確認して承認すると、**確認したその変更セットがそのまま**デプロイされる

補足:

- 変更セットに差分がなければ、承認もデプロイもスキップされます（メールも届きません）
- 1 つのスタックに複数の Lambda があっても、デプロイされるのはコードが変わった関数だけです
- 承認待ちの間に次の push が来ると、次の実行は新しい変更セットを作り、Deploy の前で待ちます。前の実行の変更セットは削除されるので、**前の実行を却下して、あとの実行を承認**してください
- 失敗すると「【失敗】…」という件名のメールが届きます。失敗したアクションとログへのリンクが載っています
- 却下したときと、承認の期限が切れたときは「【未承認】…」という件名のメールが届きます。デプロイはされていません

> サービスのデプロイはパイプラインだけが行います。ローカルから `sam deploy` はしないでください。

## よくある作業

### 既存のサービスに API（関数）を追加する

パイプラインの変更は不要です。

1. `services/<name>/src/handlers/<関数名>.ts` を作る（`export async function handler(event)` の形）
2. `template.yaml` の既存の関数とロググループをコピーし、リソース名・`Handler`・`EntryPoints`・`Path` を書き換える
3. `test/` にテストを足して push する

### サービス（スタック）を追加する

1. `services/users` をコピーして `services/<新サービス>` を作り、`package.json` の `name` などを書き換える
2. `pipeline/config.ts` の `services` に追加する
3. パイプラインに反映する（次の「パイプラインを変更したとき」を参照）。
   操作できるスタック名が増えるため、`SamDeployTarget-*` と `SamPipelines` の両方をデプロイする

### パイプラインを変更したとき

`pipeline/` の変更（`config.ts`、`lib/`、`scripts/`、`lambda/`）は、push しても反映されません。
テストを通してから、人が手元で `cdk deploy` します。

```bash
cd pipeline
npm ci && npm test && npx tsc -p tsconfig.json && npx cdk synth
npx cdk deploy SamDeployTarget-<アカウントID>-ap-northeast-1   # ロールやスタック名のパターンが変わるときだけ
npx cdk deploy SamPipelines
```

パイプラインを更新すると、実行中だったパイプラインが中断されることがあります。
その場合はコンソールの「変更をリリースする」で再実行してください。

### 通知先を変える

`pipeline/config.ts` の `notifications.emails` を書き換えて `SamPipelines` をデプロイします。
新しいアドレスには AWS から「Subscription Confirmation」メールが届きます。**Confirm subscription** を押すまで通知は届きません。
Slack にも送る場合は、`slackChannelConfigurationArn` に AWS Chatbot のチャンネル設定の ARN を書きます。

## 別アカウントにデプロイする（stg / prod）

パイプラインは最初のアカウントに置いたまま、デプロイ先アカウントのロールを引き受けてデプロイします。

```
パイプラインのアカウント                 デプロイ先のアカウント（SamDeployTarget-<account>-<region>）
CodeBuild（Plan）  ── AssumeRole ──▶  sam-pipeline-plan           変更セットの作成だけ
CodeBuild（Deploy）── AssumeRole ──▶  sam-pipeline-deploy         変更セットの実行だけ
                                       sam-pipeline-cfn-execution  CloudFormation が実際にリソースを作る
```

手順:

1. `pipeline/config.ts` の `stg` / `prod` のコメントを外してアカウント ID を書き、`branches` の `main` も有効にする
2. デプロイ先のアカウントで `cdk bootstrap` する（まだなら）
3. デプロイ先アカウントの認証情報で、ロールとバケットを作る

   ```bash
   npx cdk deploy SamDeployTarget-<アカウントID>-ap-northeast-1 --profile <そのアカウントのプロファイル>
   ```
4. パイプラインのアカウントで `SamPipelines` をデプロイする

デプロイ先のロールを引き受けられるのは、パイプラインのアカウントにある `SamPipelines-*` のロールだけです。

## ローカルでビルド・実行する

```bash
# sam build は esbuild を PATH から探すので、node_modules/.bin を PATH に通す
PATH="$PWD/services/users/node_modules/.bin:$PATH" sam build --parallel --template-file services/users/template.yaml
sam validate --lint -t services/users/template.yaml
sam local start-api   # ローカルで API を起動（Docker が必要）
```

## 守ってほしいこと

- テンプレートで IAM ロールを作るリソースには、権限の境界 `sam-pipeline-boundary` を必ず付ける
  （関数には `Globals.Function.PermissionsBoundary` で付けている。付けないとデプロイが拒否される）
- CodeBuild の環境変数（`parameters` など）は平文で見えるので、秘密情報は SSM パラメータストアか Secrets Manager の参照で渡す
- `cloudFormationExecutionManagedPolicies` はサンプルなので権限が広めです。テンプレートが使うリソースに合わせて絞る

## トラブルシューティング

| 症状 | 原因と対処 |
| --- | --- |
| push してもパイプラインが動かない | `services/<name>/**` 以外の変更では起動しない。新しいブランチを初めて push したときも起動しないので、コンソールから手動で実行する |
| 承認待ちのメールが届かない | 購読が未確認（Confirm subscription を押す）か、差分がなく承認がスキップされた。どちらでもなければ Lambda `SamPipelines-NotifyFunction*` のログを見る |
| コードを変えていないのに Lambda の変更が出る | Build ステージのソースマップのパス正規化が効いていない（SAM の一時ディレクトリ名の形式が変わった可能性がある） |
| スタックが `ROLLBACK_COMPLETE` で止まった | 初回作成に失敗したスタックは、手動で削除してから再実行する |
| Plan で `not authorized` | デプロイ先のロールの権限が足りない。`pipeline/lib/deploy-target-stack.ts` を直して `SamDeployTarget-*` をデプロイする |

パイプラインの設計（権限、スクリプトの埋め込み、スキップの仕組み）の詳細は [pipeline/README.md](pipeline/README.md) を参照してください。
