/**
 * Cloudflare Workers entry: a stateless remote MCP server at /mcp, behind OAuth 2.1.
 *
 *   /mcp                              MCP Streamable HTTP (2026-07-28, with the stateless 2025-era fallback)
 *   /healthz                          public health check: version, and with ?deep=1 whether data.gov.in is reachable
 *   /authorize, /callback, /apikey    consent, Google sign-in, the user's data.gov.in key (google-auth.ts)
 *   /oauth/token, /oauth/register, /.well-known/*   served by @cloudflare/workers-oauth-provider
 *
 * No Durable Objects: the protocol is stateless, so any isolate can answer any request.
 * No shared data.gov.in key: each user's own key travels in their encrypted grant, and is saved
 * against their Google account so a new sign-in doesn't ask for it again (saved-keys.ts).
 */
import {
  GrantType,
  OAuthProvider,
  type OAuthHelpers,
  type TokenExchangeCallbackOptions,
  type TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import { type AuthEnv, type AuthProps, handleAuthUi, isAllowed } from "./google-auth.js";
import { type HealthEnv, handleHealth } from "./health.js";
import { loadSavedKey, saveKey, savedKeysEnabled } from "./saved-keys.js";
import { type McpEnv, runColo, serveMcp } from "./worker-mcp.js";

export interface Env extends McpEnv, AuthEnv, HealthEnv {
  /** Canonical origin, e.g. https://data-gov-in-mcp.example.workers.dev. Defaults to the request's origin. */
  PUBLIC_URL?: string;
  /** Storage for the OAuth provider: clients, grants, token hashes, encrypted props. */
  OAUTH_KV: KVNamespace;
}

export interface AppOptions {
  /** Reaches Google and data.gov.in. Tests pass a stand-in; production uses the global fetch. */
  fetch?: typeof fetch;
}

const NO_KEY = JSON.stringify({ error: "This connection has no data.gov.in key. Reconnect the server in your MCP client to add one." });
const NOT_ALLOWED = JSON.stringify({ error: "Your account is no longer allowed on this server. Ask its administrator." });
const json403 = (body: string) => new Response(body, { status: 403, headers: { "Content-Type": "application/json" } });

const DAY = 24 * 3600;
/**
 * How long a connection lasts without being used. Claude refreshes its token whenever it uses the
 * server (access tokens last an hour), and every refresh restarts this clock, so only a connection left
 * unused for a whole year lapses. Even then, signing in again takes one Google click: the key is saved.
 */
const CONNECTION_IDLE_TTL = 365 * DAY;
/**
 * How long a dynamically registered client (an app that registered itself, as some Claude apps do)
 * stays registered. The provider renews a registration when it is used past half this lifetime, so
 * twice the connection's idle limit keeps the registration alive for at least as long as its
 * connections. With the library's default (90 days) an idle user's app would vanish first, and its
 * refresh would fail although the connection was still valid.
 */
const CLIENT_REGISTRATION_TTL = 2 * CONNECTION_IDLE_TTL;

/**
 * Runs on every token refresh. Keeps the grant's key in step with the key saved for the user:
 *  - a connection made before keys were saved (3.1.x) saves its key, so the next sign-in skips the key page;
 *  - after the user replaces their key from another sign-in, this connection switches to the new key.
 * Best effort and never throws: a failure here must not fail the refresh, or the client would drop
 * the connection and ask the user to sign in again.
 */
async function syncSavedKey(o: TokenExchangeCallbackOptions<Env>): Promise<TokenExchangeCallbackResult | void> {
  if (o.grantType !== GrantType.REFRESH_TOKEN || !savedKeysEnabled(o.env)) return;
  try {
    const props = o.props as AuthProps;
    const saved = await loadSavedKey(o.env, o.userId);
    if (!saved) {
      if (props?.dataGovKey && (await saveKey(o.env, o.userId, props.email, props.dataGovKey))) {
        console.log(JSON.stringify({ event: "saved_key_migrated", email: props.email }));
      }
      return;
    }
    if (saved !== props?.dataGovKey) return { newProps: { ...props, dataGovKey: saved } satisfies AuthProps };
  } catch (e) {
    console.warn(JSON.stringify({ event: "saved_key_sync_failed", message: String(e).slice(0, 200) }));
  }
}

export function createApp(options: AppOptions = {}): ExportedHandler<Env> {
  const fetchImpl = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

  /** The protected /mcp handler. The OAuth provider has already checked the token and its audience. */
  const mcpApi = {
    fetch(request: Request, env: Env, ctx: ExecutionContext & { props: AuthProps }): Promise<Response> | Response {
      const props = ctx.props;
      if (!props?.dataGovKey) return json403(NO_KEY);
      // The allowlist is checked on every request, not only at sign-in, so removing a domain or an
      // address from it cuts those users off at once instead of when their tokens lapse.
      if (!isAllowed(env, { email: props.email, hd: props.hd })) return json403(NOT_ALLOWED);
      return serveMcp(request, env, ctx, { user: props.email, apiKey: props.dataGovKey, upstreamFetch: options.fetch });
    },
  };

  const authUi = {
    fetch(request: Request, env: Env & { OAUTH_PROVIDER: OAuthHelpers }): Promise<Response> {
      return handleAuthUi(request, env, env.OAUTH_PROVIDER, fetchImpl);
    },
  };

  // The provider's options are fixed at construction and the canonical URL comes from env, so build it
  // on the first request (per origin, in case the Worker answers on both workers.dev and a custom domain).
  const providers = new Map<string, OAuthProvider<Env>>();
  const provider = (origin: string) => {
    let p = providers.get(origin);
    if (!p) {
      p = new OAuthProvider<Env>({
        apiRoute: "/mcp",
        apiHandler: mcpApi as never,
        defaultHandler: authUi as never,
        authorizeEndpoint: "/authorize",
        tokenEndpoint: "/oauth/token",
        // DCR is deprecated in 2026-07-28 but kept for clients that don't do CIMD yet.
        clientRegistrationEndpoint: "/oauth/register",
        clientIdMetadataDocumentEnabled: true,
        scopesSupported: ["mcp:read"],
        requiredScopes: ["mcp:read"],
        resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "data.gov.in" },
        accessTokenTTL: 3600,
        // A connection lasts a year from its last use (it was 30 days before 3.2.0), and every refresh
        // moves that on. Long-lived grants stay safe to revoke: the allowlist and BLOCKED_EMAILS are
        // checked on every request, and a user can remove their key, which closes their connections.
        // Grants issued by 3.1.x carry a 30-day expiry; their next refresh moves it to a year.
        refreshTokenTTL: CONNECTION_IDLE_TTL,
        refreshTokenIdleTTL: CONNECTION_IDLE_TTL,
        clientRegistrationTTL: CLIENT_REGISTRATION_TTL,
        tokenExchangeCallback: syncSavedKey,
        onError: ({ code, description, status }) => {
          console.warn(JSON.stringify({ event: "oauth_error", code, status, description: description?.slice(0, 200) }));
        },
      });
      providers.set(origin, p);
    }
    return p;
  };

  return {
    fetch(request, env, ctx) {
      if (new URL(request.url).pathname === "/healthz") return handleHealth(request, env, fetchImpl, runColo);
      const origin = env.PUBLIC_URL ? new URL(env.PUBLIC_URL).origin : new URL(request.url).origin;
      return provider(origin).fetch(request, env, ctx);
    },
  };
}

export default createApp();
