/**
 * Verifies Cloudflare Access application tokens (the Cf-Access-Jwt-Assertion
 * header) with WebCrypto: RS256 signature against the team's published keys,
 * issuer, audience, expiry and not-before.
 */

export interface AccessConfig {
  teamDomain: string;
  audience: string;
}

export interface AccessIdentity {
  /** The user's email, or the service token's client ID for automation. */
  actor: string;
  kind: "user" | "service_token";
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

const KEY_CACHE_MS = 10 * 60 * 1000;
const CLOCK_SKEW_S = 60;
const keyCache = new Map<string, { keys: Map<string, CryptoKey>; fetchedAt: number }>();

/** Accepts "team.cloudflareaccess.com" or "https://team.cloudflareaccess.com". */
export function accessConfig(env: { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string }): AccessConfig | null {
  const domain = env.ACCESS_TEAM_DOMAIN?.trim();
  const audience = env.ACCESS_AUD?.trim();
  if (!domain || !audience) return null;
  const host = domain.replace(/^https:\/\//, "").replace(/\/+$/, "");
  if (!/^[a-z\d.-]+$/i.test(host)) return null;
  return { teamDomain: `https://${host}`, audience };
}

function decodeSegment(segment: string): unknown {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
}

function base64UrlBytes(segment: string): Uint8Array {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function signingKeys(teamDomain: string, refresh: boolean, fetcher: typeof fetch): Promise<Map<string, CryptoKey>> {
  const cached = keyCache.get(teamDomain);
  if (cached && !refresh && Date.now() - cached.fetchedAt < KEY_CACHE_MS) return cached.keys;
  const response = await fetcher(`${teamDomain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`Access certs returned ${response.status}`);
  const { keys = [] } = await response.json<{ keys?: Jwk[] }>();
  const imported = new Map<string, CryptoKey>();
  for (const jwk of keys) {
    if (!jwk.kid || jwk.kty !== "RSA") continue;
    imported.set(jwk.kid, await crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"],
    ));
  }
  keyCache.set(teamDomain, { keys: imported, fetchedAt: Date.now() });
  return imported;
}

/** Returns the verified identity, or null for a missing or invalid token. */
export async function verifyAccessToken(
  token: string | null | undefined,
  config: AccessConfig,
  fetcher: typeof fetch = fetch,
): Promise<AccessIdentity | null> {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let header: { alg?: string; kid?: string };
  let claims: Record<string, unknown>;
  try {
    header = decodeSegment(parts[0]) as typeof header;
    claims = decodeSegment(parts[1]) as typeof claims;
  } catch {
    return null;
  }
  if (header.alg !== "RS256" || !header.kid) return null;

  let key = (await signingKeys(config.teamDomain, false, fetcher)).get(header.kid);
  // Access rotates keys; an unknown kid triggers one refresh.
  key ??= (await signingKeys(config.teamDomain, true, fetcher)).get(header.kid);
  if (!key) return null;
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", key, base64UrlBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) return null;

  const now = Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== config.teamDomain || !audiences.includes(config.audience)) return null;
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < now) return null;
  if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_S > now) return null;

  if (typeof claims.email === "string" && claims.email) return { actor: claims.email, kind: "user" };
  if (typeof claims.common_name === "string" && claims.common_name) {
    return { actor: claims.common_name, kind: "service_token" };
  }
  return null;
}

/** For tests: forget cached signing keys. */
export function clearAccessKeyCache(): void {
  keyCache.clear();
}
