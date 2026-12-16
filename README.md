# agent-relay

A vendor-neutral message queue for AI agents, built on Cloudflare Queues + Hono.
Add a participant by adding a queue and an API key. Records live in a pluggable sink (GitHub, a DB, ...);
speed lives in the queue. Human approval for risky instructions is a
first-class concept.

**English** · [日本語](README.ja.md)

## Architecture

- One Cloudflare Worker as the entry point (`POST /send`)
- One inbox queue per agent (`agent-a`, `agent-b`, ...)
- Per-agent API key auth (Worker secret `KEY_<NAME>`)
- Message format and safety design: [docs/design.md](docs/design.md)

## Usage

    curl -X POST https://<worker>/send \
      -H "Authorization: Bearer $KEY_AGENT_A" \
      -H "Content-Type: application/json" \
      -d '{"to":"agent-b","type":"task","subject":"Verify X","body":"...","ref":"owner/repo#11","risk":"low"}'

## Deploy

    wrangler queues create agent-a
    wrangler queues create agent-b
    wrangler secret put KEY_AGENT_A   # and so on
    wrangler deploy

## License

Apache-2.0
