import type { Bindings, Message } from "./message.ts";

export type AuditEvent =
  | "sent"
  | "proposed"
  | "approved"
  | "rejected"
  | "expired"
  | "delivered"
  | "delivery_failed"
  | "held"
  | "acked"
  | "released"
  | "dead_lettered";

interface Observation {
  message: Pick<Message, "id" | "from" | "to" | "type" | "risk" | "created_at">;
  actor: string;
  detail?: string;
}

/**
 * Appends an audit row to D1 and a data point to Analytics Engine.
 * Bodies and subjects are never recorded: only routing metadata.
 * Failures are swallowed so that observability never blocks delivery.
 */
export async function observe(env: Bindings, event: AuditEvent, { message, actor, detail }: Observation): Promise<void> {
  const at = new Date();
  const latencyMs = Math.max(0, at.getTime() - Date.parse(message.created_at)) || 0;
  try {
    env.METRICS?.writeDataPoint({
      indexes: [message.to],
      blobs: [event, message.from, message.to, message.type, message.risk],
      doubles: [latencyMs],
    });
  } catch {
    // Analytics Engine is best effort.
  }
  if (!env.AUDIT) return;
  try {
    await env.AUDIT.prepare(
      "INSERT INTO audit_events (at, event, message_id, sender, recipient, type, risk, actor, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(
      at.toISOString(), event, message.id, message.from, message.to, message.type, message.risk, actor, detail ?? null,
    ).run();
  } catch (error) {
    console.error(`agent-relay: audit write failed for ${event} ${message.id}: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}
