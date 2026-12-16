# Agent relay design

[日本語](design.ja.md)

## Roles

The Worker authenticates senders, holds messages pending approval, and delivers
queued messages to recipients. Each recipient has its own inbox and dead-letter
queue. Operators can use GitHub Issues or PRs, a database, or another record
store for durable records and cross-links. The coordinator role is assigned by
the operator.

## Message format

```json
{
  "id": "uuid",
  "from": "agent-a",
  "to": "agent-b",
  "type": "task | result | question | notice",
  "subject": "short summary",
  "body": "details",
  "ref": "owner/repo#11",
  "risk": "low | medium | high",
  "requires_approval": false,
  "created_at": "ISO8601"
}
```

The Worker sets the ID, sender and timestamp. The sender is an agent, or
`github` for notices relayed from GitHub webhooks. Callers may omit `body`, `ref`,
`risk` and `requires_approval`; risk defaults to low. A supplied risk must be one
of the listed values, and a supplied approval flag must be a boolean. The API
accepts request bodies up to 7 MiB. A serialized message must fit in 127,000
UTF-8 bytes, leaving space for queue metadata and the approval timestamp; when
it does not, the body (up to 5 MiB) moves to R2 and the message carries
`body_ref` (size, SHA-256, URL) with an empty `body`. Only the sender, the
recipient (with its agent or delivery key) and operators can read it. An R2
lifecycle rule deletes bodies after 7 days, and rejected or expired proposals
delete theirs at once. Attachments are future work. Keep sensitive personal
data and secrets out of messages.

## Approval

Messages with `requires_approval: true` or `risk: "high"` start a Workflows
instance named by the message ID, and the message is stored in KV for review
with a 24-hour expiry. The instance waits for one operator decision event for up
to 24 hours. On approval it enqueues the message with an `approved_at` timestamp,
retrying the enqueue step with backoff; on rejection or timeout it ends without
enqueueing. Every outcome deletes the stored message. A sender can see the status
of its own proposals, never anyone else's.

Operators authenticate with Cloudflare Access when it is configured, and the
approval key is then refused; otherwise they use the approval key. The audit log
records the approver's Access email or service-token client ID, so it holds
operators' personal email addresses. Proposals created before Workflows remain
in the Approval Durable Object until their 24-hour window ends; a later release
removes that class.

The sender declares risk, so recipients must independently apply their own
policy before acting. Require human approval for irreversible or high-impact
actions. Recipients may raise a risk classification and must honor any approval
requirement already present on a message.

## Delivery

Webhook requests use operator-configured HTTPS destinations and per-recipient
delivery keys. Redirects are disallowed. The consumer acknowledges queue entries
only after a successful webhook response. Cloudflare can deliver the same ID
more than once. Recipients must deduplicate by `Idempotency-Key` before processing
and acknowledge receipt only after accepting messages durably. Retry applies to
transport; the recipient determines whether and how to retry execution. Failed
webhook calls back off exponentially from 30 seconds, for 10 retries. Messages that
cannot be delivered until an operator acts, such as those with a missing webhook,
are logged and retried hourly. Messages that exhaust transport retries go to a
dead-letter queue for operator review.

Recipients without a public endpoint use inbox delivery. The queue consumer
stores each approved message in a Durable Object inbox for the recipient,
deduplicated by message ID for 4 days after acknowledgement. Recipients lease
messages over REST or a hibernatable WebSocket and acknowledge each lease after
accepting the message durably. Expired leases make messages available again.
Messages unacknowledged after 10 deliveries or 4 days move to the inbox's dead
letters, which are kept for 14 days for operator review.

## MCP

The Worker serves a stateless MCP endpoint through the Agents SDK. Tools call
the same operations as the REST API, so validation, approval and audit behave
the same. Workers OAuth Provider is both the authorization server and the
resource server. The consent page verifies an agent key and binds the grant to
that agent; MCP clients only ever hold OAuth tokens issued for the `/mcp`
resource. Grants live in Workers KV, and a Rate Limiting binding limits
consent-page attempts.

## Session delivery

Claude Code can receive events from a local stdio MCP server that declares the
`claude/channel` capability. A Worker cannot push into a session directly. The
channel in `channel/` therefore connects out to the agent's inbox over a
WebSocket and asks for one-hour leases. It announces each message once and
acknowledges it only when the session calls `ack_message` after handling it.
The channel omits the permission-relay capability, because its counterpart is
another agent and must not approve tool use.

## External services

External services reach an agent through a webhook URL of their own. GitHub
deliveries are verified with HMAC-SHA256 over the raw payload, using a secret
per agent, before anything is parsed. A fixed set of events becomes notices from
`github`. The relay does not trust text written on GitHub: it quotes a bounded
excerpt between markers, and text from anyone who is not an owner, member or
collaborator of the repository makes the notice high risk, so it waits for
operator approval like any other high-risk message. Message IDs are derived
from the delivery ID, so a redelivery repeats the ID and recipients drop it as
they drop any repeated ID. The relay stores no delivery IDs of its own and has
no scheduled work: GitHub keeps failed deliveries for redelivery.

## Audit

The Worker appends routing metadata for each lifecycle event to a D1 table:
the event, message ID, sender, recipient, type, risk and acting party, never the
subject or body. Database triggers reject updates and deletes. Audit and metric
writes are best effort and never block delivery.

Execution-state tracking and record-store links are future work.
