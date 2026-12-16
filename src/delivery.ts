import { bindingSuffix } from "./message.ts";
import type { Bindings, Message } from "./message.ts";

export async function deliver(batch: MessageBatch<Message>, env: Bindings): Promise<void> {
  for (const entry of batch.messages) {
    const message = entry.body;
    try {
      if (
        (message.to !== "agent-a" && message.to !== "agent-b") ||
        batch.queue !== message.to ||
        ((message.requires_approval || message.risk === "high") && !message.approved_at)
      ) {
        entry.retry();
        continue;
      }

      const suffix = bindingSuffix(message.to);
      const endpoint = env[`WEBHOOK_${suffix}`];
      const key = env[`DELIVERY_KEY_${suffix}`];
      const url = endpoint && new URL(endpoint);
      if (!url || url.protocol !== "https:" || url.username || url.password || !key) {
        entry.retry();
        continue;
      }

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": message.id,
        },
        body: JSON.stringify(message),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.body) void response.body.cancel().catch(() => {});
      if (response.ok) entry.ack();
      else entry.retry();
    } catch {
      entry.retry();
    }
  }
}
