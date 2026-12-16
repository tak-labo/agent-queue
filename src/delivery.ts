import { bindingSuffix, deliveryMode, inboxFor } from "./message.ts";
import { observe } from "./observe.ts";
import type { Bindings, Message } from "./message.ts";

// Cloudflare Queues accepts delays of up to 12 hours.
const MAX_DELAY_SECONDS = 43_200;
// Transient failures back off exponentially: 30s, 60s, 120s, ...
const BASE_DELAY_SECONDS = 30;
// Problems that only an operator can fix wait long enough to be noticed and corrected.
const CONFIG_DELAY_SECONDS = 3_600;

export function backoffSeconds(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(BASE_DELAY_SECONDS * 2 ** exponent, MAX_DELAY_SECONDS);
}

type Entry = MessageBatch<Message>["messages"][number];

async function holdForOperator(env: Bindings, entry: Entry, queue: string, reason: string): Promise<void> {
  console.error(`agent-relay: message ${entry.body.id} in queue ${queue} cannot be delivered: ${reason}`);
  entry.retry({ delaySeconds: CONFIG_DELAY_SECONDS });
  if (typeof entry.body.id === "string" && typeof entry.body.created_at === "string") {
    await observe(env, "held", { message: entry.body, actor: "relay", detail: reason });
  }
}

async function retryLater(env: Bindings, entry: Entry, reason: string): Promise<void> {
  entry.retry({ delaySeconds: backoffSeconds(entry.attempts) });
  await observe(env, "delivery_failed", { message: entry.body, actor: "relay", detail: reason });
}

function endpointFor(env: Bindings, recipient: Message["to"]): URL | string {
  const suffix = bindingSuffix(recipient);
  const endpoint = env[`WEBHOOK_${suffix}`];
  if (!endpoint) return `WEBHOOK_${suffix} is not set`;
  if (!env[`DELIVERY_KEY_${suffix}`]) return `DELIVERY_KEY_${suffix} is not set`;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return `WEBHOOK_${suffix} is not a valid URL`;
  }
  if (url.protocol !== "https:") return `WEBHOOK_${suffix} must use HTTPS`;
  if (url.username || url.password) return `WEBHOOK_${suffix} must not contain credentials`;
  return url;
}

export async function deliver(batch: MessageBatch<Message>, env: Bindings): Promise<void> {
  for (const entry of batch.messages) {
    const message = entry.body;
    if (message.to !== "agent-a" && message.to !== "agent-b") {
      await holdForOperator(env, entry, batch.queue, "unknown recipient");
      continue;
    }
    if (batch.queue !== message.to) {
      await holdForOperator(env, entry, batch.queue, `addressed to ${message.to}`);
      continue;
    }
    if ((message.requires_approval || message.risk === "high") && !message.approved_at) {
      await holdForOperator(env, entry, batch.queue, "approval is required but missing");
      continue;
    }
    const mode = deliveryMode(env, message.to);
    if (!mode) {
      await holdForOperator(env, entry, batch.queue, `DELIVERY_MODE_${bindingSuffix(message.to)} must be "webhook" or "inbox"`);
      continue;
    }
    if (mode === "inbox") {
      try {
        const response = await inboxFor(env, message.to).fetch("https://inbox.internal/messages", {
          method: "PUT",
          body: JSON.stringify(message),
        });
        if (response.ok) {
          entry.ack();
          continue;
        }
        await retryLater(env, entry, `inbox returned ${response.status}`);
      } catch {
        await retryLater(env, entry, "inbox unavailable");
      }
      continue;
    }
    const url = endpointFor(env, message.to);
    if (typeof url === "string") {
      await holdForOperator(env, entry, batch.queue, url);
      continue;
    }

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env[`DELIVERY_KEY_${bindingSuffix(message.to)}`]}`,
          "Content-Type": "application/json",
          "Idempotency-Key": message.id,
        },
        body: JSON.stringify(message),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.body) void response.body.cancel().catch(() => {});
      if (response.ok) {
        entry.ack();
        await observe(env, "delivered", { message, actor: "webhook" });
        continue;
      }
      await retryLater(env, entry, `webhook returned ${response.status}`);
    } catch {
      // Network errors and timeouts are retried like failed responses.
      await retryLater(env, entry, "webhook unreachable");
    }
  }
}
