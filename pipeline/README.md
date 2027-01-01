# pipeline

この SAM リポジトリの CI/CD パイプライン（CDK アプリ）。設定は `config.ts` だけを編集する。

## 動き

パイプラインは **サービス × ブランチ** ごとに 1 本（例: `users-main`）。

```
Source ─▶ Build ─▶ Plan-stg ─▶ Deploy-stg ─▶ Plan-prod ─▶ Deploy-prod
(push)   型チェック  変更セット   変更セット     変更セット    [承認] → 変更セット
         テスト     を作成       を実行         を作成               を実行
         sam build
```

- **Build**: `services/<name>` で `npm ci` → `npm run typecheck` → `npm test` が通ったら `sam build`（esbuild でバンドル）。
  失敗したらどの環境にもデプロイしない
- **起動条件**: 対象ブランチに push され、かつ `services/<name>/**`（と `extraTriggerPaths`）が変更されたとき
- **Plan**: デプロイ先アカウントのロールで変更セットを作成し、変更の有無と要約を出力する（実行はしない）
- **Deploy**: 変更があるときだけ入る（なければステージごと **Skipped**、承認も不要）。
  承認ありの場合は承認画面に「追加 / 変更 / 削除 / 置き換え」の件数（置き換えの可能性がある変更は、あるときだけ）と、変更セットを開くリンク（コンソール URL）が出る。
  承認後、**Plan で作った変更セットをそのまま実行**する（承認したものと実際の変更が一致する）
- 実行は QUEUED（順番に処理）。承認待ちの間に次の push が来ると、次の実行は Plan まで進み、承認待ちの変更セットを削除する。
  先の実行は承認しても失敗するので、却下して、あとの実行を承認する
- 失敗と承認待ちは `config.notifications` の宛先に通知する。
  メールは EventBridge → Lambda（`lambda/notify.ts`）→ SNS で、変更の要約・変更セットの URL・失敗したアクションとログを日本語で送る。
  Slack は AWS Chatbot（CodeStar Notifications）で送る

## ディレクトリ

```
services/<name>/             # SAM アプリ 1 つ = スタック 1 つ（TypeScript）
├ template.yaml              # 関数ごとに BuildMethod: esbuild、ロググループ（保持期間つき）、権限の境界
├ package.json               # scripts: typecheck / test（パイプラインが実行する）、esbuild は devDependencies
├ package-lock.json          # 必須（パイプラインは npm ci を使う）
├ src/handlers/*.ts          # 関数のエントリポイント（1 ファイル = 1 関数）
├ src/lib/                   # 関数間で共有するコード（バンドル時に取り込まれる）
└ test/
pipeline/
├ config.ts                  # ← サービス・ブランチ・デプロイ先・通知の設定
├ bin/app.ts
├ lib/
│ ├ pipeline-stack.ts        # パイプラインアカウントに置くスタック
│ ├ deploy-target-stack.ts   # デプロイ先アカウントに置くスタック（ロールとバケット）
│ └ types.ts                 # 設定の型とバリデーション
├ scripts/                   # CodeBuild で実行する plan.sh / execute.sh
├ lambda/notify.ts           # 通知メール（日本語）を組み立てて SNS に送る Lambda
└ test/
```

## 初期セットアップ

1. **GitHub との接続**: パイプラインアカウントのコンソール「デベロッパー用ツール → 設定 → 接続」で
   GitHub 接続を作成・承認し、ARN を `config.ts` の `connectionArn` に書く
2. **config.ts** のアカウント ID・リポジトリ・サービス・ブランチを書き換える
3. 各アカウントで `cdk bootstrap`（未実施の場合）
4. **デプロイ先アカウント**にロールとバケットを作る（デプロイ先ごとに、そのアカウントの認証情報で）

   ```bash
   npm ci
   npx cdk deploy SamDeployTarget-111111111111-ap-northeast-1 --profile dev
   npx cdk deploy SamDeployTarget-222222222222-ap-northeast-1 --profile prod
   ```
5. **パイプライン**をデプロイ

   ```bash
   npx cdk deploy SamPipelines --profile pipeline
   ```

パイプライン自体の変更（`config.ts` や `lib/`）は自動では反映されない。変更したら 5 を再実行する。

## よくある変更

| やりたいこと           | 変更箇所                                                                          |
| ---------------------- | --------------------------------------------------------------------------------- |
| サービス（API）を追加   | `services/users` をコピーして `services/<name>` を作り、`config.services` に追加 → 4（スタック名パターンが増えるため）と 5 |
| 既存サービスに関数を追加 | `src/handlers/<name>.ts` を作り、template.yaml に関数（`Handler: <name>.handler`、`EntryPoints: [src/handlers/<name>.ts]`）を追加。パイプラインの変更は不要 |
| ビルド前の処理を変える | `services[].preBuildCommands`（省略時は npm ci / typecheck / test）。リポジトリのルートで実行されるので、`npm test --prefix services/<name>` のように場所も指定する |
| Node.js 以外のアプリを載せる | `config.runtimeVersions` を使う言語に変え（例: `{ python: '3.13' }`）、`services[].preBuildCommands` も書き換える → 5 |
| SQS や S3 なども作る   | `config.deployTarget.cloudFormationExecutionManagedPolicies` に必要なポリシーを足す → 4 |
| ブランチを追加         | `config.branches` に追加 → 5                                                      |
| デプロイ先を追加       | `targets` に追加 → 新しいアカウントなら 4、その後 5                                |
| 本番を承認制にする     | デプロイ先に `requireApproval: true`（承認待ちは `config.notifications` に通知。`approvalEmails` は CodePipeline 標準の英語の通知） |
| 環境ごとのパラメータ   | `services[].parameters.<デプロイ先名>`                                             |
| 共通コードの変更でもデプロイ | `services[].extraTriggerPaths: ['shared/**']`                               |
| 通知先を変える         | `config.notifications`（メール / AWS Chatbot の Slack チャンネル設定 ARN）→ 5。失敗と承認待ちを通知する |
| ログの保持期間         | テンプレートの `LogRetentionDays` パラメータ（デフォルト 30 日）。環境ごとに変えるなら `services[].parameters` |

## 権限

デプロイ先アカウントには 3 つのロールを作る（`SamDeployTarget-*` スタック）。

| ロール                       | 使う場面             | できること                                                         |
| ---------------------------- | -------------------- | ------------------------------------------------------------------ |
| `sam-pipeline-plan`          | Plan（承認前）       | 変更セットの**作成**、アーティファクトのアップロード。実行はできない |
| `sam-pipeline-deploy`        | Deploy（承認後）     | 変更セットの**実行**だけ                                            |
| `sam-pipeline-cfn-execution` | CloudFormation       | 実際にリソースを作る（上の 2 つからは PassRole のみ）。SAM の変換（`AWS::Serverless-2016-10-31`）の利用も許可 |

- Plan / Deploy ロールは、パイプラインスタックが作った CodeBuild のロール（`SamPipelines-*`）からだけ引き受けられる
- 操作できるスタックはこのリポジトリのサービス（`<service>-*`）だけ
- CloudFormation 実行ロールの権限は `config.deployTarget.cloudFormationExecutionManagedPolicies`。
  サンプルは広めなので、テンプレートに合わせて絞ること

### 権限の境界（`enforcePermissionsBoundary`、デフォルト有効）

実行ロールは関数用のロールを作るため IAM 権限を持つ。そのままだと「強いロールを作って Lambda に渡す」ことで
何でもできてしまう（承認のない dev では、develop に push できる人が実質管理者になる）。そこで次を強制する。

- テンプレートが作るロールには権限の境界 `sam-pipeline-boundary`（IAM・Organizations・Account・CloudFormation の操作と、`cdk bootstrap` のロールの引き受けを禁止）が必須。
  境界のないロールの作成・変更、境界の削除・書き換えは拒否される
- Lambda などに渡せる（PassRole）のは、このリポジトリのスタックが作ったロール（`<service>-*`）だけ
- パイプラインのロール（`sam-pipeline-*`）と IAM ユーザー・グループは作成・変更できない

テンプレート側では、関数に境界を付ける（サンプルは `Globals.Function.PermissionsBoundary` で全関数に付けている）。

```yaml
Globals:
  Function:
    PermissionsBoundary: !Sub arn:${AWS::Partition}:iam::${AWS::AccountId}:policy/sam-pipeline-boundary
```

ステートマシンなど関数以外でロールを作る場合は、そのリソースにも境界を付ける。
関数から IAM を操作する必要がある場合（iam:PassRole を使う ECS タスクの起動など）は、境界のポリシーを見直す。

### スクリプトはブランチから読まない

`scripts/*.sh` は **CDK の合成時に buildspec に埋め込む**。パイプラインはブランチ上のスクリプトを実行しない。
ブランチに push できる人がスクリプトを書き換えて、承認前に変更セットを実行する、といったことを防ぐため。
スクリプトを変えたら `cdk deploy SamPipelines` で反映する。

## ローカル開発

```bash
cd services/users
npm ci
npm run typecheck && npm test
cd ../.. && PATH="$PWD/services/users/node_modules/.bin:$PATH" sam build --template-file services/users/template.yaml
sam local start-api   # ローカルで API を起動（Docker が必要）
```

`sam build` は esbuild を PATH から探す（devDependencies に入れるだけでは見つからない）ため、
上のように `node_modules/.bin` を PATH に入れるか、esbuild をグローバルにインストールする。

## 注意

- `sam build` はソースマップに一時ディレクトリのパスを書き込むため、そのままだと毎回「コードに差分あり」になる。
  Build ステージで取り除いている（SAM の一時ディレクトリ名の形式が変わると効かなくなるので、
  コードを変えていないのに Plan で Lambda の変更が出るようになったらここを疑う）
- スタック名は `<service>-<デプロイ先名>`。同じスタックを複数ブランチからデプロイする設定はエラーにしている
- デプロイ（CloudFormation の待機）は最大 60 分。それより長いデプロイは失敗扱いになる
- 初回作成に失敗したスタック（`ROLLBACK_COMPLETE`）は手動で削除してから再実行する
- コンテナイメージの Lambda は未対応（ECR リポジトリと `sam package --image-repository` の追加が必要）
