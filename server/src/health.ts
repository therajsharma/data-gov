/**
 * GET /healthz: a public health check for uptime monitors and the release workflow's smoke test.
 *
 *   /healthz          the running version, instantly, with no outbound requests
 *   /healthz?deep=1   also whether this Worker can reach api.data.gov.in and the dataset search,
 *                     and where it runs (run_colo). 503 when api.data.gov.in can't be reached.
 *
 * The deep check needs no data.gov.in key: a request without one is refused by data.gov.in itself
 * (HTTP 400 or 403), which proves the path works. Cloudflare's own 52x errors mean it doesn't.
 * Results are kept for a minute per isolate, so the endpoint can't be used to make many requests.
 */
import { VERSION } from "./version.js";

export interface HealthEnv {
  /** Worker version metadata binding ("version_metadata" in wrangler.jsonc). */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}

interface Probe {
  ok: boolean;
  /** HTTP status of each attempt, 0 for a timeout or network error. */
  statuses: number[];
  ms: number;
}

/** Keyless probe target: the mandi dataset, one record. */
const API_PROBE = "https://api.data.gov.in/resource/9ef84268-d588-465a-a308-a864a43d0070?format=json&limit=1";
const SEARCH_PROBE =
  "https://www.data.gov.in/backend/dmspublic/v1/search?query=rainfall&limit=1&offset=0&filters%5Btype%5D=resources&filters%5Bis_api_available%5D=1";
const DEEP_TTL_MS = 60_000;
const ATTEMPTS = 3;

let deepCache: { at: number; body: Record<string, unknown>; status: number } | undefined;
let deepPending: Promise<{ body: Record<string, unknown>; status: number }> | undefined;

async function probe(fetchImpl: typeof fetch, url: string, reachable: (status: number) => boolean): Promise<Probe> {
  const started = Date.now();
  const statuses: number[] = [];
  for (let i = 0; i < ATTEMPTS; i++) {
    let status = 0;
    try {
      const res = await fetchImpl(url, {
        headers: { "User-Agent": `data-gov-in-mcp/${VERSION} (health check)`, Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      });
      status = res.status;
      await res.body?.cancel();
    } catch {
      status = 0;
    }
    statuses.push(status);
    if (reachable(status)) return { ok: true, statuses, ms: Date.now() - started };
    if (i < ATTEMPTS - 1) await new Promise((r) => setTimeout(r, 500));
  }
  return { ok: false, statuses, ms: Date.now() - started };
}

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

export async function handleHealth(
  request: Request,
  env: HealthEnv,
  fetchImpl: typeof fetch,
  runColo: (f: typeof fetch) => Promise<string | undefined>,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "Use GET." });
  const meta = env.CF_VERSION_METADATA;
  const base = {
    service: "data-gov-in-mcp",
    version: VERSION,
    ...(meta?.id ? { worker_version: meta.id } : {}),
    ...(meta?.tag ? { worker_tag: meta.tag } : {}),
    ...(meta?.timestamp ? { uploaded_at: meta.timestamp } : {}),
  };
  if (!new URL(request.url).searchParams.has("deep")) return json(200, { ok: true, ...base });

  if (!deepCache || Date.now() - deepCache.at > DEEP_TTL_MS) {
    deepPending ??= (async () => {
      const [api, search, run_colo] = await Promise.all([
        // Anything below 500 is data.gov.in answering (400 or 403 without a key).
        probe(fetchImpl, API_PROBE, (s) => s > 0 && s < 500),
        probe(fetchImpl, SEARCH_PROBE, (s) => s === 200),
        runColo(fetchImpl),
      ]);
      const body = { ok: api.ok, ...base, run_colo: run_colo ?? null, checked_at: new Date().toISOString(), api_data_gov_in: api, dataset_search: search };
      return { body, status: api.ok ? 200 : 503 };
    })().finally(() => {
      deepPending = undefined;
    });
    const fresh = await deepPending;
    deepCache = { at: Date.now(), ...fresh };
  }
  return json(deepCache.status, { ...deepCache.body, ...base, cached_s: Math.round((Date.now() - deepCache.at) / 1000) });
}
