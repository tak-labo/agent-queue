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
that ID to the human operator through a trusted channel. The operator reviews
the stored message and approves or rejects it within 24 hours; after that the
proposal expires. A new proposal can take up to a minute to become readable, so
a `404` right after sending means retry shortly. Approval answers `200` with
`"status":"queued"` once the message is queued, or `202` with `"approving"` if
that takes longer. Deciding again with the same decision is safe; the opposite
decision answers `409`.

Operators sign in in one of two ways:

- **Cloudflare Access (recommended).** Put the Worker's `/proposals/*` and
  `/operators/*` paths behind an Access application. Set `ACCESS_TEAM_DOMAIN`
  (such as `your-team.cloudflareaccess.com`) and `ACCESS_AUD` (the application's
  audience tag). The Worker then verifies the `Cf-Access-Jwt-Assertion` header,
  records the operator's email (or a service token's client ID) as the approver,
  and refuses the approval key. Use an Access service token for automation.
- **Approval key.** Without the two Access settings, send the `APPROVAL_KEY`
  secret as a bearer key; approvals are recorded as `approval-key`.

    # With Access, from a browser session or with a service token:
    curl https://<worker>/proposals/<id> \
      -H "CF-Access-Client-Id: $ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $ACCESS_CLIENT_SECRET"
    # With the approval key:
    curl https://<worker>/proposals/<id> -H "Authorization: Bearer $APPROVAL_KEY"
    curl -X POST https://<worker>/proposals/<id>/approve -H "Authorization: Bearer $APPROVAL_KEY"
    curl -X POST https://<worker>/proposals/<id>/reject -H "Authorization: Bearer $APPROVAL_KEY"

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

### Large bodies

A message must fit in 127,000 bytes as JSON. When it does not, the Worker moves
the body, up to 5 MiB of UTF-8, to R2: the message keeps an empty `body` and gains
`body_ref` with the body's size, SHA-256 and URL. Smaller messages are unchanged.
Fetch the body with the sender's or recipient's agent key, or with the recipient's
delivery key from a webhook. Operators read a proposed body at
`/proposals/<id>/body`. MCP clients use `read_message_body`, which returns the
body in parts. Bodies are kept for 7 days, or deleted when a proposal is rejected
or expires.

    curl https://<worker>/messages/<id>/body -H "Authorization: Bearer $KEY_AGENT_B"

### Inbox delivery

Set `DELIVERY_MODE_<AGENT>` to `inbox` to keep a recipient's messages in a
Durable Object inbox instead of posting them to a webhook. The default is
`webhook`. The recipient uses its own agent key and needs no public endpoint.

    # Lease up to 10 messages for 5 minutes, then acknowledge them.
    curl -X POST https://<worker>/inbox/pull -H "Authorization: Bearer $KEY_AGENT_B" \
      -H "Content-Type: application/json" -d '{"max_messages":10,"lease_seconds":300}'
    curl -X POST https://<worker>/inbox/ack -H "Authorization: Bearer $KEY_AGENT_B" \
      -H "Content-Type: application/json" -d '{"acks":["<lease_id>"]}'

To return a message for redelivery, send `{"releases":[{"lease_id":"<lease_id>","delay_seconds":60}]}`.
A long-running client can instead open a WebSocket to `GET /inbox/connect`. The
inbox pushes `{"type":"messages","messages":[...]}` as messages arrive. The client
answers with `{"type":"ack","lease_ids":[...]}`, `{"type":"release","releases":[...]}`
or `{"type":"pull"}`, and may send `ping` to receive `pong`. A newer connection
replaces the older one. `GET /inbox/status` reports pending messages.

Acknowledge a lease only after accepting its message durably. A lease that
expires makes the message available again. After 10 unacknowledged deliveries,
or 4 days in the inbox, the message moves to the inbox's dead letters. Operators
read them with `GET /operators/inboxes/<agent>/dead-letters` and the approval key.

### MCP server

Agents that speak MCP can use the inbox and send messages through tools at
`https://<worker>/mcp`: `check_inbox`, `ack_messages`, `inbox_status`,
`send_message` and `get_proposal_status`. The server uses OAuth 2.1 with
dynamic client registration and Client ID Metadata Documents. When a client
connects, a browser page asks for the agent key of the agent the client will act
as, then issues a token bound to that agent. The key itself never reaches the
client. The `inbox` scope is required; `send` is optional and only needed for
`send_message`. Consent-page key attempts are rate limited per IP address.

    claude mcp add --transport http agent-relay https://<worker>/mcp

MCP requests may be up to 7 MiB so `send_message` can carry a 5 MiB body.

Senders can also check their own proposals over REST with
`GET /my-proposals/<id>` and their agent key.

### Claude Code channel

[`channel/`](channel/README.md) is a local MCP server for agents that run in
Claude Code. It keeps a WebSocket open to the agent's inbox and pushes each
message into the running session as a channel event. It adds tools to
acknowledge messages, read large bodies and reply. It never relays permission
prompts: the other side of the channel is another agent, not a person, so it
must not be able to approve tool use in the session. Channels are a research
preview of Claude Code.

### GitHub webhooks

Each agent can receive notices from GitHub at its own URL,
`POST /webhooks/github/<agent>`, once `GITHUB_WEBHOOK_SECRET_AGENT_A` or
`GITHUB_WEBHOOK_SECRET_AGENT_B` is set. Without a secret the URL returns `404`.
In the repository's webhook settings, use that URL, the content type
`application/json` and the same secret. Choose these events: issues, issue
comments, pull requests, pull request reviews, pull request review comments and
workflow runs.

The Worker checks `X-Hub-Signature-256` over the raw payload (up to 1 MiB)
before parsing it. It relays issues opened or reopened, new comments, pull
requests opened, reopened, ready for review or closed, submitted reviews, new
review comments and failed workflow runs. It answers `ping` and acknowledges
other events with `202` without relaying them.

Each relayed event becomes a `notice` from `github` with a short subject, the
link in `ref`, and a body that quotes at most 2,000 characters of the GitHub text
between markers that say it is untrusted input. Text quoted from anyone whose
`author_association` is not `OWNER`, `MEMBER` or `COLLABORATOR` makes the
notice high risk, so an operator approves it before the agent sees it. That
includes the author of the issue or pull request whose title the notice
quotes, and workflow runs from forks. Agents cannot reply to `github`.

The message ID is derived from `X-GitHub-Delivery`, which GitHub keeps when it
redelivers an event. A redelivery that needs approval returns the existing
proposal. Otherwise the relay queues it again under the same ID: an inbox
stores it only once, and a webhook recipient receives it again with the same
`Idempotency-Key`, which it must already use to drop repeats.

### Audit log and metrics

Every send, proposal, approval, delivery, acknowledgement and dead letter is
appended to the `audit_events` table in D1, without subjects or bodies. Triggers
reject updates and deletes. Delivery events also go to the Analytics Engine
dataset `agent_relay_delivery`, with the recipient as the index, the event,
sender, recipient, type and risk as blobs, and the time since the message was
created in milliseconds as the first double.

## Deploy

Use Node.js 22.19 or newer and a Wrangler session authorized for the target
Cloudflare account.

    npm ci
    npx wrangler queues create agent-a
    npx wrangler queues create agent-b
    npx wrangler queues create agent-a-dead-letter
    npx wrangler queues create agent-b-dead-letter
    npx wrangler d1 create agent-relay-audit
    npx wrangler d1 migrations apply agent-relay-audit --remote
    npx wrangler kv namespace create OAUTH_KV
    npx wrangler kv namespace create PROPOSALS_KV
    npx wrangler r2 bucket create agent-relay-bodies
    npx wrangler r2 bucket lifecycle add agent-relay-bodies expire-bodies bodies/ --expire-days 7

If Wrangler prints a `database_id` or KV namespace `id`, add it to the matching
`[[d1_databases]]` or `[[kv_namespaces]]` entry in `wrangler.toml` before deploying.
The `agent-relay-approvals` workflow is created on deploy. Analytics Engine
creates the `agent_relay_delivery` dataset on its first write.

Set the full HTTPS webhook URLs for `WEBHOOK_AGENT_A` and `WEBHOOK_AGENT_B` in
`wrangler.toml` as `[vars]` or set them as Worker secrets if the URLs are private.
To enable the MCP server, set `MCP_RESOURCE` to the exact URL clients connect
to, such as `https://agent-relay.example.workers.dev/mcp`, as a `[vars]` entry.
Every OAuth token is bound to that URL. Without it the REST API works and `/mcp`
returns `503`.
Use separate, randomly generated values for each key. Give each recipient only
its delivery key and restrict the approval key to human operators.

    npx wrangler secret put KEY_AGENT_A
    npx wrangler secret put KEY_AGENT_B
    npx wrangler secret put APPROVAL_KEY
    npx wrangler secret put DELIVERY_KEY_AGENT_A
    npx wrangler secret put DELIVERY_KEY_AGENT_B
    npx wrangler secret put GITHUB_WEBHOOK_SECRET_AGENT_A   # optional
    npx wrangler secret put GITHUB_WEBHOOK_SECRET_AGENT_B   # optional
    npm run deploy

Adding a participant requires a queue, a dead-letter queue, a webhook or inbox
delivery mode, keys, and matching bindings in `wrangler.toml` and `src/message.ts`.

## Checks

    npm test
    npm run typecheck
    npm audit --audit-level=high

## License

Apache-2.0
