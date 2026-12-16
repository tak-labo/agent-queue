import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { MiddlewareHandler } from "hono";
import { deliver } from "./delivery.ts";
import { BATCH_SIZE, LEASE_SECONDS, parseLeaseIds, parseReleases } from "./inbox.ts";
import { AGENTS, bindingSuffix, enqueue, fitsInQueue, inboxFor, parseMessage } from "./message.ts";
import type { Agent, Bindings } from "./message.ts";
import { observe } from "./observe.ts";

export { Approval } from "./approval.ts";
export { Inbox } from "./inbox.ts";

type Env = { Bindings: Bindings; Variables: { sender: Agent } };

const app = new Hono<Env>();
const PROPOSAL_ID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

function bearer(header?: string): string {
  return /^Bearer (\S+)$/i.exec(header ?? "")?.[1] ?? "";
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

/** Accepts exactly one agent key that is not also an approval or delivery key. */
const agentOnly: MiddlewareHandler<Env> = async (c, next) => {
  const key = bearer(c.req.header("authorization"));
  const identities = agentIdentities(c.env, key);
  if (identities.length !== 1 || matches(key, c.env.APPROVAL_KEY) || isDeliveryKey(c.env, key)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  c.set("sender", identities[0]);
  await next();
};

app.post("/send", agentOnly, bodyLimit({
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
      const response = await proposal.fetch("https://approval.internal/", {
        method: "PUT",
        body: JSON.stringify(message),
      });
      if (response.ok) await observe(c.env, "proposed", { message, actor: message.from });
      return response;
    }
    await enqueue(c.env, message);
    await observe(c.env, "sent", { message, actor: message.from });
    return c.json({ ok: true, id: message.id });
  } catch {
    return c.json({ error: "message could not be accepted" }, 503);
  }
});

const smallBody = bodyLimit({
  maxSize: 16_000,
  onError: (c) => c.json({ error: "request too large" }, 413),
});

function boundedInteger(value: unknown, { min, max, default: fallback }: { min: number; max: number; default: number }) {
  if (value === undefined) return fallback;
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max ? value as number : null;
}

async function forwardToInbox(agent: Agent, env: Bindings, path: string, init: RequestInit): Promise<Response> {
  try {
    return await inboxFor(env, agent).fetch(`https://inbox.internal${path}`, init);
  } catch {
    return Response.json({ error: "inbox unavailable" }, { status: 503 });
  }
}

app.post("/inbox/pull", agentOnly, smallBody, async (c) => {
  const input: unknown = await c.req.json().catch(() => ({}));
  const options = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
  const maxMessages = boundedInteger(options.max_messages, BATCH_SIZE);
  const leaseSeconds = boundedInteger(options.lease_seconds, LEASE_SECONDS);
  if (maxMessages === null || leaseSeconds === null) return c.json({ error: "invalid pull options" }, 400);
  const response = await forwardToInbox(c.get("sender"), c.env, "/pull", {
    method: "POST",
    body: JSON.stringify({ max_messages: maxMessages, lease_seconds: leaseSeconds }),
  });
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
});

app.post("/inbox/ack", agentOnly, smallBody, async (c) => {
  const input: unknown = await c.req.json().catch(() => null);
  if (typeof input !== "object" || input === null) return c.json({ error: "invalid ack" }, 400);
  const { acks, releases } = input as Record<string, unknown>;
  const leaseIds = parseLeaseIds(acks);
  const released = parseReleases(releases);
  if (!leaseIds || !released || leaseIds.length + released.length === 0) {
    return c.json({ error: "invalid ack" }, 400);
  }
  return forwardToInbox(c.get("sender"), c.env, "/ack", {
    method: "POST",
    body: JSON.stringify({ acks: leaseIds, releases: released }),
  });
});

app.get("/inbox/connect", agentOnly, (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "expected a WebSocket upgrade" }, 426);
  }
  return forwardToInbox(c.get("sender"), c.env, "/connect", { headers: { Upgrade: "websocket" } });
});

app.get("/inbox/status", agentOnly, (c) => forwardToInbox(c.get("sender"), c.env, "/status", {}));

app.use("/operators/*", async (c, next) => {
  const key = bearer(c.req.header("authorization"));
  if (!matches(key, c.env.APPROVAL_KEY) || agentIdentities(c.env, key).length || isDeliveryKey(c.env, key)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
  c.header("Cache-Control", "no-store");
});

app.get("/operators/inboxes/:agent/dead-letters", (c) => {
  const agent = AGENTS.find((name) => name === c.req.param("agent"));
  if (!agent) return c.json({ error: "inbox not found" }, 404);
  return forwardToInbox(agent, c.env, "/dead-letters", {});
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
