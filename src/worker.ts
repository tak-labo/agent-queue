import { insufficientScope, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import type { OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { authorize } from "./authorize.ts";
import type { AuthorizeBindings } from "./authorize.ts";
import relay, { app } from "./index.ts";
import { mcpHandler, SCOPES } from "./mcp.ts";
import type { Bindings, Message } from "./message.ts";

export { Approval, Inbox } from "./index.ts";
export { ApprovalWorkflow } from "./approval-workflow.ts";

const MCP_ROUTE = "/mcp";
const OAUTH_PATHS = [MCP_ROUTE, "/authorize", "/oauth/", "/.well-known/oauth"];
const providers = new Map<string, OAuthProvider<Bindings>>();

/** One provider per resource URL; MCP_RESOURCE is fixed for a deployment. */
function providerFor(resource: string): OAuthProvider<Bindings> {
  let provider = providers.get(resource);
  if (!provider) {
    provider = new OAuthProvider<Bindings>({
      apiRoute: MCP_ROUTE,
      apiHandler: {
        fetch(request, env, ctx) {
          // OAuthProvider sets ctx.auth for its apiHandler from the verified token.
          const { auth } = ctx as OAuthResourceContext<{ agent: string }>;
          // The handler owns scope enforcement; "inbox" is the minimum for any tool.
          if (!auth.scope.includes(SCOPES.inbox)) return insufficientScope(auth, [SCOPES.inbox]);
          return mcpHandler(request, env, ctx);
        },
      },
      defaultHandler: {
        fetch(request, env, ctx) {
          if (new URL(request.url).pathname === "/authorize") return authorize(request, env as AuthorizeBindings);
          return app.fetch(request, env, ctx);
        },
      },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [SCOPES.inbox, SCOPES.send, "offline_access"],
      requiredScopes: [SCOPES.inbox],
      resourceMetadata: { resource, authorization_servers: [new URL(resource).origin] },
    });
    providers.set(resource, provider);
  }
  return provider;
}

function isOAuthPath(pathname: string): boolean {
  return OAUTH_PATHS.some((path) => pathname === path || pathname.startsWith(path));
}

export default {
  fetch(request, env, ctx) {
    if (!env.MCP_RESOURCE || !env.OAUTH_KV) {
      // Without OAuth configuration the REST API keeps working and MCP stays off.
      if (isOAuthPath(new URL(request.url).pathname)) {
        console.error("agent-relay: set MCP_RESOURCE and bind OAUTH_KV to enable the MCP server");
        return Response.json({ error: "MCP is not configured" }, { status: 503 });
      }
      return app.fetch(request, env, ctx);
    }
    return providerFor(env.MCP_RESOURCE).fetch(request, env, ctx);
  },
  queue: relay.queue,
} satisfies ExportedHandler<Bindings, Message>;
