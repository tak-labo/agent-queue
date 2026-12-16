import { observe } from "./observe.ts";
import type { Bindings, Message } from "./message.ts";

const MAX_ENTRIES = 1_000;
const MAX_ATTEMPTS = 10;
const RETENTION_MS = 4 * 24 * 60 * 60 * 1000;
const DEAD_LETTER_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const LEASE_SECONDS = { min: 10, default: 300, max: 43_200 };
export const BATCH_SIZE = { min: 1, default: 10, max: 100 };
const PUSH_BATCH_SIZE = 20;
const MAX_RELEASE_DELAY_SECONDS = 43_200;

interface Entry {
  seq: number;
  message: Message;
  receivedAt: number;
  availableAt: number;
  attempts: number;
  lease?: { id: string; until: number };
}

interface Tombstone {
  seq: number;
  state: "pending" | "done";
  at: number;
}

export interface DeadLetter {
  message: Message;
  reason: string;
  attempts: number;
  deadAt: number;
}

export interface Leased {
  lease_id: string;
  attempts: number;
  message: Message;
}

export interface AckResult {
  acked: string[];
  released: string[];
  unknown: string[];
}

export interface Release {
  lease_id: string;
  delay_seconds?: number;
}

const entryKey = (seq: number) => `entry:${String(seq).padStart(16, "0")}`;
const deadKey = (seq: number) => `dead:${String(seq).padStart(16, "0")}`;

/**
 * One inbox per recipient. The queue consumer stores approved messages here;
 * the recipient leases them over REST, MCP or a hibernatable WebSocket and acks
 * each lease after accepting the message durably.
 */
export class Inbox {
  readonly #state: DurableObjectState;
  readonly #env: Bindings;

  constructor(state: DurableObjectState, env: Bindings) {
    this.#state = state;
    this.#env = env;
    if (typeof WebSocketRequestResponsePair === "function") {
      state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (request.method === "PUT" && pathname === "/messages") {
        return await this.#store(await request.json<Message>());
      }
      if (request.method === "POST" && pathname === "/pull") {
        const { max_messages, lease_seconds } = await request.json<{ max_messages: number; lease_seconds: number }>();
        return Response.json({ messages: await this.#lease(max_messages, lease_seconds) });
      }
      if (request.method === "POST" && pathname === "/ack") {
        const { acks, releases } = await request.json<{ acks: string[]; releases: Release[] }>();
        return Response.json(await this.#settle(acks, releases));
      }
      if (request.method === "GET" && pathname === "/connect") {
        return this.#connect(request);
      }
      if (request.method === "GET" && pathname === "/dead-letters") {
        const dead = await this.#state.storage.list<DeadLetter>({ prefix: "dead:" });
        return Response.json({ dead_letters: [...dead.values()] });
      }
      if (request.method === "GET" && pathname === "/status") {
        return Response.json({ pending: await this.#count(), connected: this.#state.getWebSockets().length });
      }
    } catch (error) {
      console.error(`agent-relay: inbox request failed: ${error instanceof Error ? error.message : "unknown error"}`);
      return Response.json({ error: "inbox unavailable" }, { status: 503 });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }

  async #count(): Promise<number> {
    return (await this.#state.storage.get<number>("meta:count")) ?? 0;
  }

  async #store(message: Message): Promise<Response> {
    const storage = this.#state.storage;
    if (await storage.get<Tombstone>(`id:${message.id}`)) {
      return Response.json({ ok: true, duplicate: true });
    }
    const count = await this.#count();
    if (count >= MAX_ENTRIES) {
      return Response.json({ error: "inbox full" }, { status: 507 });
    }
    const now = Date.now();
    const seq = ((await storage.get<number>("meta:seq")) ?? 0) + 1;
    await storage.put({
      [entryKey(seq)]: { seq, message, receivedAt: now, availableAt: now, attempts: 0 } satisfies Entry,
      [`id:${message.id}`]: { seq, state: "pending", at: now } satisfies Tombstone,
      "meta:seq": seq,
      "meta:count": count + 1,
    });
    await this.#wakeAt(now + RETENTION_MS);
    await observe(this.#env, "delivered", { message, actor: "inbox" });
    await this.#push();
    return Response.json({ ok: true, duplicate: false });
  }

  async #lease(maxMessages: number, leaseSeconds: number): Promise<Leased[]> {
    const storage = this.#state.storage;
    const now = Date.now();
    const leased: Leased[] = [];
    const entries = await storage.list<Entry>({ prefix: "entry:" });
    for (const entry of entries.values()) {
      if (leased.length >= maxMessages) break;
      if (entry.availableAt > now || (entry.lease && entry.lease.until > now)) continue;
      if (entry.attempts >= MAX_ATTEMPTS) {
        await this.#deadLetter(entry, `not acknowledged after ${MAX_ATTEMPTS} deliveries`);
        continue;
      }
      if (entry.lease) await storage.delete(`lease:${entry.lease.id}`);
      const lease = { id: crypto.randomUUID(), until: now + leaseSeconds * 1000 };
      const next: Entry = { ...entry, attempts: entry.attempts + 1, lease };
      await storage.put({ [entryKey(entry.seq)]: next, [`lease:${lease.id}`]: entry.seq });
      leased.push({ lease_id: lease.id, attempts: next.attempts, message: entry.message });
    }
    if (leased.length) await this.#wakeAt(now + leaseSeconds * 1000);
    return leased;
  }

  async #settle(acks: string[], releases: Release[]): Promise<AckResult> {
    const storage = this.#state.storage;
    const result: AckResult = { acked: [], released: [], unknown: [] };
    const now = Date.now();
    const find = async (leaseId: string): Promise<Entry | undefined> => {
      const seq = await storage.get<number>(`lease:${leaseId}`);
      const entry = seq === undefined ? undefined : await storage.get<Entry>(entryKey(seq));
      // An expired lease still counts until another delivery replaces it.
      return entry?.lease?.id === leaseId ? entry : undefined;
    };

    for (const leaseId of acks) {
      const entry = await find(leaseId);
      if (!entry) {
        result.unknown.push(leaseId);
        continue;
      }
      await storage.delete([entryKey(entry.seq), `lease:${leaseId}`]);
      await storage.put({
        [`id:${entry.message.id}`]: { seq: entry.seq, state: "done", at: now } satisfies Tombstone,
        "meta:count": Math.max(0, (await this.#count()) - 1),
      });
      result.acked.push(leaseId);
      await observe(this.#env, "acked", { message: entry.message, actor: entry.message.to });
    }

    let releasedNow = false;
    for (const { lease_id: leaseId, delay_seconds: delay = 0 } of releases) {
      const entry = await find(leaseId);
      if (!entry) {
        result.unknown.push(leaseId);
        continue;
      }
      const availableAt = now + Math.min(Math.max(0, delay), MAX_RELEASE_DELAY_SECONDS) * 1000;
      const next: Entry = { ...entry, availableAt };
      delete next.lease;
      await storage.delete(`lease:${leaseId}`);
      await storage.put(entryKey(entry.seq), next);
      result.released.push(leaseId);
      releasedNow ||= availableAt <= now;
      if (availableAt > now) await this.#wakeAt(availableAt);
      await observe(this.#env, "released", { message: entry.message, actor: entry.message.to, detail: `delay ${delay}s` });
    }
    if (releasedNow) await this.#push();
    return result;
  }

  async #deadLetter(entry: Entry, reason: string): Promise<void> {
    const storage = this.#state.storage;
    const now = Date.now();
    const deletions = [entryKey(entry.seq)];
    if (entry.lease) deletions.push(`lease:${entry.lease.id}`);
    await storage.delete(deletions);
    await storage.put({
      [deadKey(entry.seq)]: { message: entry.message, reason, attempts: entry.attempts, deadAt: now } satisfies DeadLetter,
      [`id:${entry.message.id}`]: { seq: entry.seq, state: "done", at: now } satisfies Tombstone,
      "meta:count": Math.max(0, (await this.#count()) - 1),
    });
    console.error(`agent-relay: message ${entry.message.id} for ${entry.message.to} moved to inbox dead letters: ${reason}`);
    await observe(this.#env, "dead_lettered", { message: entry.message, actor: "inbox", detail: reason });
  }

  #connect(request: Request): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ error: "expected a WebSocket upgrade" }, { status: 426 });
    }
    // One live connection per inbox: a new bridge replaces the old one so that
    // a pushed lease is never handed to two sessions at once.
    for (const socket of this.#state.getWebSockets()) {
      try {
        socket.close(4000, "replaced by a newer connection");
      } catch {
        // Already closing.
      }
    }
    const requested = Number(new URL(request.url).searchParams.get("lease_seconds") ?? LEASE_SECONDS.default);
    const leaseSeconds = Number.isInteger(requested) && requested >= LEASE_SECONDS.min && requested <= LEASE_SECONDS.max
      ? requested
      : LEASE_SECONDS.default;
    const { 0: client, 1: server } = new WebSocketPair();
    this.#state.acceptWebSocket(server);
    // Kept with the socket so it survives hibernation.
    server.serializeAttachment({ leaseSeconds });
    this.#state.waitUntil(this.#push());
    return new Response(null, { status: 101, webSocket: client });
  }

  async #push(): Promise<void> {
    const sockets = this.#state.getWebSockets();
    const socket = sockets[sockets.length - 1];
    if (!socket) return;
    const attachment = socket.deserializeAttachment() as { leaseSeconds?: number } | null;
    const messages = await this.#lease(PUSH_BATCH_SIZE, attachment?.leaseSeconds ?? LEASE_SECONDS.default);
    if (!messages.length) return;
    try {
      socket.send(JSON.stringify({ type: "messages", messages }));
    } catch {
      // The leases expire and the messages are offered again.
    }
  }

  async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    let command: { type?: unknown; lease_ids?: unknown; releases?: unknown };
    try {
      command = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
    } catch {
      socket.send(JSON.stringify({ type: "error", error: "invalid JSON" }));
      return;
    }
    if (command.type === "pull") {
      await this.#push();
      return;
    }
    if (command.type === "ack" || command.type === "release") {
      const acks = command.type === "ack" ? parseLeaseIds(command.lease_ids) : [];
      const releases = command.type === "release" ? parseReleases(command.releases) : [];
      if (!acks || !releases) {
        socket.send(JSON.stringify({ type: "error", error: "invalid lease list" }));
        return;
      }
      socket.send(JSON.stringify({ type: "settled", ...(await this.#settle(acks, releases)) }));
      return;
    }
    socket.send(JSON.stringify({ type: "error", error: "unknown command" }));
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    try {
      socket.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  async #wakeAt(time: number): Promise<void> {
    const storage = this.#state.storage;
    const current = await storage.getAlarm();
    if (current === null || time < current) await storage.setAlarm(time);
  }

  async alarm(): Promise<void> {
    const storage = this.#state.storage;
    const now = Date.now();
    let next = Infinity;

    for (const entry of (await storage.list<Entry>({ prefix: "entry:" })).values()) {
      if (entry.receivedAt + RETENTION_MS <= now) {
        await this.#deadLetter(entry, "expired before it was acknowledged");
        continue;
      }
      next = Math.min(next, entry.receivedAt + RETENTION_MS);
      if (entry.lease && entry.lease.until > now) next = Math.min(next, entry.lease.until);
      if (entry.availableAt > now) next = Math.min(next, entry.availableAt);
    }
    for (const [key, dead] of await storage.list<DeadLetter>({ prefix: "dead:" })) {
      if (dead.deadAt + DEAD_LETTER_RETENTION_MS <= now) await storage.delete(key);
      else next = Math.min(next, dead.deadAt + DEAD_LETTER_RETENTION_MS);
    }
    for (const [key, tombstone] of await storage.list<Tombstone>({ prefix: "id:" })) {
      if (tombstone.state !== "done") continue;
      if (tombstone.at + RETENTION_MS <= now) await storage.delete(key);
      else next = Math.min(next, tombstone.at + RETENTION_MS);
    }

    await this.#push();
    if (Number.isFinite(next)) await storage.setAlarm(next);
  }
}

export function parseLeaseIds(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > BATCH_SIZE.max) return null;
  return value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 64) ? value : null;
}

export function parseReleases(value: unknown): Release[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > BATCH_SIZE.max) return null;
  const releases: Release[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const { lease_id: leaseId, delay_seconds: delay } = item as Record<string, unknown>;
    if (typeof leaseId !== "string" || !leaseId || leaseId.length > 64) return null;
    if (delay !== undefined && (!Number.isInteger(delay) || (delay as number) < 0 || (delay as number) > MAX_RELEASE_DELAY_SECONDS)) {
      return null;
    }
    releases.push({ lease_id: leaseId, delay_seconds: delay as number | undefined });
  }
  return releases;
}
