/**
 * Finding datasets: data.gov.in's own catalogue search, plus a short list of datasets this server
 * knows well.
 *
 * The search is the one the data.gov.in website runs (www.data.gov.in/backend/dmspublic/v1/search).
 * It needs no API key, so finding a dataset costs nobody's quota. It isn't a documented API: if it
 * changes or stops answering, search_datasets says so and the known datasets still work.
 *
 * Its ranking pins a few popular datasets to the top whatever the query (the air quality index
 * comes first for "consumer price index"), and it reports the query words each result lacks. So
 * results are re-ranked here: fewer missing words first, then the site's own order.
 */
import guidance from "./guidance.json";
import { UpstreamError } from "./upstream.js";
import { VERSION } from "./version.js";

const SEARCH_URL = "https://www.data.gov.in/backend/dmspublic/v1/search";
const USER_AGENT = `data-gov-in-mcp/${VERSION} (dataset search)`;
/** Results asked of the site per search; re-ranking needs more than are returned. */
const FETCH_ROWS = 30;
export const SEARCH_MAX_RESULTS = 20;

export interface SearchQuery {
  query: string;
  /** Results to return (default 10). */
  limit?: number;
  offset?: number;
  /** Default true: only datasets that have an API, which are the only ones the other tools can read. */
  api_only?: boolean;
}

export interface DatasetHit {
  resource_id: string;
  title: string;
  /** Publisher, most specific first (e.g. the directorate, then its ministry). */
  publisher?: string;
  sector?: string[];
  /** When data.gov.in last changed the dataset (YYYY-MM-DD). */
  updated?: string;
  /** Period the data covers, when the publisher says (YYYY-MM-DD to YYYY-MM-DD). */
  period?: string;
  /** Whether the dataset has an API, so that resource_meta and resource_data can read it. */
  api: boolean;
  /** data.gov.in flags some datasets as high value (widely used, regularly updated). */
  high_value?: boolean;
  /** The dataset's page on data.gov.in. */
  page?: string;
  /** A download link, for datasets without an API. */
  file?: string;
  /** A dataset this server knows well: what to watch for. */
  known?: string;
}

const CURRENT_MANDI = "9ef84268-d588-465a-a308-a864a43d0070";

const MANDI_HISTORY = "35985678-0d79-46b4-9ed6-6f13308a1d24";

export interface KnownDataset {
  resource_id: string;
  title: string;
  /** Lower-case words that, all present in a query, bring this dataset to the top. Any one set matches. */
  match: string[][];
  note: string;
}

/**
 * Datasets this server knows well, checked against data.gov.in on 2026-12-09. A search whose words
 * cover one of a dataset's `match` sets lists it first, with its note.
 */
export const KNOWN_DATASETS: KnownDataset[] = [
  {
    resource_id: CURRENT_MANDI,
    title: "Current Daily Price of Various Commodities from Various Markets (Mandi)",
    match: [["mandi"], ["market", "price"], ["commodity", "price"], ["onion"], ["tomato"], ["potato"], ["wholesale", "price"]],
    note: "Today's mandi reports only (about 16,000 rows), lower-case field ids, prices in rupees per quintal. For earlier dates use 35985678-0d79-46b4-9ed6-6f13308a1d24.",
  },
  {
    resource_id: MANDI_HISTORY,
    title: "Variety-wise Daily Market Prices Data of Commodity",
    match: [["mandi"], ["market", "price"], ["commodity", "price"], ["price", "history"], ["onion"], ["tomato"], ["potato"]],
    note: "Mandi price history from 2002 to yesterday (about 84 million rows). Title-case field ids (State, Commodity, Arrival_Date, Modal_Price). Summarize one date at a time.",
  },
  {
    resource_id: "352b3616-9d3d-42e5-80af-7d21a2a53fab",
    title: "Retail inflation (CPI-Combined), yearly",
    match: [["inflation"], ["cpi"], ["consumer", "price", "index"]],
    note: "Yearly, 2017-18 to 2022-23 only. For recent months use the MoSPI server if it's connected.",
  },
  {
    resource_id: "44842dc8-955c-4bf4-bb39-75219affd568",
    title: "National Accounts Statistics Data",
    match: [["gdp"], ["gva"], ["national", "accounts"], ["gross", "domestic"]],
    note: "MoSPI national accounts (GDP, GVA and more by industry, yearly and quarterly). Values are text fields: current_price, constant_price, with unit.",
  },
  {
    resource_id: "3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69",
    title: "Real time Air Quality Index from various locations",
    match: [["air", "quality"], ["aqi"], ["pollution"], ["pm2.5"], ["pm10"]],
    note: "CPCB stations, refreshed through the day: state, city, station, pollutant_id, avg_value.",
  },
  {
    resource_id: "35be999b-0208-4354-b557-f6ca9a5355de",
    title: "District-wise, season-wise crop production statistics from 1997",
    match: [["crop", "production"], ["crop", "yield"], ["crop", "area"]],
    note: "1997 to 2015: state_name, district_name, crop_year, season, crop, area_, production_.",
  },
  {
    resource_id: "8e0bd482-4aba-4d99-9cb9-ff124f6f1c2f",
    title: "Sub Divisional Monthly Rainfall from 1901 to 2017",
    match: [["rainfall"], ["monsoon"], ["imd", "rain"]],
    note: "IMD, 1901 to 2017, one row per subdivision and year, a column per month plus annual and seasonal totals (mm).",
  },
  {
    resource_id: "5c2f62fe-5afa-4119-a499-fec9d604d5bd",
    title: "All India Pincode Directory till last month",
    match: [["pincode"], ["pin", "code"], ["post", "office"]],
    note: "Department of Posts, about 166,000 post offices: officename, pincode, district, statename, latitude, longitude.",
  },
];

// Alias sets are scoped to one dataset and one exact upstream field.
const aliasSets = [
  { resourceId: MANDI_HISTORY, field: "State", values: ["Kerala", "Keralam"] },
];

export function aliasFor(resourceId: string, filters?: Record<string, string>) {
  return aliasSets.find(a => a.resourceId === resourceId &&
    a.values.some(v => v.toLowerCase() === filters?.[a.field]?.trim().toLowerCase()));
}

export function filterSuggestions(resourceId: string, filters: Record<string, string>) {
  const alias = aliasFor(resourceId, filters);
  const field = alias?.field ?? "state";
  const requested = filters[field];
  if (!alias && (resourceId !== CURRENT_MANDI || requested?.trim().toLowerCase() !== "kerala")) return [];
  return (alias?.values ?? ["Keralam"]).filter(v => v !== requested)
    .map(suggested => ({ field, requested, suggested, reason: "Known mandi dataset spelling" }));
}

export function registryEntry(id: string) {
  return Object.hasOwn(guidance.datasets, id) ? guidance.datasets[id as keyof typeof guidance.datasets] : undefined;
}

// Label pinned fallbacks and keep the catalogue's literal date separate from verified coverage.
export function enrichHit(hit: DatasetHit) {
  const entry = registryEntry(hit.resource_id);
  const extra: Partial<DatasetHit> = {};
  if (entry) {
    if (!hit.publisher) extra.publisher = entry.publisher;
    if (!hit.page && "page" in entry) extra.page = entry.page;
    if (!hit.updated && "catalog_updated_at" in entry) extra.updated = entry.catalog_updated_at;
  }
  return {
    ...hit, ...extra, catalog_period: hit.period, catalog_updated_at: hit.updated ?? extra.updated,
    reporting_period: entry?.reporting_period,
    reporting_period_source: entry ? "verified_registry" : undefined,
    registry_fields: Object.keys(extra),
  };
}

/** Shared with the skill table. Unknown datasets get no guessed advice. */
export function datasetGuidance(resourceId: string) {
  const datasets: Record<string, {
    notes: string;
    field_units: Record<string, string>;
    unit_source?: string;
    reporting_period: { start?: string; end?: string; description?: string };
    units?: string;
  }> = guidance.datasets;
  if (!Object.hasOwn(datasets, resourceId)) return undefined;
  const { notes, reporting_period, units, field_units, unit_source } = datasets[resourceId];
  const base = { notes, reporting_period, units, field_units, unit_source };
  if (resourceId !== CURRENT_MANDI && resourceId !== MANDI_HISTORY) return base;
  const today = resourceId === CURRENT_MANDI;
  return {
    ...base,
    coverage: today ? "Current reporting day only" : "2002 to yesterday",
    warnings: today ? [...guidance.mandi, ...guidance.currentWarnings] : [
      ...guidance.mandi.map((s) => s.replace("`variety`", "`Variety`")),
      ...guidance.historyWarnings,
    ],
    recommended_grouping: today ? ["state", "variety"] : ["State", "Variety"],
    related_datasets: [{
      resource_id: today ? MANDI_HISTORY : CURRENT_MANDI,
      purpose: today ? "Historical mandi prices" : "Current mandi prices",
    }],
  };
}

const KNOWN_BY_ID = new Map(KNOWN_DATASETS.map((d) => [d.resource_id, d]));

/** The words of a query, lower case, for matching. */
export function queryWords(q: string): string[] {
  return q
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .map((w) => w.replace(/^\.+|\.+$/g, ""))
    .filter(Boolean);
}

/** Known datasets whose match words all appear in the query, in list order. */
export function knownFor(query: string): KnownDataset[] {
  const words = new Set(queryWords(query));
  return KNOWN_DATASETS.filter((d) => d.match.some((set) => set.every((w) => words.has(w))));
}

const first = (v: unknown): unknown => (Array.isArray(v) ? v[0] : v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);
const isoDay = (secs: unknown): string | undefined => {
  const n = Number(first(secs));
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString().slice(0, 10) : undefined;
};
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#039": "'", nbsp: " " };
/** Title text without the site's highlight markup. */
export const plainText = (s: string) =>
  s
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|#0?39|nbsp);/g, (_, e: string) => ENTITIES[e] ?? "")
    .replace(/\s+/g, " ")
    .trim();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One search row in the compact shape the tool returns, or undefined if it has no usable id. */
export function toHit(row: Record<string, unknown>): DatasetHit | undefined {
  const id = String(first(row.uuid) ?? "").toLowerCase();
  if (!UUID.test(id)) return undefined;
  const orgs = strings(row.catalog_resource_ministry).length ? strings(row.catalog_resource_ministry) : strings(row.catalog_resource_state);
  const from = isoDay(row.data_time_period_from);
  const to = isoDay(row.data_time_period_to);
  const api = String(first(row.is_api_available)) === "1";
  const alias = first(row.node_alias);
  const file = first(row.datafile);
  const known = KNOWN_BY_ID.get(id);
  return {
    resource_id: id,
    title: plainText(String(first(row.title) ?? "")),
    ...(orgs.length ? { publisher: [...new Set(orgs)].reverse().join(", ") } : {}),
    ...(strings(row.sector).length ? { sector: strings(row.sector) } : {}),
    ...(isoDay(row.changed) ? { updated: isoDay(row.changed) } : {}),
    ...(from && to ? { period: from === to ? from : `${from} to ${to}` } : {}),
    api,
    ...(first(row.field_high_value_dataset) === true ? { high_value: true } : {}),
    ...(typeof alias === "string" && alias.startsWith("/") ? { page: `https://www.data.gov.in${alias}` } : {}),
    ...(!api && typeof file === "string" && file.startsWith("https://") ? { file } : {}),
    ...(known ? { known: known.note } : {}),
  };
}

/** How many of the query's words a row lacks, from the site's own `missing` list. */
function missingCount(row: Record<string, unknown>): number {
  return strings(row.missing).filter((w) => /[a-z0-9]/i.test(w)).length;
}

export interface SearchPage {
  total: number;
  hits: DatasetHit[];
  /** Where the next page starts in the site's own order, when it has more: offset plus the rows this page read. */
  next_offset?: number;
  /** Set when no search result contains any of the query's words: they are the site's guesses. */
  note?: string;
}

export type CatalogFetch = (params: Record<string, string>) => Promise<{ total: number; rows: Record<string, unknown>[] }>;

/**
 * One page of re-ranked results. The site is asked for `offset .. offset + FETCH_ROWS`, which is
 * re-ranked, then the first `limit` returned; known datasets that match the query go first on the
 * first page.
 */
export async function searchDatasets(fetchPage: CatalogFetch, q: SearchQuery): Promise<SearchPage> {
  const limit = Math.min(Math.max(q.limit ?? 10, 1), SEARCH_MAX_RESULTS);
  const offset = Math.max(q.offset ?? 0, 0);
  const apiOnly = q.api_only ?? true;
  const params: Record<string, string> = {
    query: q.query,
    limit: String(Math.max(FETCH_ROWS, limit)),
    offset: String(offset),
    "filters[type]": "resources",
    "notfilters[domain]": "smartcities.data.gov.in",
    "sort[_score]": "desc",
    ...(apiOnly ? { "filters[is_api_available]": "1" } : {}),
  };
  const { total, rows } = await fetchPage(params);
  const scored = rows.map((row, i) => ({ row, i, miss: missingCount(row) }));
  // A row lacking every query word matched none of them: the site pins such rows (the air quality
  // index) to the top of most searches. Drop them when other rows match at least one word. Count
  // words as the site does too (it may split "pm2.5" in two), via the most it reports missing.
  const words = Math.max(new Set(queryWords(q.query)).size, ...scored.map((s) => s.miss));
  const someMatch = scored.some((s) => s.miss < words);
  const ranked = scored
    .filter((s) => !someMatch || s.miss < words)
    .sort((a, b) => a.miss - b.miss || a.i - b.i)
    .map(({ row }) => toHit(row))
    .filter((h): h is DatasetHit => h !== undefined);
  let hits = ranked;
  let pinnedCount = 0;
  if (offset === 0) {
    const pinned = knownFor(q.query).map((k) => k.resource_id);
    if (pinned.length) {
      const byId = new Map(ranked.map((h) => [h.resource_id, h]));
      const top = pinned.map(
        (id): DatasetHit => byId.get(id) ?? { resource_id: id, title: KNOWN_BY_ID.get(id)!.title, api: true, known: KNOWN_BY_ID.get(id)!.note },
      );
      hits = [...top, ...ranked.filter((h) => !pinned.includes(h.resource_id))];
      pinnedCount = top.length;
    }
  }
  const next = offset + rows.length;
  return {
    total,
    hits: hits.slice(0, limit),
    ...(rows.length && next < total ? { next_offset: next } : {}),
    ...(rows.length && !someMatch && hits.length > pinnedCount
      ? {
          note:
            (pinnedCount ? `After the first ${pinnedCount}, none` : "None") +
            " of these datasets contain your words; data.gov.in suggested them anyway. Check the titles, or try other words.",
        }
      : {}),
  };
}

/** The site's search over HTTP: one retry on a 5xx or a timeout, never more than `deadlineMs` in all. */
export function createCatalogFetch(fetchImpl: typeof fetch = fetch, opts: { timeoutMs?: number; deadlineMs?: number } = {}): CatalogFetch {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const deadlineMs = opts.deadlineMs ?? 20_000;
  return async (params) => {
    const url = `${SEARCH_URL}?${new URLSearchParams(params)}`;
    const started = Date.now();
    for (let attempt = 1; ; attempt++) {
      let status = 0;
      try {
        const left = deadlineMs - (Date.now() - started);
        const res = await fetchImpl(url, {
          headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, left))),
        });
        status = res.status;
        if (status !== 200) {
          await res.body?.cancel();
          throw new UpstreamError(`data.gov.in's dataset search answered HTTP ${status}.`, "http", { status, retryable: status >= 500 });
        }
        const body = (await res.json()) as { total?: unknown; data?: { rows?: unknown } };
        const rows = Array.isArray(body?.data?.rows) ? (body.data!.rows as Record<string, unknown>[]) : undefined;
        if (!rows) throw new UpstreamError("data.gov.in's dataset search sent an answer this server doesn't understand.", "parse", { status });
        return { total: Number(body.total) || rows.length, rows };
      } catch (e) {
        const err =
          e instanceof UpstreamError
            ? e
            : new UpstreamError(
                e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")
                  ? "data.gov.in's dataset search timed out."
                  : "Couldn't reach data.gov.in's dataset search.",
                "network",
                { retryable: true },
              );
        const room = deadlineMs - (Date.now() - started) > 3_000;
        if (attempt >= 2 || !err.opts.retryable || !room) {
          throw new UpstreamError(
            `${err.message} Search again in a minute. Meanwhile, a dataset's resource ID is in its data.gov.in page's API link (api.data.gov.in/resource/<id>).`,
            err.kind,
            { ...err.opts, attempts: attempt },
          );
        }
        await new Promise((r) => setTimeout(r, 700));
      }
    }
  };
}
