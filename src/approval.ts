import { enqueue } from "./message.ts";
import { observe } from "./observe.ts";
import type { Bindings, Message } from "./message.ts";

const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

interface Proposal {
  message: Message;
  expiresAt: number;
  status: "proposed" | "approved" | "queued";
}

type ApprovalResult = 200 | 404 | 410 | 503;

const ERRORS = {
  404: "proposal not found",
  410: "proposal expired",
  503: "queue unavailable; retry this approval",
};

export class Approval {
  readonly #state: DurableObjectState;
  readonly #env: Bindings;
  #inFlight?: Promise<ApprovalResult>;

  constructor(state: DurableObjectState, env: Bindings) {
    this.#state = state;
    this.#env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const storage = this.#state.storage;
    if (request.method === "PUT") {
      const message = await request.json<Message>();
      const expiresAt = Date.now() + APPROVAL_TTL_MS;
      await storage.setAlarm(expiresAt);
      await storage.put<Proposal>("proposal", { message, expiresAt, status: "proposed" });
      return Response.json({ ok: true, id: message.id, status: "proposed" }, { status: 202 });
    }

    if (request.method === "POST") {
      // Share the enqueue result across simultaneous approval requests for this ID.
      const actor = request.headers.get("X-Approver") ?? "operator";
      this.#inFlight ??= this.#approve(actor).finally(() => { this.#inFlight = undefined; });
      const status = await this.#inFlight;
      const body = status === 200 ? { ok: true, status: "queued" } : { error: ERRORS[status] };
      return Response.json(body, { status });
    }

    const proposal = await storage.get<Proposal>("proposal");
    if (!proposal) return Response.json({ error: ERRORS[404] }, { status: 404 });
    if (Date.now() >= proposal.expiresAt) return Response.json({ error: ERRORS[410] }, { status: 410 });
    return Response.json(proposal);
  }

  async #approve(actor: string): Promise<ApprovalResult> {
    const storage = this.#state.storage;
    const proposal = await storage.get<Proposal>("proposal");
    if (!proposal) return 404;
    if (Date.now() >= proposal.expiresAt) return 410;
    if (proposal.status === "queued") return 200;

    const message = {
      ...proposal.message,
      approved_at: proposal.message.approved_at ?? new Date().toISOString(),
    };
    await storage.put<Proposal>("proposal", { ...proposal, message, status: "approved" });
    try {
      await enqueue(this.#env, message);
    } catch {
      return 503;
    }
    // An interrupted write can lead to redelivery with the same message ID.
    await storage.put<Proposal>("proposal", { ...proposal, message, status: "queued" });
    await observe(this.#env, "approved", { message, actor });
    return 200;
  }

  async alarm(): Promise<void> {
    await this.#inFlight;
    await this.#state.storage.deleteAll();
  }
}
