import { createHash, timingSafeEqual } from "node:crypto";
import { AGENTS, bindingSuffix } from "./message.ts";
import type { Agent, Bindings } from "./message.ts";

export function bearer(header?: string | null): string {
  return /^Bearer (\S+)$/i.exec(header ?? "")?.[1] ?? "";
}

export function matches(key: string, expected?: string): boolean {
  if (!key || !expected) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(key), digest(expected));
}

export function agentIdentities(env: Bindings, key: string): Agent[] {
  return AGENTS.filter((agent) => matches(key, env[`KEY_${bindingSuffix(agent)}`]));
}

export function isDeliveryKey(env: Bindings, key: string): boolean {
  return AGENTS.some((agent) => matches(key, env[`DELIVERY_KEY_${bindingSuffix(agent)}`]));
}

/** The agent for exactly one agent key that is not also an approval or delivery key. */
export function agentForKey(env: Bindings, key: string): Agent | null {
  const identities = agentIdentities(env, key);
  if (identities.length !== 1 || matches(key, env.APPROVAL_KEY) || isDeliveryKey(env, key)) return null;
  return identities[0];
}
