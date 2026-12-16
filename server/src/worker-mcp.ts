/**
 * The MCP endpoint for Workers, without auth: callers put it behind the OAuth provider
 * (worker.ts) or, in tests only, call it directly (test/worker-test.ts).
 *
 * Each user brings their own data.gov.in key (entered at sign-in, kept encrypted in the OAuth
 * grant). Results are public data, so every user shares one cache: a miss is fetched with the
 * caller's own key, a hit costs nobody's quota.
 */
import { createMcpHandler, preloadSchemas } from "@modelcontextprotocol/server";
import type { CacheStore, CachedValue } from "./cache.js";
import { MemoryCache, TieredCache } from "./cache.js";
import { createCatalogFetch } from "./catalog.js";
import { type CallLog, DataGovIn, DEFAULT_MAX_RESULT_TOKENS, DEFAULT_TTL, charsForTokens } from "./datagov.js";
import { buildServer } from "./server.js";
import { loadSkills } from "./skills.js";
import { SKILLS_HEADER, pluginNotice, pluginVersion } from "./plugin-notice.js";
import { type UpstreamStats, createUpstream } from "./upstream.js";

// Only the resolved value is kept across requests: a pending fetch shouldn't be shared between them.
let knownRunColo: string | undefined;

/** The Cloudflare location this isolate runs in, from Cloudflare's trace page. Undefined if it can't tell. */
export async function runColo(fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  if (knownRunColo) return knownRunColo;
  try {
    const res = await fetchImpl("https://www.cloudflare.com/cdn-cgi/trace", { signal: AbortSignal.timeout(3_000) });
    knownRunColo = /^colo=([A-Z]{3})$/m.exec(await res.text())?.[1];
  } catch {
    // Unknown this time; the next failure tries again.
  }
  return knownRunColo;
}

export interface McpEnv {
  /** Extra browser origins allowed to call /mcp, comma-separated. Requests without Origin are always allowed. */
  ALLOWED_ORIGINS?: string;
  CACHE_TTL_META_S?: string;
  CACHE_TTL_DATA_S?: string;
  /** Ceiling on one tool result, in tokens (default 20000). */
  MAX_RESULT_TOKENS?: string;
  /** Workers Rate Limiting binding, per user. Optional. */
  RATE_LIMITER?: RateLimit;
}

export interface McpCaller {
  /** Stable id for the rate limit and logs, e.g. the user's email. */
  user: string;
  /** The caller's data.gov.in key. */
  apiKey: string;
  /** Tests only: a stand-in for api.data.gov.in. */
  upstreamFetch?: typeof fetch;
}

// Build the SDK's wire schemas during isolate warm-up, not inside the first request's CPU budget.
preloadSchemas();

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_ORIGINS = ["https://claude.ai", "https://claude.com"];
const REFUSED_KEY =
  "data.gov.in refused your API key (HTTP 403). Reconnect this server in your MCP client to sign in again and enter a current key.";

// Per-isolate state, shared by every user and request.
const tiered = new TieredCache(new MemoryCache(500, 16 * 1024 * 1024));
const textFields = new Map<string, Set<string>>();

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** The Cache API as an L2 store. Keys hold no secrets; values are the trimmed tool results. */
class EdgeCache implements CacheStore {
  constructor(
    private readonly cache: Cache,
    private readonly origin: string,
  ) {}
  private keyUrl(key: string) {
    return `${this.origin}/__cache/${encodeURIComponent(key)}`;
  }
  async get(key: string): Promise<CachedValue | undefined> {
    const res = await this.cache.match(this.keyUrl(key));
    return res ? ((await res.json()) as CachedValue) : undefined;
  }
  async put(key: string, value: CachedValue, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    const res = new Response(JSON.stringify(value), {
      headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${ttlSeconds}` },
    });
    await this.cache.put(this.keyUrl(key), res);
  }
}

let edgeCache: Promise<Cache> | undefined;

function originAllowed(request: Request, env: McpEnv): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true; // server-side and desktop MCP clients send none
  const allowed = new Set([...DEFAULT_ORIGINS, ...(env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean)]);
  return allowed.has(origin) || origin === new URL(request.url).origin;
}

const jsonError = (status: number, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: message }), { status, headers: { "Content-Type": "application/json", ...headers } });

/** Serve one /mcp request for an authenticated caller. */
export async function serveMcp(request: Request, env: McpEnv, ctx: ExecutionContext, caller: McpCaller): Promise<Response> {
  if (!originAllowed(request, env)) return jsonError(403, "Origin not allowed");

  // Count tool calls, the only requests that can reach data.gov.in. 2026-07-28 requests name their
  // method in the Mcp-Method header; 2025-era requests don't, so all of theirs count.
  const method = request.headers.get("Mcp-Method");
  if (env.RATE_LIMITER && request.method === "POST" && (method === null || method === "tools/call")) {
    const { success } = await env.RATE_LIMITER.limit({ key: caller.user.toLowerCase() });
    if (!success) return jsonError(429, "Too many requests. Wait a minute, then try again.", { "Retry-After": "60" });
  }

  edgeCache ??= caches.open("data-gov-in");
  const edge = new EdgeCache(await edgeCache, new URL(request.url).origin);
  const ttl = {
    meta: positiveInt(env.CACHE_TTL_META_S, DEFAULT_TTL.meta),
    data: positiveInt(env.CACHE_TTL_DATA_S, DEFAULT_TTL.data),
  };
  // Structured lines for Workers Logs: one per tool call, one per upstream request that needed a retry
  // or failed. Never the key or the upstream URL. colo is the Cloudflare location that took the request.
  const colo = (request as Request & { cf?: { colo?: string } }).cf?.colo;
  const plugin = pluginVersion(request.headers);
  const log = (entry: CallLog) => console.log(JSON.stringify({ event: "tool_call", user: caller.user, colo, plugin, ...entry }));
  // run_colo is where this Worker runs and its outbound requests leave Cloudflare, which placement
  // can move away from colo. Looked up once per isolate, only when there is a failure to log.
  const onStats = (s: UpstreamStats) => {
    if (s.status === 200 && !s.failed) return;
    ctx.waitUntil(
      runColo().then((run_colo) => console.log(JSON.stringify({ event: "upstream", user: caller.user, colo, run_colo, ...s }))),
    );
  };
  const upstream = createUpstream({ apiKey: caller.apiKey, fetch: caller.upstreamFetch, refusedKeyMessage: REFUSED_KEY }, onStats);
  const maxResultChars = charsForTokens(positiveInt(env.MAX_RESULT_TOKENS, DEFAULT_MAX_RESULT_TOKENS) || DEFAULT_MAX_RESULT_TOKENS);
  const catalog = createCatalogFetch(caller.upstreamFetch);
  const data = new DataGovIn(upstream, { cache: tiered, ttl, log, textFields, maxResultChars, catalog });
  // The Claude Code plugin ships the skill itself and sends this header, so the skill isn't listed
  // twice. Other clients (a claude.ai connector) get the skill from the server.
  const skills = request.headers.get(SKILLS_HEADER)?.toLowerCase() === "off" ? undefined : await loadSkills();
  const context = { edge, waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p), notice: pluginNotice(request.headers) };
  const handler = createMcpHandler(() => buildServer(data, { skills, context }), {
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: (e) => console.error(JSON.stringify({ event: "mcp_error", message: e.message.slice(0, 300) })),
  });
  return handler.fetch(request);
}
