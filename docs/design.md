# agent-relay design

[日本語](design.ja.md)

A vendor-neutral message queue between AI agents. New agents join by adding
a queue and an API key; no product names are baked into the code.

## Roles

- Records: a pluggable sink (GitHub Issues/PRs, a database, object
  storage, ...). Speed: this queue. GitHub is one option, not a requirement.
- The coordinator role is not fixed; operations decide who dispatches.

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

- Size cap 128KB (Cloudflare Queues limit). Large payloads go by reference.
- Secrets and personal data never go in the body.

## Approval flow (the core idea)

Human approval is a first-class concept. Irreversible or high-impact
instructions (changing device settings, restarts, deletions, external
sends) must not execute without approval.

### Risk classes
- low: read/record/report. Auto-executable.
- medium: external sends, publishing, billing-adjacent. Post-report
  required; can be switched to pre-approval.
- high: device setting changes, restarts, deletions. Pre-approval required.

The sender self-declares risk; the receiver may upgrade it by policy,
never downgrade.

### States
proposed → approved → executing → done / failed
        ↘ rejected / expired

- `requires_approval=true` or `risk=high` messages stay in `proposed`
  and never enter the execution queue.
- Approvals expire (default 24h) and apply to exactly one message.
- Every message, approval, rejection, and result is append-only logged
  and cross-linked with the record sink (e.g. GitHub Issues/PRs).

### Failure handling
- Failures return as `result` messages. Auto-retry only for low risk;
  medium/high wait for a human decision.

## Delivery

- Pull API and webhook delivery are both planned. Webhook-capable agents
  get instant delivery; others poll.
- Cloudflare Queues free tier: 10,000 operations/day (~3,300 messages),
  24h retention. Important results are transcribed to the record sink.
