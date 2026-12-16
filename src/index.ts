import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { MiddlewareHandler } from "hono";
import { accessConfig, verifyAccessToken } from "./access.ts";
import { agentForKey, agentIdentities, bearer, isDeliveryKey, matches } from "./auth.ts";
import { deliver } from "./delivery.ts";
import { bodyParticipants, bodyResponse } from "./bodies.ts";
import { MAX_PAYLOAD_BYTES, relayGitHubEvent, secretFor, verifySignature } from "./github.ts";
import { LEASE_SECONDS } from "./inbox.ts";
import { AGENTS, bindingSuffix, inboxFor } from "./message.ts";
import type { Agent, Bindings } from "./message.ts";
import { decide, readProposal } from "./proposals.ts";
import { inboxStatus, PROPOSAL_ID, proposalStatus, pullInbox, settleInbox, submit } from "./tools.ts";
import type { Outcome } from "./tools.ts";

export { Approval } from "./approval.ts";
export { Inbox } from "./inbox.ts";

type Env = { Bindings: Bindings; Variables: { sender: Agent; operator: string } };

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

// Room for a 5 MiB body plus JSON escaping and the other fields.
app.post("/send", agentOnly, bodyLimit({
  maxSize: 7 * 1024 * 1024,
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
  const leaseSeconds = c.req.query("lease_seconds");
  if (leaseSeconds !== undefined) {
    const value = Number(leaseSeconds);
    if (!Number.isInteger(value) || value < LEASE_SECONDS.min || value > LEASE_SECONDS.max) {
      return c.json({ error: `lease_seconds must be an integer from ${LEASE_SECONDS.min} to ${LEASE_SECONDS.max}` }, 400);
    }
  }
  const target = `https://inbox.internal/connect${leaseSeconds ? `?lease_seconds=${leaseSeconds}` : ""}`;
  try {
    return await inboxFor(c.env, c.get("sender")).fetch(target, { headers: { Upgrade: "websocket" } });
  } catch {
    return c.json({ error: "inbox unavailable" }, 503);
  }
});

app.get("/inbox/status", agentOnly, async (c) => reply(await inboxStatus(c.env, c.get("sender"))));

/**
 * A body stored in R2 is readable by the message's sender or recipient with
 * their agent key, or by the recipient's webhook with its delivery key.
 */
app.get("/messages/:id/body", async (c) => {
  const id = c.req.param("id");
  if (!PROPOSAL_ID.test(id)) return c.json({ error: "body not found" }, 404);
  const key = bearer(c.req.header("authorization"));
  const agent = agentForKey(c.env, key);
  if (!agent && !isDeliveryKey(c.env, key)) return c.json({ error: "unauthorized" }, 401);
  const participants = await bodyParticipants(c.env, id).catch(() => undefined);
  if (participants === undefined) return c.json({ error: "body unavailable" }, 503);
  const recipientKey = participants && AGENTS.find((name) => name === participants.to);
  const allowed = participants && (agent
    ? agent === participants.from || agent === participants.to
    : Boolean(recipientKey) && matches(key, c.env[`DELIVERY_KEY_${bindingSuffix(recipientKey!)}`]));
  if (!allowed) return c.json({ error: "body not found; bodies are kept for 7 days" }, 404);
  return bodyResponse(c.env, id);
});

/**
 * GitHub webhooks, one URL and secret per agent. Nothing is parsed before the
 * signature over the raw body checks out.
 */
app.post("/webhooks/github/:agent", bodyLimit({
  maxSize: MAX_PAYLOAD_BYTES,
  onError: (c) => c.json({ error: "payload too large" }, 413),
}), async (c) => {
  const agent = AGENTS.find((name) => name === c.req.param("agent"));
  const secret = agent && secretFor(c.env, agent);
  if (!agent || !secret) return c.json({ error: "not found" }, 404);
  const raw = await c.req.arrayBuffer();
  if (!await verifySignature(secret, raw, c.req.header("x-hub-signature-256"))) {
    return c.json({ error: "invalid signature" }, 401);
  }
  if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
    return c.json({ error: "set the webhook content type to application/json" }, 415);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return c.json({ error: "invalid JSON" }, 400);
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return c.json({ error: "invalid payload" }, 400);
  const outcome = await relayGitHubEvent(c.env, {
    agent,
    event: c.req.header("x-github-event") ?? "",
    deliveryId: c.req.header("x-github-delivery") ?? "",
    payload: payload as Record<string, unknown>,
  });
  return reply(outcome);
});

app.get("/my-proposals/:id", agentOnly, async (c) => {
  return reply(await proposalStatus(c.env, c.get("sender"), c.req.param("id")), { "Cache-Control": "no-store" });
});

/**
 * Operators sign in with Cloudflare Access when ACCESS_TEAM_DOMAIN and
 * ACCESS_AUD are set; the approval key is then refused. Without Access the
 * approval key is required, as before.
 */
const operatorOnly: MiddlewareHandler<Env> = async (c, next) => {
  const config = accessConfig(c.env);
  let actor: string | null = null;
  if (config) {
    try {
      actor = (await verifyAccessToken(c.req.header("cf-access-jwt-assertion"), config))?.actor ?? null;
    } catch (error) {
      console.error(`agent-relay: Access verification failed: ${error instanceof Error ? error.message : "unknown error"}`);
      return c.json({ error: "operator sign-in is temporarily unavailable" }, 503);
    }
  } else {
    const key = bearer(c.req.header("authorization"));
    if (matches(key, c.env.APPROVAL_KEY) && !agentIdentities(c.env, key).length && !isDeliveryKey(c.env, key)) {
      actor = "approval-key";
    }
  }
  if (!actor) return c.json({ error: "unauthorized" }, 401);
  c.set("operator", actor);
  await next();
  c.header("Cache-Control", "no-store");
};

app.use("/operators/*", operatorOnly);
app.use("/proposals/*", operatorOnly);

app.get("/operators/inboxes/:agent/dead-letters", async (c) => {
  const agent = AGENTS.find((name) => name === c.req.param("agent"));
  if (!agent) return c.json({ error: "inbox not found" }, 404);
  try {
    return await inboxFor(c.env, agent).fetch("https://inbox.internal/dead-letters");
  } catch {
    return c.json({ error: "inbox unavailable" }, 503);
  }
});

async function proposalRoute(id: string, action: () => Promise<Outcome>): Promise<Response> {
  if (!PROPOSAL_ID.test(id)) return Response.json({ error: "proposal not found" }, { status: 404 });
  try {
    return reply(await action());
  } catch (error) {
    console.error(`agent-relay: proposal ${id} failed: ${error instanceof Error ? error.message : "unknown error"}`);
    return Response.json({ error: "proposal unavailable" }, { status: 503 });
  }
}

app.get("/proposals/:id/body", async (c) => {
  const id = c.req.param("id");
  if (!PROPOSAL_ID.test(id)) return c.json({ error: "body not found" }, 404);
  return bodyResponse(c.env, id);
});
app.get("/proposals/:id", (c) => proposalRoute(c.req.param("id"), () => readProposal(c.env, c.req.param("id"))));
app.post("/proposals/:id/approve", (c) => proposalRoute(c.req.param("id"),
  () => decide(c.env, c.req.param("id"), "approve", c.get("operator"))));
app.post("/proposals/:id/reject", (c) => proposalRoute(c.req.param("id"),
  () => decide(c.env, c.req.param("id"), "reject", c.get("operator"))));

export { app };
export default { fetch: app.fetch, queue: deliver };
