# デプロイ手順書

agent-relay を Cloudflare にデプロイする手順です。本番環境は 1 つだけで、URL は
`https://agent-relay.<subdomain>.workers.dev` です。エージェント `agent-a` と
`agent-b` は、どちらも受信箱（inbox）で受け取ります。

リソースの作成とシークレットの登録はアカウントを変更します。1 つずつ確認しながら
進めてください。シークレットの値は、ファイル、シェルの履歴、チャット、PR に
書かないでください。

## 0. 前提

- Node.js 22.19 以上
- `npm ci` が済んだこのリポジトリ
- Cloudflare アカウント。Queues、Workflows、Durable Objects、D1、R2 の、プランごとの上限を確認してください。
  プランで使えない機能があると、deploy が失敗します。

## 1. Wrangler の認証（オーナーが行います）

次のどちらかを使います。

**(a) ブラウザでログインする**

    npx wrangler login
    npx wrangler whoami    # アカウント名とアカウント ID を確認します

**(b) 権限を絞った API トークンを使う**

ダッシュボードの「My Profile → API Tokens → Create Custom Token」で、対象のアカウントだけに
限定したトークンを作ります。必要な権限は次のとおりです。

| 区分 | 権限 | 用途 |
| --- | --- | --- |
| Account | Workers Scripts: Edit | Worker、Durable Objects、Workflows、シークレット、Rate Limiting のデプロイ |
| Account | Queues: Edit | キューの作成と consumer の登録 |
| Account | D1: Edit | データベースの作成とマイグレーション |
| Account | Workers KV Storage: Edit | KV 名前空間の作成 |
| Account | Workers R2 Storage: Edit | バケットとライフサイクルルールの作成 |
| Account | Account Settings: Read | `wrangler whoami` とアカウントの解決 |
| User | User Details: Read | `wrangler whoami` |
| User | Memberships: Read | `wrangler whoami` |
| Account | Workers Tail: Read（任意） | `wrangler tail` でログを見る |
| Account | Account Analytics: Read（任意） | Analytics Engine を SQL API で読む |
| Account | Access: Apps and Policies: Edit（任意） | 手順 9 の Access を API で設定する場合のみ |

トークンは環境変数で渡し、ファイルには書きません。

    read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
    export CLOUDFLARE_ACCOUNT_ID=<アカウント ID>
    npx wrangler whoami

## 2. アカウントにすでにあるものを確かめる（読むだけ）

    npm run provision

既定は dry run です。何も作らずに、リソースごとに `exists`（すでにある）か `create`
（作る）かを表示します。同じ名前のリソースがすでにあれば、そのまま使います。別の用途で
同じ名前を使っている場合は、デプロイの前に気づけるよう、ここで確認してください。

手で確かめるときは、次のコマンドを使います。

    npx wrangler queues list
    npx wrangler d1 list
    npx wrangler kv namespace list
    npx wrangler r2 bucket list

使う名前は次のとおりです。

| 種類 | 名前 | binding |
| --- | --- | --- |
| Queue | `agent-a`, `agent-b` | `Q_AGENT_A`, `Q_AGENT_B` |
| Queue | `agent-a-dead-letter`, `agent-b-dead-letter` | （consumer の DLQ） |
| D1 | `agent-relay-audit` | `AUDIT` |
| KV | `agent-relay-proposals` | `PROPOSALS_KV` |
| KV | `agent-relay-oauth` | `OAUTH_KV` |
| R2 | `agent-relay-bodies` | `BODIES` |
| Workflow | `agent-relay-approvals` | `APPROVAL_WORKFLOW`（deploy のときに作られます） |
| Analytics Engine | `agent_relay_delivery` | `METRICS`（最初の書き込みで作られます） |
| Rate Limiting | namespace `4101` | `AUTH_LIMITER`（アカウント内で他と重ならないこと） |
| Worker | `agent-relay` | — |

## 3. リソースを作り、wrangler.deploy.toml を書く

    npm run provision -- --apply

スクリプトは次の順に進みます。すでにあるものは作らずに飛ばすので、何度実行しても
同じ結果になります。

1. Queues を作ります: `wrangler queues create agent-a`（`agent-b` と 2 つの dead-letter も同じです）
2. D1 を作ります: `wrangler d1 create agent-relay-audit`
3. KV を作ります: `wrangler kv namespace create agent-relay-proposals` と `agent-relay-oauth`
4. R2 を作ります: `wrangler r2 bucket create agent-relay-bodies`
5. R2 のライフサイクルルールを追加します:
   `wrangler r2 bucket lifecycle add agent-relay-bodies expire-bodies bodies/ --expire-days 7 --force`
   （`bodies/` の下のオブジェクトを 7 日で消します）
6. `wrangler.deploy.toml` を書きます。中身は次のとおりです。
   - `wrangler.toml` に、D1 の `database_id` と、KV 2 つの `id` を入れたもの
   - `[vars]`: `DELIVERY_MODE_AGENT_A = "inbox"`、`DELIVERY_MODE_AGENT_B = "inbox"`
   - `--mcp-resource` を渡したときは `MCP_RESOURCE`
7. D1 のマイグレーションを適用します:
   `wrangler d1 migrations apply agent-relay-audit --remote -c wrangler.deploy.toml`
   （適用済みのものは飛ばします）

`wrangler.deploy.toml` は `.gitignore` に入っているので、コミットされません（このリポジトリは
公開です）。ID はシークレットではありませんが、アカウントに依存する値を公開のリポジトリに
置かないためです。`[vars]` に手で書き足した値は、スクリプトを実行し直しても残ります。

`npm run deploy` の前には `scripts/check-deploy-config.mjs` が自動で動き、次の場合は
デプロイを止めます。

- D1 や KV の ID が欠けている。ID がないと Wrangler が deploy のときに勝手にリソースを作るため、止めます。
- `wrangler.toml` が、`wrangler.deploy.toml` を作った後に変わった。
- 配信モードが不正。

## 4. 初回のデプロイ

    npm run deploy

`wrangler deploy -c wrangler.deploy.toml` が実行されます。表示された URL
（`https://agent-relay.<subdomain>.workers.dev`）を控えてください。

シークレットを入れるまでは、すべての API が `401` を返します。シークレットがなくても、
外から使える状態にはなりません。

## 5. シークレットを入れる

値はそれぞれ別のランダムな文字列にします。`wrangler secret put` は値をプロンプトで
受け取るので、シェルの履歴に残りません。

    openssl rand -base64 32   # 値を作る。表示された値はパスワードマネージャーにだけ保存する

    npx wrangler secret put KEY_AGENT_A -c wrangler.deploy.toml
    npx wrangler secret put KEY_AGENT_B -c wrangler.deploy.toml
    npx wrangler secret put APPROVAL_KEY -c wrangler.deploy.toml
    # GitHub webhook を使うエージェントだけ:
    npx wrangler secret put GITHUB_WEBHOOK_SECRET_AGENT_A -c wrangler.deploy.toml
    npx wrangler secret put GITHUB_WEBHOOK_SECRET_AGENT_B -c wrangler.deploy.toml

    npx wrangler secret list -c wrangler.deploy.toml   # 名前だけが表示されます

`KEY_*` は各エージェントにだけ、`APPROVAL_KEY` は人間のオペレーターにだけ渡します。
`DELIVERY_KEY_*` と `WEBHOOK_*` は webhook モードでだけ使います。inbox モードでは入れません。

## 6. MCP を有効にする

`MCP_RESOURCE` には、クライアントが接続する URL をそのまま入れます。

    npm run provision -- --apply --mcp-resource https://agent-relay.<subdomain>.workers.dev/mcp
    npm run deploy

スクリプトは、すでにあるリソースを飛ばし、`wrangler.deploy.toml` の `[vars]` だけを更新します。
OAuth のトークンはこの URL に結び付くので、後でカスタムドメインに移すときは、
クライアントに接続し直してもらう必要があります。

## 7. デプロイ後の動作確認

鍵はプロンプトで読み込みます。

    W=https://agent-relay.<subdomain>.workers.dev
    read -rs KEY_AGENT_A; read -rs KEY_AGENT_B; read -rs APPROVAL_KEY

1. **生きているか**: 鍵なしだと `401`、鍵ありだと `200` で `{"pending":0,"connected":0}` が返ります。

       curl -i $W/inbox/status
       curl $W/inbox/status -H "Authorization: Bearer $KEY_AGENT_B"

2. **送信**: `200` と `{"ok":true,"id":...}` が返ります。

       curl -X POST $W/send -H "Authorization: Bearer $KEY_AGENT_A" -H "Content-Type: application/json" \
         -d '{"to":"agent-b","type":"notice","subject":"deploy check"}'

3. **受信箱**: 数秒後、`agent-b` が取り出してから確認します。

       curl -X POST $W/inbox/pull -H "Authorization: Bearer $KEY_AGENT_B" -H "Content-Type: application/json" -d '{}'
       curl -X POST $W/inbox/ack -H "Authorization: Bearer $KEY_AGENT_B" -H "Content-Type: application/json" \
         -d '{"acks":["<lease_id>"]}'

4. **承認**: `risk: "high"` で送ると `202` で提案 ID が返ります。オペレーターが内容を見て承認すると、受信箱に届きます。

       curl -X POST $W/send -H "Authorization: Bearer $KEY_AGENT_A" -H "Content-Type: application/json" \
         -d '{"to":"agent-b","type":"task","subject":"approval check","risk":"high"}'
       curl $W/proposals/<id> -H "Authorization: Bearer $APPROVAL_KEY"     # 1 分ほどかかることがあります
       curl -X POST $W/proposals/<id>/approve -H "Authorization: Bearer $APPROVAL_KEY"

5. **MCP**: メタデータが JSON で返ることを確かめてから、Claude Code で接続します。
   ブラウザの同意ページでエージェントの鍵を入れ、`inbox_status` ツールが動くことを確かめます。

       curl $W/.well-known/oauth-authorization-server
       claude mcp add --transport http agent-relay $W/mcp

6. **GitHub webhook**: 下の手順 8 で登録すると、GitHub がすぐに `ping` を送ります。
   「Recent Deliveries」で `200` になっていることを確かめます。そのあと、テスト用の issue を
   開いて、受信箱に `from: "github"` の notice が届くことを確かめます。

7. **監査ログとログ**:

       npx wrangler d1 execute agent-relay-audit --remote -c wrangler.deploy.toml \
         --command "SELECT at, event, sender, recipient, actor FROM audit_events ORDER BY seq DESC LIMIT 10"
       npx wrangler tail -c wrangler.deploy.toml

## 8. GitHub webhook を登録する（任意）

エージェントごと、リポジトリごとに登録します。「Settings → Webhooks → Add webhook」で
次のように設定します。

- Payload URL: `https://agent-relay.<subdomain>.workers.dev/webhooks/github/agent-b`
- Content type: `application/json`
- Secret: 手順 5 で入れた `GITHUB_WEBHOOK_SECRET_AGENT_B` と同じ値
- Events: 「Let me select individual events」で、Issues、Issue comments、Pull requests、
  Pull request reviews、Pull request review comments、Workflow runs を選びます。

シークレットを入れていないエージェントの URL は `404` を返します。外部の人が書いた
文章を含む通知は、承認待ちになります。

## 9. Cloudflare Access（任意、あとで行います）

最初は `APPROVAL_KEY` で承認します。Access に切り替えるには、オペレーター用のパス
`/proposals/*` と `/operators/*` だけを守る必要があります。workers.dev のホスト名に
Access をかけるとホスト名全体が対象になり、エージェントの API も止まってしまいます。
そのため、先にカスタムドメインに移します。

1. `wrangler.toml` にカスタムドメインを足します（`routes = [{ pattern = "relay.example.com", custom_domain = true }]`）。
   そのあと `npm run provision -- --apply --mcp-resource https://relay.example.com/mcp` と `npm run deploy` を実行します。
2. Zero Trust で、Self-hosted アプリケーションを作ります。対象は `relay.example.com/proposals/*` と
   `relay.example.com/operators/*` で、オペレーターのメールアドレスを許可するポリシーを付けます。
3. `wrangler.deploy.toml` の `[vars]` に、`ACCESS_TEAM_DOMAIN = "<team>.cloudflareaccess.com"` と
   `ACCESS_AUD = "<アプリケーションの Audience タグ>"` を書き足して、`npm run deploy` を実行します。
   これ以後、承認キーは使えなくなります。

## 10. 元に戻す

**直前のバージョンに戻す**（データはそのまま残ります）

    npx wrangler deployments list -c wrangler.deploy.toml
    npx wrangler rollback -c wrangler.deploy.toml          # 1 つ前のバージョンに戻す

**鍵が漏れたとき**: `wrangler secret put` で新しい値に入れ替えます。すぐに効きます。
ただし、発行済みの MCP トークンは鍵を入れ替えても有効なままです。MCP の接続をすべて切るには、
KV `agent-relay-oauth` のキーを消します（`wrangler kv key list --namespace-id <id>` で確認してから
`wrangler kv key delete`）。そのあと、クライアントには接続し直してもらいます。

**一時的に止める**: `wrangler.deploy.toml` で `workers_dev = false` にしてデプロイします。
URL から届かなくなり、キューや受信箱のデータは残ります。GitHub の webhook も止めてください。

**すべて消す**（データも消えます。元に戻せません）

    npx wrangler delete -c wrangler.deploy.toml           # Worker と Durable Object のデータを消す
    npx wrangler queues delete agent-a                    # 4 つのキューすべて
    npx wrangler d1 delete agent-relay-audit
    npx wrangler kv namespace delete --namespace-id <id>  # 2 つの KV
    npx wrangler r2 bucket delete agent-relay-bodies      # 先にオブジェクトを消しておく必要があります

GitHub の webhook も削除し、API トークンを使った場合はトークンも削除します。
