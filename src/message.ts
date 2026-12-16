export const AGENTS = ["agent-a", "agent-b"] as const;
export type Agent = typeof AGENTS[number];
/** Senders that are not agents: external services relayed through a webhook. */
export const SERVICES = ["github"] as const;
export type Sender = Agent | typeof SERVICES[number];

const TYPES = ["task", "result", "question", "notice"] as const;
const RISKS = ["low", "medium", "high"] as const;

export interface Message {
  id: string;
  from: Sender;
  to: Agent;
  type: typeof TYPES[number];
  subject: string;
  body: string;
  ref: string | null;
  risk: typeof RISKS[number];
  requires_approval: boolean;
  created_at: string;
  approved_at?: string;
  /** Set when the body was moved to R2; body is then empty. */
  body_ref?: { size: number; sha256: string; url: string };
}

export interface Bindings {
  KEY_AGENT_A?: string;
  KEY_AGENT_B?: string;
  APPROVAL_KEY?: string;
  WEBHOOK_AGENT_A?: string;
  WEBHOOK_AGENT_B?: string;
  DELIVERY_KEY_AGENT_A?: string;
  DELIVERY_KEY_AGENT_B?: string;
  DELIVERY_MODE_AGENT_A?: string;
  DELIVERY_MODE_AGENT_B?: string;
  GITHUB_WEBHOOK_SECRET_AGENT_A?: string;
  GITHUB_WEBHOOK_SECRET_AGENT_B?: string;
  Q_AGENT_A: Queue<Message>;
  Q_AGENT_B: Queue<Message>;
  APPROVALS: DurableObjectNamespace;
  INBOXES: DurableObjectNamespace;
  AUDIT?: D1Database;
  METRICS?: AnalyticsEngineDataset;
  OAUTH_KV?: KVNamespace;
  PROPOSALS_KV?: KVNamespace;
  BODIES?: R2Bucket;
  APPROVAL_WORKFLOW?: Workflow<Message>;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  MCP_RESOURCE?: string;
  AUTH_LIMITER?: RateLimit;
}

export type DeliveryMode = "webhook" | "inbox";

/** Webhook delivery stays the default so existing deployments keep working. */
export function deliveryMode(env: Bindings, agent: Agent): DeliveryMode | null {
  const mode = env[`DELIVERY_MODE_${bindingSuffix(agent)}`] ?? "webhook";
  return mode === "webhook" || mode === "inbox" ? mode : null;
}

export function inboxFor(env: Bindings, agent: Agent): DurableObjectStub {
  return env.INBOXES.get(env.INBOXES.idFromName(agent));
}

export function bindingSuffix(agent: Agent): "AGENT_A" | "AGENT_B" {
  return agent === "agent-a" ? "AGENT_A" : "AGENT_B";
}

function oneOf<T extends string>(options: readonly T[], value: unknown): value is T {
  return typeof value === "string" && options.some((option) => option === value);
}

export function parseMessage(input: unknown, from: Agent): Message | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const { to, type, subject, body, ref, risk = "low", requires_approval } = input as Record<string, unknown>;
  if (
    !oneOf(AGENTS, to) || !oneOf(TYPES, type) || !oneOf(RISKS, risk) ||
    typeof subject !== "string" || !subject.trim() || subject.length > 200 ||
    (body !== undefined && typeof body !== "string") ||
    (ref != null && typeof ref !== "string") ||
    (requires_approval !== undefined && typeof requires_approval !== "boolean")
  ) return null;

  return {
    id: crypto.randomUUID(),
    from,
    to,
    type,
    subject,
    body: body ?? "",
    ref: ref ?? null,
    risk,
    requires_approval: requires_approval === true || risk === "high",
    created_at: new Date().toISOString(),
  };
}

// Leave space for the approval timestamp and Cloudflare's internal metadata.
const MAX_MESSAGE_BYTES = 127_000;

export function fitsInQueue(message: Message): boolean {
  return new TextEncoder().encode(JSON.stringify(message)).byteLength <= MAX_MESSAGE_BYTES;
}

export async function enqueue(env: Bindings, message: Message): Promise<void> {
  await env[`Q_${bindingSuffix(message.to)}`].send(message, { contentType: "json" });
}
