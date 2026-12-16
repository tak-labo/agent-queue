import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { MiddlewareHandler } from "hono";
import { agentForKey, agentIdentities, bearer, isDeliveryKey, matches } from "./auth.ts";
import { deliver } from "./delivery.ts";
import { AGENTS, inboxFor } from "./message.ts";
import type { Agent, Bindings } from "./message.ts";
import { inboxStatus, PROPOSAL_ID, proposalStatus, pullInbox, settleInbox, submit } from "./tools.ts";
import type { Outcome } from "./tools.ts";

export { Approval } from "./approval.ts";
export { Inbox } from "./inbox.ts";

type Env = { Bindings: Bindings; Variables: { sender: Agent } };

const app = new Hono<Env>();

/** Accepts exactly one agent key that is not also an approval or delivery key. */
const agentOnly: MiddlewareHandler<Env> = async (c, next) => {
  const agent = agentForKey(c.env, bearer(c.req.header("authorization")));
  if (!agent) return c.json({ error: "unauthorized" }, 401);
  c.set("sender", agent);
  await next();
};

const smallBody = bodyLimit({
  maxSize: 16_000,
  onError: (c) => c.json({ error: "request too large" }, 413),
});

function reply({ status, body }: Outcome, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers });
}

async function jsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const input: unknown = await request.json().catch(() => null);
  return typeof input === "object" && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

app.post("/send", agentOnly, bodyLimit({
  maxSize: 160_000,
  onError: (c) => c.json({ error: "request too large" }, 413),
}), async (c) => reply(await submit(c.env, c.get("sender"), await c.req.json().catch(() => null))));

app.post("/inbox/pull", agentOnly, smallBody, async (c) => {
  const options = c.req.header("content-length") === "0" ? {} : await jsonObject(c.req.raw);
  if (!options) return c.json({ error: "invalid pull options" }, 400);
  return reply(await pullInbox(c.env, c.get("sender"), options), { "Cache-Control": "no-store" });
});

app.post("/inbox/ack", agentOnly, smallBody, async (c) => {
  const input = await jsonObject(c.req.raw);
  if (!input) return c.json({ error: "invalid ack" }, 400);
  return reply(await settleInbox(c.env, c.get("sender"), input));
});

app.get("/inbox/connect", agentOnly, async (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "expected a WebSocket upgrade" }, 426);
  }
  try {
    return await inboxFor(c.env, c.get("sender")).fetch("https://inbox.internal/connect", { headers: { Upgrade: "websocket" } });
  } catch {
    return c.json({ error: "inbox unavailable" }, 503);
  }
});

app.get("/inbox/status", agentOnly, async (c) => reply(await inboxStatus(c.env, c.get("sender"))));

app.get("/my-proposals/:id", agentOnly, async (c) => {
  return reply(await proposalStatus(c.env, c.get("sender"), c.req.param("id")), { "Cache-Control": "no-store" });
});

app.use("/operators/*", async (c, next) => {
  const key = bearer(c.req.header("authorization"));
  if (!matches(key, c.env.APPROVAL_KEY) || agentIdentities(c.env, key).length || isDeliveryKey(c.env, key)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
  c.header("Cache-Control", "no-store");
});

app.get("/operators/inboxes/:agent/dead-letters", async (c) => {
  const agent = AGENTS.find((name) => name === c.req.param("agent"));
  if (!agent) return c.json({ error: "inbox not found" }, 404);
  try {
    return await inboxFor(c.env, agent).fetch("https://inbox.internal/dead-letters");
  } catch {
    return c.json({ error: "inbox unavailable" }, 503);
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

export { app };
export default { fetch: app.fetch, queue: deliver };
