import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deliver } from "./delivery.ts";
import { AGENTS, bindingSuffix, enqueue, fitsInQueue, parseMessage } from "./message.ts";
import type { Agent, Bindings } from "./message.ts";

export { Approval } from "./approval.ts";

const app = new Hono<{ Bindings: Bindings; Variables: { sender: Agent } }>();
const PROPOSAL_ID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

function bearer(header?: string): string {
  return /^Bearer ([a-z\d._~+/-]+=*)$/i.exec(header ?? "")?.[1] ?? "";
}

function matches(key: string, expected?: string): boolean {
  if (!key || !expected) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(key), digest(expected));
}

function agentIdentities(env: Bindings, key: string) {
  return AGENTS.filter((agent) => matches(key, env[`KEY_${bindingSuffix(agent)}`]));
}

function isDeliveryKey(env: Bindings, key: string): boolean {
  return AGENTS.some((agent) => matches(key, env[`DELIVERY_KEY_${bindingSuffix(agent)}`]));
}

app.post("/send", async (c, next) => {
  const key = bearer(c.req.header("authorization"));
  const identities = agentIdentities(c.env, key);
  if (identities.length !== 1 || matches(key, c.env.APPROVAL_KEY) || isDeliveryKey(c.env, key)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  c.set("sender", identities[0]);
  await next();
}, bodyLimit({
  maxSize: 160_000,
  onError: (c) => c.json({ error: "request too large" }, 413),
}), async (c) => {
  const input: unknown = await c.req.json().catch(() => null);
  const message = parseMessage(input, c.get("sender"));
  if (!message) return c.json({ error: "invalid message" }, 400);
  if (!fitsInQueue(message)) return c.json({ error: "message too large" }, 413);

  try {
    if (message.requires_approval) {
      const proposal = c.env.APPROVALS.get(c.env.APPROVALS.idFromName(message.id));
      return await proposal.fetch("https://approval.internal/", {
        method: "PUT",
        body: JSON.stringify(message),
      });
    }
    await enqueue(c.env, message);
    return c.json({ ok: true, id: message.id });
  } catch {
    return c.json({ error: "message could not be accepted" }, 503);
  }
});

app.use("/proposals/*", async (c, next) => {
  const key = bearer(c.req.header("authorization"));
  if (!matches(key, c.env.APPROVAL_KEY) || agentIdentities(c.env, key).length || isDeliveryKey(c.env, key)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
  c.header("Cache-Control", "no-store");
});

app.get("/proposals/:id", (c) => lookup(c.env, c.req.param("id"), "GET"));
app.post("/proposals/:id/approve", (c) => lookup(c.env, c.req.param("id"), "POST"));

async function lookup(env: Bindings, id: string, method: "GET" | "POST"): Promise<Response> {
  if (!PROPOSAL_ID.test(id)) return Response.json({ error: "proposal not found" }, { status: 404 });
  try {
    const proposal = env.APPROVALS.get(env.APPROVALS.idFromName(id));
    return await proposal.fetch("https://approval.internal/", { method });
  } catch {
    return Response.json({ error: "proposal unavailable" }, { status: 503 });
  }
}

export default { fetch: app.fetch, queue: deliver };
