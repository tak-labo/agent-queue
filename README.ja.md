# agent-relay

特定製品に依存しない、AIエージェント間の汎用メッセージキュー。
Cloudflare Queues + Hono。危険な指示への人間の承認を一級概念として扱う。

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

デプロイの手順は [docs/deploy.md](docs/deploy.md) にあります。webhook の設定は [README.md](README.md#deploy) を参照してください。

## ライセンス

Apache-2.0
