import { bodyBytes, deleteBody, MAX_BODY_BYTES, offloadBody } from "./bodies.ts";
import { BATCH_SIZE, LEASE_SECONDS, parseLeaseIds, parseReleases } from "./inbox.ts";
import { enqueue, fitsInQueue, inboxFor, parseMessage } from "./message.ts";
import type { Agent, Bindings, Message } from "./message.ts";
import { observe } from "./observe.ts";
import { propose, readProposal } from "./proposals.ts";

/**
 * Operations shared by the REST API and the MCP server. Each returns a status
 * and a JSON body; callers decide how to present them.
 */
export interface Outcome {
  status: number;
  body: Record<string, unknown>;
}

const PROPOSAL_ID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

async function json(response: Response): Promise<Outcome> {
  const body = await response.json<Record<string, unknown>>().catch(() => ({ error: "invalid response" }));
  return { status: response.status, body };
}

async function callInbox(env: Bindings, agent: Agent, path: string, init: RequestInit = {}): Promise<Outcome> {
  try {
    return await json(await inboxFor(env, agent).fetch(`https://inbox.internal${path}`, init));
  } catch {
    return { status: 503, body: { error: "inbox unavailable" } };
  }
}

const TOO_LARGE: Outcome = {
  status: 413,
  body: { error: `message too large; bodies may be up to ${MAX_BODY_BYTES} bytes and other fields must stay small` },
};

export async function submit(env: Bindings, sender: Agent, input: unknown): Promise<Outcome> {
  let message = parseMessage(input, sender);
  if (!message) return { status: 400, body: { error: "invalid message" } };
  if (!fitsInQueue(message)) {
    // Only a body that will not fit inline goes to R2; small messages are unchanged.
    if (!env.BODIES || bodyBytes(message.body) > MAX_BODY_BYTES) return TOO_LARGE;
    const offloaded = { ...message, body: "" };
    if (!fitsInQueue({ ...offloaded, body_ref: { size: 0, sha256: "0".repeat(64), url: "" } })) return TOO_LARGE;
    try {
      message = await offloadBody(env, message);
    } catch {
      return { status: 503, body: { error: "message could not be accepted" } };
    }
  }
  return accept(env, message);
}

/** Proposes or enqueues a parsed message and records it. */
export async function accept(env: Bindings, message: Message): Promise<Outcome> {
  try {
    if (message.requires_approval) {
      const outcome = await propose(env, message);
      if (outcome.status < 300) await observe(env, "proposed", { message, actor: message.from });
      else await deleteBody(env, message).catch(() => {});
      return outcome;
    }
    await enqueue(env, message);
    await observe(env, "sent", { message, actor: message.from });
    return { status: 200, body: { ok: true, id: message.id } };
  } catch {
    await deleteBody(env, message).catch(() => {});
    return { status: 503, body: { error: "message could not be accepted" } };
  }
}

function boundedInteger(value: unknown, { min, max, default: fallback }: { min: number; max: number; default: number }) {
  if (value === undefined || value === null) return fallback;
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max ? value as number : null;
}

export async function pullInbox(env: Bindings, agent: Agent, options: Record<string, unknown>): Promise<Outcome> {
  const maxMessages = boundedInteger(options.max_messages, BATCH_SIZE);
  const leaseSeconds = boundedInteger(options.lease_seconds, LEASE_SECONDS);
  if (maxMessages === null || leaseSeconds === null) return { status: 400, body: { error: "invalid pull options" } };
  return callInbox(env, agent, "/pull", {
    method: "POST",
    body: JSON.stringify({ max_messages: maxMessages, lease_seconds: leaseSeconds }),
  });
}

export async function settleInbox(env: Bindings, agent: Agent, input: Record<string, unknown>): Promise<Outcome> {
  const acks = parseLeaseIds(input.acks ?? undefined);
  const releases = parseReleases(input.releases ?? undefined);
  if (!acks || !releases || acks.length + releases.length === 0) return { status: 400, body: { error: "invalid ack" } };
  return callInbox(env, agent, "/ack", { method: "POST", body: JSON.stringify({ acks, releases }) });
}

export function inboxStatus(env: Bindings, agent: Agent): Promise<Outcome> {
  return callInbox(env, agent, "/status");
}

/** A sender may check its own proposals; anyone else sees "not found". */
export async function proposalStatus(env: Bindings, agent: Agent, id: string): Promise<Outcome> {
  const notFound = { status: 404, body: { error: "proposal not found" } };
  if (!PROPOSAL_ID.test(id)) return notFound;
  try {
    const outcome = await readProposal(env, id);
    if (outcome.body.from !== agent) return outcome.status === 404 ? outcome : notFound;
    const { status, expires_at: expiresAt, decided_at: decidedAt, approved_at: approvedAt } = outcome.body;
    return {
      status: outcome.status,
      body: { id, status, expires_at: expiresAt, decided_at: decidedAt ?? null, approved_at: approvedAt ?? null },
    };
  } catch {
    return { status: 503, body: { error: "proposal unavailable" } };
  }
}

export { PROPOSAL_ID };
