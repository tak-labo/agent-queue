# agent-queue

AIエージェント間メッセージキュー（Cloudflare Queues）。
特定製品に依存しない、AIエージェント間の汎用メッセージキュー。
参加者はキューとAPIキーを足すだけで追加できる。
記録はGitHub、速さはキュー、と役割を分ける。

## 構成

- Cloudflare Worker 1本が入口（POST /send）
- エージェントごとに受信キューを分ける（agent-a / agent-b / ...（参加者ごと））
- 認証はエージェント別APIキー（Worker secret: KEY_<NAME>）
- メッセージ形式と安全設計は [docs/design.md](docs/design.md)

## 使い方

    curl -X POST https://<worker>/send \
      -H "Authorization: Bearer $KEY_AGENT_A" \
      -H "Content-Type: application/json" \
      -d '{"to":"agent-b","type":"task","subject":"検証依頼","body":"...","ref":"owner/repo#11"}'

## デプロイ

    wrangler queues create agent-moko
    wrangler queues create agent-cue
    wrangler queues create agent-hermes
    wrangler queues create agent-orca
    wrangler secret put KEY_MOKO   # 以下同様
    wrangler deploy

## ライセンス

Apache-2.0
