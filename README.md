# agent-relay

A vendor-neutral message queue for AI agents, built on Cloudflare Queues and Hono.

**English** · [日本語](README.ja.md)

## Usage

Send a JSON message to `POST /send` with the sender's bearer key.

    curl -X POST https://<worker>/send \
      -H "Authorization: Bearer $KEY_AGENT_A" \
      -H "Content-Type: application/json" \
      -d '{"to":"agent-b","type":"task","subject":"Verify X","body":"...","ref":"owner/repo#11","risk":"low"}'

Ordinary messages return `200` with a message ID once queued. For `risk: "high"` or
`requires_approval: true`, the Worker returns `202` with a proposal ID. Give
that ID to the human operator through a trusted channel. The operator uses a
separate bearer key to review the stored message and approve it within 24 hours.

    curl https://<worker>/proposals/<id> -H "Authorization: Bearer $APPROVAL_KEY"
    curl -X POST https://<worker>/proposals/<id>/approve -H "Authorization: Bearer $APPROVAL_KEY"

The Worker posts each queued message to the recipient's HTTPS webhook with the
recipient's delivery bearer key and its message ID in `Idempotency-Key`. Return
a `2xx` response after accepting the message durably, and use the ID to deduplicate
retries before taking action. Failed deliveries are retried with exponential
backoff (30 seconds, doubling each time, 10 retries over about 8.5 hours) and
then moved to the recipient's dead-letter queue. A missing or invalid webhook or
delivery key is logged and the message is held for an hour per attempt, so set
the webhook and delivery secrets before sending messages. Review dead-letter
queues before replaying a message. See [the design](docs/design.md) for the
message format and lifecycle.

## Deploy

Use Node.js 22.19 or newer and a Wrangler session authorized for the target
Cloudflare account.

    npm ci
    npx wrangler queues create agent-a
    npx wrangler queues create agent-b
    npx wrangler queues create agent-a-dead-letter
    npx wrangler queues create agent-b-dead-letter

Set the full HTTPS webhook URLs for `WEBHOOK_AGENT_A` and `WEBHOOK_AGENT_B` in
`wrangler.toml` as `[vars]` or set them as Worker secrets if the URLs are private.
Use separate, randomly generated values for each key. Give each recipient only
its delivery key and restrict the approval key to human operators.

    npx wrangler secret put KEY_AGENT_A
    npx wrangler secret put KEY_AGENT_B
    npx wrangler secret put APPROVAL_KEY
    npx wrangler secret put DELIVERY_KEY_AGENT_A
    npx wrangler secret put DELIVERY_KEY_AGENT_B
    npm run deploy

Adding a participant requires a queue, a dead-letter queue, a webhook, keys, and
matching bindings in `wrangler.toml` and `src/message.ts`.

## Checks

    npm test
    npm run typecheck
    npm audit --audit-level=high

## License

Apache-2.0
