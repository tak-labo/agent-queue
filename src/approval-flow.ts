import { deleteBody } from "./bodies.ts";
import { enqueue } from "./message.ts";
import type { Bindings, Message } from "./message.ts";
import { observe } from "./observe.ts";

export const APPROVAL_TTL_SECONDS = 24 * 60 * 60;
export const DECISION_EVENT = "decision";

export interface Decision {
  decision: "approve" | "reject";
  actor: string;
  at: string;
}

export interface ApprovalOutcome {
  status: "queued" | "rejected" | "expired";
  /** The sender, so it can check its proposal after the message is deleted. */
  from: string;
  actor: string | null;
  decided_at: string | null;
  approved_at: string | null;
}

/** The subset of WorkflowStep the approval flow uses, so tests can drive it. */
export interface ApprovalStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(name: string, config: Record<string, unknown>, callback: () => Promise<T>): Promise<T>;
  waitForEvent<T>(name: string, options: { type: string; timeout: string | number }): Promise<{ payload: Readonly<T> }>;
}

export const proposalKey = (id: string) => `proposal:${id}`;

/**
 * One workflow instance per proposal, named by the message ID. It waits up to
 * 24 hours for one operator decision, then enqueues, rejects or expires.
 */
export async function approvalFlow(message: Message, step: ApprovalStep, env: Bindings): Promise<ApprovalOutcome> {
  let decision: Decision;
  try {
    ({ payload: decision } = await step.waitForEvent<Decision>("wait for operator decision", {
      type: DECISION_EVENT,
      timeout: "24 hours",
    }));
  } catch {
    await step.do("record expiry", async () => {
      await env.PROPOSALS_KV?.delete(proposalKey(message.id));
      await deleteBody(env, message);
      await observe(env, "expired", { message, actor: "relay" });
      return null;
    });
    return { status: "expired", from: message.from, actor: null, decided_at: null, approved_at: null };
  }

  if (decision.decision === "reject") {
    await step.do("record rejection", async () => {
      await env.PROPOSALS_KV?.delete(proposalKey(message.id));
      await deleteBody(env, message);
      await observe(env, "rejected", { message, actor: decision.actor });
      return null;
    });
    return { status: "rejected", from: message.from, actor: decision.actor, decided_at: decision.at, approved_at: null };
  }

  const approved: Message = { ...message, approved_at: decision.at };
  // Workflows retries the step; an interrupted step can enqueue the same ID twice,
  // which recipients already deduplicate.
  await step.do("enqueue approved message", {
    retries: { limit: 10, delay: "30 seconds", backoff: "exponential" },
    timeout: "1 minute",
  }, async () => {
    await enqueue(env, approved);
    return null;
  });
  await step.do("record approval", async () => {
    await env.PROPOSALS_KV?.delete(proposalKey(message.id));
    await observe(env, "approved", { message: approved, actor: decision.actor });
    return null;
  });
  return { status: "queued", from: message.from, actor: decision.actor, decided_at: decision.at, approved_at: decision.at };
}
