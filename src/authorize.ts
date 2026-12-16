import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import type { ConsentDescription, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { agentForKey } from "./auth.ts";
import type { Bindings } from "./message.ts";

export type AuthorizeBindings = Bindings & { OAUTH_PROVIDER: OAuthHelpers };

const SCOPE_LABELS: Record<string, string> = {
  inbox: "Read and acknowledge messages in the agent's inbox",
  send: "Send messages as the agent (risky messages still need human approval)",
  offline_access: "Stay connected without signing in again",
};

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  .warning { background: #fff8c5; border: 1px solid #d4a72c; padding: .75rem; border-radius: 6px; }
  label { display: block; margin: .5rem 0; }
  input[type=password] { width: 100%; padding: .5rem; font: inherit; box-sizing: border-box; }
  button { font: inherit; padding: .5rem 1rem; margin-right: .5rem; }
</style>
${body}
</html>`, { status, headers });
}

function consentPage(details: ConsentDescription, handle: string, headers: Headers): Response {
  const name = escape(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  const scopes = details.scope
    .map((scope) => `<label><input type="checkbox" name="scope" value="${escape(scope)}" checked> ${escape(SCOPE_LABELS[scope] ?? scope)}</label>`)
    .join("");
  return page(`Connect ${details.clientName} to agent-relay`, `
<h1>Connect ${name} to agent-relay?</h1>
<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? '<p class="warning"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>' : ""}
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <fieldset><legend>Allow it to</legend>${scopes}</fieldset>
  <label>Agent key (the <code>KEY_&lt;AGENT&gt;</code> secret of the agent this app will act as)
    <input type="password" name="agent_key" autocomplete="off" required></label>
  <p><button name="decision" value="approve">Allow</button><button name="decision" value="deny" formnovalidate>Deny</button></p>
</form>`, 200, headers);
}

export async function authorize(request: Request, env: AuthorizeBindings): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return consentPage(details, consent.handle, consent.headers);
    }
    if (request.method !== "POST") return page("Not allowed", "<p>Method not allowed.</p>", 405);

    const form = await request.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (env.AUTH_LIMITER && !(await env.AUTH_LIMITER.limit({ key: `authorize:${ip}` })).success) {
      return page("Too many attempts", "<p>Too many attempts. Wait a minute, then go back and try again.</p>", 429);
    }
    // Check the key before consuming the one-use handle, so a typo can be corrected with Back.
    const agent = agentForKey(env, String(form.get("agent_key") ?? ""));
    if (!agent) {
      return page("Key not accepted", "<p>That agent key was not accepted. Go back and try again.</p>", 401);
    }

    const scope = form.getAll("scope").map(String);
    if (!scope.includes("inbox")) {
      return page("Scope required", "<p>The inbox permission is required. Go back and keep it selected.</p>", 400);
    }
    const approved = await oauth.approveConsent(request, handle, { scope });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: agent,
      metadata: { agent },
      scope: approved.request.scope,
      props: { agent },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
      return page("Cannot authorize", `<p>${escape(message ?? "This request cannot be authorized.")}</p>`, 400);
    }
    throw error;
  }
}
