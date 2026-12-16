import type { Agent, Bindings, Message } from "./message.ts";

/**
 * Bodies that would push a message past the queue limit are stored in R2 and
 * the message carries a body_ref instead. A bucket lifecycle rule deletes them
 * after 7 days; rejected or expired proposals delete theirs immediately.
 */

export const MAX_BODY_BYTES = 5 * 1024 * 1024;
export const DEFAULT_READ_BYTES = 100_000;
export const MAX_READ_BYTES = 1_000_000;

export interface BodyRef {
  size: number;
  sha256: string;
  /** Path on this Worker that returns the body to the sender, recipient or operators. */
  url: string;
}

export const bodyKey = (id: string) => `bodies/${id}`;
export const bodyUrl = (id: string) => `/messages/${id}/body`;

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function bodyBytes(body: string): number {
  return new TextEncoder().encode(body).byteLength;
}

/** Moves the body to R2 and returns the message that references it. */
export async function offloadBody(env: Bindings, message: Message): Promise<Message> {
  if (!env.BODIES) throw new Error("BODIES is not bound");
  const bytes = new TextEncoder().encode(message.body);
  const ref: BodyRef = { size: bytes.byteLength, sha256: await sha256Hex(bytes), url: bodyUrl(message.id) };
  await env.BODIES.put(bodyKey(message.id), bytes, {
    httpMetadata: { contentType: "text/plain; charset=utf-8" },
    customMetadata: { from: message.from, to: message.to, sha256: ref.sha256 },
    sha256: ref.sha256,
  });
  return { ...message, body: "", body_ref: ref };
}

export async function deleteBody(env: Bindings, message: Pick<Message, "id" | "body_ref">): Promise<void> {
  if (message.body_ref) await env.BODIES?.delete(bodyKey(message.id));
}

/** Who may read a stored body: its sender, its recipient, or the recipient's delivery key. */
export async function bodyParticipants(
  env: Bindings, id: string,
): Promise<{ from: string; to: string; size: number; sha256: string | null } | null> {
  const head = await env.BODIES?.head(bodyKey(id));
  if (!head?.customMetadata?.from || !head.customMetadata.to) return null;
  return {
    from: head.customMetadata.from,
    to: head.customMetadata.to,
    size: head.size,
    sha256: head.customMetadata.sha256 ?? null,
  };
}

export async function bodyResponse(env: Bindings, id: string): Promise<Response> {
  const object = await env.BODIES?.get(bodyKey(id));
  if (!object) return Response.json({ error: "body not found; bodies are kept for 7 days" }, { status: 404 });
  const headers = new Headers({
    "Content-Type": object.httpMetadata?.contentType ?? "text/plain; charset=utf-8",
    "Content-Length": String(object.size),
    "Cache-Control": "no-store",
    "ETag": object.httpEtag,
  });
  if (object.customMetadata?.sha256) headers.set("X-Content-SHA256", object.customMetadata.sha256);
  return new Response(object.body, { headers });
}

/** Trims bytes so the slice starts and ends on UTF-8 character boundaries. */
export function utf8Slice(bytes: Uint8Array, wantEnd: number): { start: number; end: number } {
  let start = 0;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  let end = Math.min(wantEnd, bytes.length);
  if (end < bytes.length) {
    while (end > start && (bytes[end] & 0xc0) === 0x80) end -= 1;
  }
  return { start, end };
}

export interface BodyChunk {
  id: string;
  text: string;
  offset: number;
  next_offset: number | null;
  size: number;
  sha256: string | null;
}

/** Reads part of a stored body for tools that should not return megabytes at once. */
export async function readBodyChunk(
  env: Bindings, agent: Agent, id: string, offset: number, maxBytes: number,
): Promise<BodyChunk | null> {
  const participants = await bodyParticipants(env, id);
  if (!participants || (participants.from !== agent && participants.to !== agent)) return null;
  if (offset >= participants.size) {
    return { id, text: "", offset, next_offset: null, size: participants.size, sha256: participants.sha256 };
  }
  // Read 3 extra bytes so a character cut at the end can be dropped cleanly.
  const object = await env.BODIES?.get(bodyKey(id), { range: { offset, length: maxBytes + 3 } });
  if (!object) return null;
  const bytes = new Uint8Array(await object.arrayBuffer());
  const { start, end } = utf8Slice(bytes, maxBytes);
  const consumed = offset + end;
  return {
    id,
    text: new TextDecoder().decode(bytes.subarray(start, end)),
    offset: offset + start,
    next_offset: consumed < object.size ? consumed : null,
    size: object.size,
    sha256: object.customMetadata?.sha256 ?? null,
  };
}
