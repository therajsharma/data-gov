/**
 * The data.gov.in HTTP client. The only outbound host is api.data.gov.in.
 *
 * The API key is a query parameter, so the request URL is a secret: it is never logged, never
 * put in an error message, and never used as a cache key. On Cloudflare, keep Workers traces
 * off for this Worker, because trace spans for outbound fetches record the full URL.
 */
import { VERSION } from "./version.js";

const ORIGIN = "https://api.data.gov.in";
// data.gov.in stalls requests whose User-Agent is a generic HTTP library's (python-httpx and the like).
const USER_AGENT = `data-gov-in-mcp/${VERSION}`;

export type ApiResponse = Record<string, unknown> & { records?: unknown[] };

export type UpstreamErrorKind = "timeout" | "network" | "http" | "api" | "parse" | "config";

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly kind: UpstreamErrorKind,
    readonly opts: { status?: number; reason?: string; retryable?: boolean; attempts?: number } = {},
  ) {
    super(message);
    this.name = "UpstreamError";
  }
  get reason(): string | undefined {
    return this.opts.reason;
  }
}

export interface UpstreamOptions {
  apiKey: string;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Per attempt. */
  timeoutMs?: number;
  /** Across all attempts, so a retry never pushes a call past what a client will wait. */
  deadlineMs?: number;
  /** Extra attempts after a timeout, a network error, HTTP 502-504, or one of Cloudflare's 52x/530 errors. */
  retries?: number;
  /** What to tell the model when data.gov.in refuses the key (HTTP 403). */
  refusedKeyMessage?: string;
}

const REFUSED_KEY = "data.gov.in refused the API key (HTTP 403). Check the key this server was given.";

export type Upstream = (resourceId: string, params: Record<string, string>) => Promise<ApiResponse>;

export interface UpstreamStats {
  attempts: number;
  ms: number;
  status?: number;
  /** Status of each failed attempt before the last, oldest first. */
  failed?: number[];
}

// Cloudflare's own errors when a Worker's outbound request can't get through: 520-527 and 530 (for
// example 521 "connection refused" and 523 "origin unreachable"). api.data.gov.in isn't behind
// Cloudflare, so these come from the path between the Worker and NIC, not from data.gov.in. They
// were 18% of calls in real use and usually cleared within seconds, so they are retried here.
const isCloudflareEdge = (s: number) => (s >= 520 && s <= 527) || s === 530;
const RETRYABLE_HTTP = (s: number) => s === 502 || s === 503 || s === 504 || isCloudflareEdge(s);

// data.gov.in passes Elasticsearch errors through as a JSON string in `message`.
// Keep only the first reason, so the model gets one readable line, not the whole dump.
export function errorReason(message: unknown): string {
  const raw = String(message ?? "unknown");
  try {
    const e = (JSON.parse(raw) as { error?: { root_cause?: { reason?: unknown }[]; reason?: unknown } }).error;
    const reason = e?.root_cause?.[0]?.reason ?? e?.reason;
    if (typeof reason === "string" && reason) return reason.slice(0, 300);
  } catch {
    // Not JSON: a plain message such as "Meta not found".
  }
  return raw.slice(0, 300);
}

export function createUpstream(options: UpstreamOptions, onStats?: (s: UpstreamStats) => void): Upstream {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const deadlineMs = options.deadlineMs ?? 28_000;
  const retries = options.retries ?? 2;

  return async (resourceId, params) => {
    const key = options.apiKey.trim();
    if (!key) throw new UpstreamError("DATA_GOV_API_KEY is not set", "config");
    const all: [string, string][] = Object.entries({ "api-key": key, format: "json", ...params });
    // Sort keys stay last and in order: their order is the sort priority.
    const sorts = all.filter(([k]) => k.startsWith("sort["));
    const query = all.filter(([k]) => !k.startsWith("sort["));

    const started = Date.now();
    const failed: number[] = [];
    let attempt = 0;
    for (;;) {
      attempt++;
      // In real use a 521/523 stuck to one exact URL for minutes while the same request with its
      // parameters in another order, or one more record, went through. So each retry rotates the
      // parameter order: the same request, but a different URL.
      const shift = (attempt - 1) % query.length;
      const url = new URL(`/resource/${resourceId}`, ORIGIN);
      url.search = new URLSearchParams([...query.slice(shift), ...query.slice(0, shift), ...sorts]).toString();
      const left = deadlineMs - (Date.now() - started);
      try {
        const data = await once(doFetch, url, Math.min(timeoutMs, Math.max(left, 1)), options.refusedKeyMessage ?? REFUSED_KEY);
        onStats?.({ attempts: attempt, ms: Date.now() - started, status: 200, ...(failed.length ? { failed } : {}) });
        return data;
      } catch (e) {
        const err = e instanceof UpstreamError ? e : new UpstreamError("data.gov.in request failed", "network", { retryable: true });
        // 0.5 s, then 1 s, plus jitter: long enough for a brief refusal to clear.
        const backoff = 500 * 2 ** (attempt - 1) + Math.floor(Math.random() * 300);
        const canRetry = err.opts.retryable && attempt <= retries && deadlineMs - (Date.now() - started) > backoff + 2_000;
        if (!canRetry) {
          onStats?.({ attempts: attempt, ms: Date.now() - started, status: err.opts.status, ...(failed.length ? { failed } : {}) });
          if (attempt === 1) throw err;
          const base = /[.!?]$/.test(err.message) ? err.message : `${err.message}.`;
          throw new UpstreamError(`${base} The server tried ${attempt} times.`, err.kind, { ...err.opts, attempts: attempt });
        }
        failed.push(err.opts.status ?? 0);
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  };
}

async function once(doFetch: typeof fetch, url: URL, timeoutMs: number, refusedKeyMessage: string): Promise<ApiResponse> {
  let res: Response;
  try {
    res = await doFetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      // Refuse redirects: "manual" works on Node and Workers alike, and any 3xx is treated as an error below.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    // Never include the URL or the underlying error text: either can carry the key.
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new UpstreamError(timedOut ? "data.gov.in timed out" : "data.gov.in request failed", timedOut ? "timeout" : "network", {
      retryable: true,
    });
  }
  const status = res.status;
  if (status === 403) {
    await res.body?.cancel();
    throw new UpstreamError(refusedKeyMessage, "http", { status });
  }
  if (status === 429) {
    await res.body?.cancel();
    throw new UpstreamError("data.gov.in rate limit reached (HTTP 429). Wait a minute, then try again.", "http", { status });
  }
  if (status < 200 || status >= 300) {
    await res.body?.cancel();
    throw new UpstreamError(httpMessage(status), "http", { status, retryable: RETRYABLE_HTTP(status) });
  }
  let data: ApiResponse;
  try {
    data = (await res.json()) as ApiResponse;
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    if (timedOut) throw new UpstreamError("data.gov.in timed out", "timeout", { retryable: true });
    // data.gov.in sometimes answers 200 with an HTML error page.
    throw new UpstreamError("data.gov.in sent a response that isn't JSON", "parse", { status, retryable: true });
  }
  if (data === null || typeof data !== "object") throw new UpstreamError("data.gov.in sent an unexpected response", "parse", { status });
  if (data.status === "error") {
    const reason = errorReason(data.message);
    throw new UpstreamError(`data.gov.in error: ${reason}`, "api", { status, reason });
  }
  return data;
}

function httpMessage(status: number): string {
  if (isCloudflareEdge(status)) {
    return (
      `Couldn't reach data.gov.in from the server (HTTP ${status}, a network error between the server and data.gov.in; ` +
      "data.gov.in itself may be up). Wait a few seconds and repeat the call. If it fails again, change it slightly, " +
      "for example ask for one more record (limit) or list the fields in another order: these errors can stick to one exact request."
    );
  }
  if (status === 502 || status === 503 || status === 504) {
    return `data.gov.in is temporarily unavailable (HTTP ${status}). Wait a few seconds, then repeat the same call.`;
  }
  return `data.gov.in returned HTTP ${status}`;
}

export type KeyCheck = "valid" | "refused" | "unknown";

/**
 * Whether data.gov.in accepts a key: one small request for a dataset known to exist.
 * "unknown" when data.gov.in can't be reached, so an outage there doesn't block sign-in.
 */
export async function checkApiKey(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<KeyCheck> {
  const probe = createUpstream({ apiKey, fetch: fetchImpl, timeoutMs: 8_000, deadlineMs: 8_000, retries: 0 });
  try {
    await probe("352b3616-9d3d-42e5-80af-7d21a2a53fab", { limit: "1" });
    return "valid";
  } catch (e) {
    if (e instanceof UpstreamError && e.opts.status === 403) return "refused";
    // A body-level error means the key got through (data.gov.in checks the key first).
    if (e instanceof UpstreamError && e.kind === "api") return "valid";
    return "unknown";
  }
}
