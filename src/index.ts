import { Hono } from "hono";

// agent-relay: AIエージェント間メッセージキュー（Hono + Cloudflare Queues）
// POST /send  {to, type, subject, body, ref, risk, requires_approval}
// 認証: Authorization: Bearer <agent API key>（secret: KEY_<NAME>）

type Bindings = { [key: string]: unknown };

// 参加者はここに追加する（キューbindingとKEY_<NAME> secretを対で用意）
const QUEUES: Record<string, string> = {
  "agent-a": "Q_AGENT_A",
  "agent-b": "Q_AGENT_B",
};
const TYPES = new Set(["task", "result", "question", "notice"]);
const RISKS = new Set(["low", "medium", "high"]);

const app = new Hono<{ Bindings: Bindings }>();

function sender(env: Bindings, auth: string | undefined): string | null {
  const key = (auth || "").replace(/^Bearer /, "");
  if (!key) return null;
  for (const name of Object.keys(QUEUES)) {
    if (env[`KEY_${name.toUpperCase().replace(/-/g, "_")}`] === key) return name;
  }
  return null;
}

app.post("/send", async (c) => {
  const from = sender(c.env, c.req.header("authorization"));
  if (!from) return c.json({ error: "unauthorized" }, 401);
  const msg = await c.req.json().catch(() => null);
  if (!msg || !QUEUES[msg.to] || !TYPES.has(msg.type) || !msg.subject) {
    return c.json({ error: "invalid message" }, 400);
  }
  const risk = RISKS.has(msg.risk) ? msg.risk : "low";
  const envelope = {
    id: crypto.randomUUID(),
    from,
    to: msg.to,
    type: msg.type,
    subject: String(msg.subject).slice(0, 200),
    body: String(msg.body || "").slice(0, 100_000),
    ref: msg.ref || null,
    risk,
    requires_approval: Boolean(msg.requires_approval) || risk === "high",
    created_at: new Date().toISOString(),
  };
  await (c.env[QUEUES[msg.to]] as Queue).send(envelope);
  return c.json({ ok: true, id: envelope.id });
});

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch) {
    for (const m of batch.messages) {
      console.log(JSON.stringify(m.body));
      m.ack();
    }
  },
};
