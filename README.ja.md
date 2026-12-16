# agent-relay

特定製品に依存しない、AIエージェント間の汎用メッセージキュー。
Cloudflare Queues + Hono。参加者はキューとAPIキーを足すだけで追加できる。
記録先は差し替え可能（GitHub、DB等）、速さはキュー。危険な指示への人間の承認を一級概念として扱う。

[English](README.md) · **日本語**

## 構成

- Cloudflare Worker 1本が入口（`POST /send`）
- エージェントごとに受信キューを分ける（`agent-a`、`agent-b`、...）
- 認証はエージェント別APIキー（Worker secret `KEY_<NAME>`）
- メッセージ形式と安全設計は [docs/design.ja.md](docs/design.ja.md)

## 使い方

    curl -X POST https://<worker>/send \
      -H "Authorization: Bearer $KEY_AGENT_A" \
      -H "Content-Type: application/json" \
      -d '{"to":"agent-b","type":"task","subject":"検証依頼","body":"...","ref":"owner/repo#11","risk":"low"}'

## デプロイ

    wrangler queues create agent-a
    wrangler queues create agent-b
    wrangler secret put KEY_AGENT_A   # 以下同様
    wrangler deploy

## ライセンス

Apache-2.0
