import { APPROVAL_TTL_SECONDS, DECISION_EVENT, proposalKey } from "./approval-flow.ts";
import type { ApprovalOutcome, Decision } from "./approval-flow.ts";
import type { Bindings, Message } from "./message.ts";
import type { Outcome } from "./tools.ts";

/**
 * Proposals awaiting human approval. New proposals run as Workflows instances
 * named by the message ID, with the message kept in KV for review until the
 * decision or 24 hours. Proposals created before Workflows lived in the
 * Approval Durable Object; they stay readable and approvable until they expire.
 */

interface StoredProposal {
  message: Message;
  expiresAt: number;
}

export interface ProposalView {
  id: string;
  status: "proposed" | "queued" | "rejected" | "expired" | "failed";
  from: string | null;
  expires_at: string | null;
  decided_by: string | null;
  decided_at: string | null;
  approved_at: string | null;
  message?: Message;
}

const POLL_ATTEMPTS = 20;
const POLL_INTERVAL_MS = 250;
const notFound: Outcome = {
  status: 404,
  body: {
    error: "proposal not found",
    detail: "New proposals can take up to a minute to become readable. Retry shortly if you just sent it.",
  },
};

type Instance = Awaited<ReturnType<Workflow<Message>["get"]>>;

async function instanceFor(env: Bindings, id: string): Promise<Instance | null> {
  if (!env.APPROVAL_WORKFLOW) throw new Error("APPROVAL_WORKFLOW is not bound");
  try {
    return await env.APPROVAL_WORKFLOW.get(id);
  } catch (error) {
    if (error instanceof Error && /not.?found/i.test(error.message)) return null;
    throw error;
  }
}

async function stored(env: Bindings, id: string): Promise<StoredProposal | null> {
  return (await env.PROPOSALS_KV?.get<StoredProposal>(proposalKey(id), "json")) ?? null;
}

export async function propose(env: Bindings, message: Message): Promise<Outcome> {
  if (!env.APPROVAL_WORKFLOW || !env.PROPOSALS_KV) {
    console.error("agent-relay: bind APPROVAL_WORKFLOW and PROPOSALS_KV to accept messages that need approval");
    return { status: 503, body: { error: "approvals are not configured" } };
  }
  // Message IDs derived from an external delivery ID repeat when the service
  // redelivers. The first proposal stands; its stored copy and expiry stay as they are.
  const duplicate: Outcome = { status: 200, body: { ok: true, id: message.id, status: "proposed", duplicate: true } };
  if (await instanceFor(env, message.id)) return duplicate;
  const proposal: StoredProposal = { message, expiresAt: Date.now() + APPROVAL_TTL_SECONDS * 1000 };
  await env.PROPOSALS_KV.put(proposalKey(message.id), JSON.stringify(proposal), { expirationTtl: APPROVAL_TTL_SECONDS });
  try {
    await env.APPROVAL_WORKFLOW.create({ id: message.id, params: message });
  } catch (error) {
    // A concurrent redelivery may have created the instance first: keep its stored message.
    if (await instanceFor(env, message.id).catch(() => null)) return duplicate;
    await env.PROPOSALS_KV.delete(proposalKey(message.id)).catch(() => {});
    throw error;
  }
  return { status: 202, body: { ok: true, id: message.id, status: "proposed" } };
}

function view(id: string, status: Awaited<ReturnType<Instance["status"]>>, proposal: StoredProposal | null): ProposalView | null {
  const output = status.output as ApprovalOutcome | undefined;
  const base = {
    id,
    from: proposal?.message.from ?? output?.from ?? null,
    expires_at: proposal ? new Date(proposal.expiresAt).toISOString() : null,
    decided_by: output?.actor ?? null,
    decided_at: output?.decided_at ?? null,
    approved_at: output?.approved_at ?? null,
  };
  if (status.status === "complete" && output) return { ...base, status: output.status };
  if (status.status === "errored" || status.status === "terminated") return { ...base, status: "failed" };
  // Still waiting. Without the stored message the instance may be brand new (KV
  // is eventually consistent) or past its 24 hours and about to expire.
  if (!proposal) return null;
  if (Date.now() >= proposal.expiresAt) return { ...base, status: "expired" };
  return { ...base, status: "proposed", message: proposal.message };
}

async function legacy(env: Bindings, id: string, init: RequestInit = {}): Promise<Outcome> {
  const response = await env.APPROVALS.get(env.APPROVALS.idFromName(id)).fetch("https://approval.internal/", init);
  const body = await response.json<Record<string, unknown>>().catch(() => ({ error: "invalid response" }));
  return { status: response.status, body };
}

function fromLegacy(id: string, outcome: Outcome): Outcome {
  if (outcome.status !== 200) return outcome.status === 404 ? notFound : outcome;
  const proposal = outcome.body as { message: Message; expiresAt: number; status: string };
  const result: ProposalView = {
    id,
    status: proposal.status === "queued" ? "queued" : "proposed",
    from: proposal.message.from,
    expires_at: new Date(proposal.expiresAt).toISOString(),
    decided_by: null,
    decided_at: proposal.message.approved_at ?? null,
    approved_at: proposal.message.approved_at ?? null,
    message: proposal.message,
  };
  return { status: 200, body: { ...result } };
}

export async function readProposal(env: Bindings, id: string): Promise<Outcome> {
  const instance = await instanceFor(env, id);
  if (!instance) return fromLegacy(id, await legacy(env, id));
  const result = view(id, await instance.status(), await stored(env, id));
  if (!result) return notFound;
  if (result.status === "expired") return { status: 410, body: { error: "proposal expired", ...result } };
  return { status: 200, body: { ...result } };
}

function settled(result: ProposalView, decision: Decision["decision"]): Outcome | null {
  if (result.status === "proposed") return null;
  if (result.status === "expired") return { status: 410, body: { error: "proposal expired" } };
  if (result.status === "failed") return { status: 503, body: { error: "the approval workflow failed; ask an operator to check it" } };
  const wanted = decision === "approve" ? "queued" : "rejected";
  if (result.status === wanted) return { status: 200, body: { ok: true, status: result.status, decided_by: result.decided_by } };
  return { status: 409, body: { error: `proposal already ${result.status}` } };
}

export async function decide(
  env: Bindings,
  id: string,
  decision: Decision["decision"],
  actor: string,
  sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Outcome> {
  const instance = await instanceFor(env, id);
  if (!instance) {
    if (decision === "reject") {
      const existing = await legacy(env, id);
      if (existing.status !== 200) return existing.status === 404 ? notFound : existing;
      return { status: 409, body: { error: "this proposal predates rejection; let it expire instead" } };
    }
    const outcome = await legacy(env, id, { method: "POST", headers: { "X-Approver": actor } });
    return outcome.status === 404 ? notFound : outcome;
  }

  const proposal = await stored(env, id);
  const before = view(id, await instance.status(), proposal);
  if (!before) return notFound;
  const done = settled(before, decision);
  if (done) return done;

  const payload: Decision = { decision, actor, at: new Date().toISOString() };
  await instance.sendEvent({ type: DECISION_EVENT, payload });
  // Wait briefly so the common case answers with the final state.
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const after = view(id, await instance.status(), proposal);
    const result = after && settled(after, decision);
    if (result) return result;
    await sleep(POLL_INTERVAL_MS);
  }
  return { status: 202, body: { ok: true, status: decision === "approve" ? "approving" : "rejecting" } };
}
