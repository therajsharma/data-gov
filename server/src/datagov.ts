/**
 * The operations the tools expose, with caching, request coalescing, the text-sort fallback,
 * compact rows, server-side summaries and an output budget. Runtime-agnostic: used by both the
 * stdio and Worker entries.
 */
import { type CacheStatus, type CacheStore, MemoryCache, TieredCache, sha256Hex } from "./cache.js";
import { type CatalogFetch, type DatasetHit, type SearchQuery, aliasFor, createCatalogFetch, datasetGuidance, enrichHit, filterSuggestions, registryEntry, knownFor, searchDatasets } from "./catalog.js";
import { type ApiResponse, type Upstream, UpstreamError } from "./upstream.js";

export interface CacheTtl {
  /** Seconds to cache resource_meta results. */
  meta: number;
  /** Seconds to cache resource_data results. */
  data: number;
  /** Seconds to cache search_datasets results (default 6 hours: the catalogue changes slowly). */
  search?: number;
}

export const DEFAULT_TTL: CacheTtl = { meta: 3600, data: 1800 };
const DEFAULT_SEARCH_TTL = 6 * 3600;
/** Longest string kept in a sample record; long descriptions are cut. */
const SAMPLE_MAX_CHARS = 120;

/**
 * Ceiling on one result, in tokens. Claude's apps move a tool result over 25,000 tokens to a file
 * and show the model only a pointer, so stay well under that. Past it, rows are trimmed and paged.
 */
export const DEFAULT_MAX_RESULT_TOKENS = 20_000;
/**
 * Conservative characters per token for this data (JSON of numbers, dates and Indian place names).
 * In real use an 86,637-character result already went over 25,000 tokens, so it is under 3.5.
 */
export const CHARS_PER_TOKEN = 2.5;
export const charsForTokens = (tokens: number) => Math.floor(tokens * CHARS_PER_TOKEN);
export const DEFAULT_MAX_RESULT_CHARS = charsForTokens(DEFAULT_MAX_RESULT_TOKENS);

/** resource_summary reads at most this many records (10 pages of 1000), to bound subrequests and time. */
export const SUMMARY_MAX_ROWS = 10_000;
const PAGE = 1000;
/** At most this many upstream pages per summary (each can be retried), within Workers' subrequest limit. */
const SUMMARY_MAX_PAGES = 10;
/** Pages fetched at once after the first. */
const SUMMARY_CONCURRENCY = 3;
/** At most this many groups are returned; the rest are counted in the note. */
const SUMMARY_MAX_GROUPS = 1000;
/** Seconds to remember whether a field has an exact-match .keyword sub-field. Mappings rarely change. */
const FIELD_KIND_TTL = 86_400;
/** Records read to find close values when exact filters match nothing. */
const CLOSE_VALUES_SAMPLE = 200;

/**
 * How a filter on a field matches. Many datasets index string fields as Elasticsearch text, where a
 * plain filter matches any shared word ("Uttar Pradesh" also returns Madhya Pradesh rows, "Onion"
 * also returns "Onion Green"), even though resource_meta calls them keyword. Their `<field>.keyword`
 * sub-field matches the whole value. "keyword": filter on that sub-field. "plain": the field is
 * already exact (a true keyword, number or date field) or has no sub-field.
 */
type FieldKind = "keyword" | "plain";

export interface RecordsQuery {
  resource_id: string;
  limit: number;
  offset: number;
  filters?: Record<string, string>;
  resolve_aliases?: boolean;
  fields?: string[];
  sort?: Record<string, "asc" | "desc">;
  /** "rows" (default): column names once, then one array per record. "records": one object per record. */
  format?: "rows" | "records";
}

export interface SummaryQuery {
  resource_id: string;
  /** The number field to summarize, e.g. modal_price. */
  value_field: string;
  /** Up to 3 fields to group by, e.g. ["state"]. None: one overall summary. */
  group_by?: string[];
  filters?: Record<string, string>;
  resolve_aliases?: boolean;
  /** Values below min_value or above max_value are left out (e.g. a price typed per kg instead of per quintal). */
  min_value?: number;
  max_value?: number;
  /** Most records to read; capped at SUMMARY_MAX_ROWS. */
  max_rows?: number;
}

export interface Stats {
  count: number;
  min: number;
  p25: number;
  median: number;
  p75: number;
  max: number;
  mean: number;
}

/** Per-call context: where to look beyond memory, and how to keep background work alive. */
export interface CallContext {
  edge?: CacheStore;
  waitUntil?: (p: Promise<unknown>) => void;
  /** A line for the model to pass on to the user, e.g. that their plugin is out of date. */
  notice?: string;
}

export interface CallLog {
  tool: string;
  cache: CacheStatus;
  ms: number;
  upstreamCalls: number;
  ok: boolean;
  error?: string;
  /** HTTP status of a failed upstream request, e.g. 521. */
  status?: number;
  /** Upstream attempts behind a failure, retries included. */
  attempts?: number;
  records?: number;
  trimmed?: boolean;
  groups?: number;
  /** search_datasets: results returned. */
  hits?: number;
}

const META_KEEP = ["title", "desc", "org", "sector", "source", "updated_date", "created_date", "total", "field"] as const;

// Many datasets index their string fields (dates included) as Elasticsearch text, which can't be
// sorted directly. Their `<field>.keyword` sub-field can, as plain text.
const TEXT_SORT = /Fielddata is disabled on text fields by default\. Set fielddata=true on \[([A-Za-z0-9_.]+)\]/;
const NO_SORT_MAPPING = /No mapping found for \[([A-Za-z0-9_.]+)\.keyword\] in order to sort on/;

// The API returns offset as a string and total/count as numbers; give the model numbers throughout.
const num = (v: unknown) => (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : v);

/** Bump when the shape of cached results changes, so old entries are ignored. v5: pages and summaries retain citation fields. */
const CACHE_SCHEMA = "v5";

// Reuse the response already fetched. Never include request parameters (the API key is one).
function citation(resourceId: string, d: Record<string, unknown>, fetchedAt: number) {
  const orgs = Array.isArray(d.org) ? d.org : [d.org];
  const hierarchy = [...new Set(orgs.filter((v): v is string => typeof v === "string" && !!v.trim()).map(v => v.trim()))];
  const entry = registryEntry(resourceId);
  const agency = entry && "agency" in entry && typeof entry.agency === "string" ? entry.agency : undefined;
  const enriched = agency && !hierarchy.includes(agency) && hierarchy.some(v => entry?.publisher.includes(v));
  if (enriched) hierarchy.push(agency);
  // Preserve the full hierarchy while avoiding "IMD, IMD, Pune" in the display citation.
  const publisher = hierarchy.filter(org => !hierarchy.some(other => other.startsWith(org + ", "))).join(", ");
  const updated = typeof d.updated_date === "string" ? d.updated_date : undefined;
  return {
    resource_id: resourceId,
    source_url: `https://api.data.gov.in/resource/${resourceId}`,
    title: typeof d.title === "string" ? d.title : undefined,
    publisher: publisher || entry?.publisher,
    publisher_source: enriched ? "resource_and_registry" : publisher ? "resource" : entry ? "verified_registry" : undefined,
    registry_agency: enriched ? agency : undefined,
    publisher_hierarchy: hierarchy.length ? hierarchy : undefined,
    updated_date: updated,
    resource_updated_at: updated,
    reporting_period: datasetGuidance(resourceId)?.reporting_period,
    retrieved_at: new Date(fetchedAt).toISOString(),
  };
}

// A missing upstream count cannot establish completeness.
function coverage(total: number | undefined, read: number, offset = 0) {
  const known = typeof total === "number" && Number.isSafeInteger(total) && total >= 0;
  return {
    matching_records: known ? total : null,
    records_read: read,
    complete: known ? offset === 0 && read === total : null,
  };
}

export interface DataGovInOptions {
  /** Share one across calls (and users): results are public data, the same whichever key fetched them. */
  cache?: TieredCache;
  ttl?: CacheTtl;
  maxResultChars?: number;
  log?: (entry: CallLog) => void;
  /** resource id -> fields known to be Elasticsearch text. Share one across calls, like the cache. */
  textFields?: Map<string, Set<string>>;
  /** data.gov.in's catalogue search. Defaults to the website's search over the global fetch. */
  catalog?: CatalogFetch;
}

export class DataGovIn {
  private readonly cache: TieredCache;
  private readonly ttl: CacheTtl;
  private readonly maxResultChars: number;
  private readonly log?: (entry: CallLog) => void;
  private readonly textFields: Map<string, Set<string>>;
  private readonly catalog: CatalogFetch;

  constructor(
    private readonly upstream: Upstream,
    opts: DataGovInOptions = {},
  ) {
    this.cache = opts.cache ?? new TieredCache(new MemoryCache());
    this.ttl = opts.ttl ?? DEFAULT_TTL;
    this.maxResultChars = opts.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
    this.log = opts.log;
    this.textFields = opts.textFields ?? new Map();
    this.catalog = opts.catalog ?? createCatalogFetch();
  }

  /**
   * Find datasets by words, with data.gov.in's own catalogue search (no API key needed), re-ranked
   * so that results with every query word come first. Known datasets that match go first. If the
   * search is down, known datasets that match are still returned, with a note.
   */
  async search(q: SearchQuery, ctx: CallContext = {}): Promise<Record<string, unknown>> {
    const started = Date.now();
    let upstreamCalls = 0;
    const query = q.query.trim().replace(/\s+/g, " ");
    const norm: SearchQuery = { query, limit: q.limit ?? 10, offset: q.offset ?? 0, api_only: q.api_only ?? true };
    const keyParams = { query: query.toLowerCase(), limit: String(norm.limit), offset: String(norm.offset), api_only: String(norm.api_only) };
    const key = `${CACHE_SCHEMA}:search:${await sha256Hex(canonical(keyParams))}`;
    try {
      const got = await this.cache.getOrLoad(
        key,
        this.ttl.search ?? DEFAULT_SEARCH_TTL,
        async () => {
          upstreamCalls++;
          return { ...(await searchDatasets(this.catalog, norm)) };
        },
        ctx,
      );
      const d = got.value.data as { total: number; hits: DatasetHit[]; next_offset?: number; note?: string };
      const offset = norm.offset ?? 0;
      const notes: string[] = d.note ? [d.note] : [];
      if (d.hits.length === 0) {
        notes.push(
          norm.api_only
            ? "No dataset with an API matched. Try fewer or more general words (\"rainfall\" rather than \"district rainfall 2023\"), or api_only false to include datasets that are files only."
            : "No dataset matched. Try fewer or more general words.",
        );
      }
      this.log?.({ tool: "search_datasets", cache: got.status, ms: Date.now() - started, upstreamCalls, ok: true, hits: d.hits.length });
      return {
        query,
        total: d.total,
        count: d.hits.length,
        offset,
        ...(d.next_offset !== undefined ? { next_offset: d.next_offset } : {}),
        ...(notes.length ? { note: notes.join(" ") } : {}),
        retrieved_at: new Date(got.value.fetchedAt).toISOString(),
        datasets: d.hits.map(enrichHit),
      };
    } catch (e) {
      this.log?.({ tool: "search_datasets", cache: "miss", ms: Date.now() - started, upstreamCalls, ok: false, ...failureOf(e) });
      const known = (norm.offset ?? 0) === 0 ? knownFor(query) : [];
      if (!(e instanceof UpstreamError) || !known.length) throw e;
      return {
        query,
        count: known.length,
        offset: 0,
        note: `${e.message} These datasets this server knows well match your words.`,
        retrieved_at: new Date().toISOString(),
        datasets: known.map((k) => enrichHit({ resource_id: k.resource_id, title: k.title, api: true, known: k.note })),
      };
    }
  }

  private ttlFor(resourceId: string, kind: "meta" | "data") {
    const entry = registryEntry(resourceId);
    const ttl = this.ttl[kind];
    return entry && "cache_seconds" in entry && typeof entry.cache_seconds === "number"
      ? Math.min(ttl, entry.cache_seconds) : ttl;
  }

  async meta(resourceId: string, ctx: CallContext = {}): Promise<Record<string, unknown>> {
    const started = Date.now();
    let upstreamCalls = 0;
    const key = `${CACHE_SCHEMA}:meta:${resourceId}`;
    try {
      const { value, status } = await this.cache.getOrLoad(
        key,
        this.ttlFor(resourceId, "meta"),
        async () => {
          upstreamCalls++;
          const d = await this.upstream(resourceId, { limit: "1" });
          const out: Record<string, unknown> = {};
          for (const k of META_KEEP) if (k in d) out[k] = k === "total" ? num(d[k]) : d[k];
          // The record this call fetched anyway: shows how values are written (case, units, date format).
          const sample = (d.records as Record<string, unknown>[] | undefined)?.[0];
          if (sample && typeof sample === "object") out.sample_record = sampleOf(sample);
          return out;
        },
        ctx,
      );
      this.log?.({ tool: "resource_meta", cache: status, ms: Date.now() - started, upstreamCalls, ok: true });
      const source = citation(resourceId, value.data, value.fetchedAt);
      return {
        ...value.data,
        resource_updated_at: source.resource_updated_at,
        reporting_period: source.reporting_period,
        guidance: datasetGuidance(resourceId),
        citation: source,
        retrieved_at: source.retrieved_at,
      };
    } catch (e) {
      this.log?.({ tool: "resource_meta", cache: "miss", ms: Date.now() - started, upstreamCalls, ok: false, ...failureOf(e) });
      throw e;
    }
  }

  /**
   * Read disjoint exact-value partitions in registry order. One global offset, row limit
   * and page budget. Count every partition even if the requested window ends in the first.
   * A failed partition aborts the whole query, so it cannot be cached as complete.
   */
  private async aliasWindow(
    alias: NonNullable<ReturnType<typeof aliasFor>>,
    base: Record<string, string>,
    offset: number,
    limit: number,
    count: () => void,
  ) {
    const field = alias.field;
    const key = Object.hasOwn(base, `filters[${field}.keyword]`) ? `filters[${field}.keyword]` : `filters[${field}]`;
    const rows: Record<string, unknown>[] = [];
    const totals: Record<string, number> = {};
    let source: ApiResponse | undefined;
    let remainingPages = SUMMARY_MAX_PAGES;
    let skip = offset;
    let total = 0;
    let short = false;
    let pageBudgetHit = false;
    for (const [index, value] of alias.values.entries()) {
      let position = skip;
      let matches: number | undefined;
      // Leave at least one request for each later partition's count.
      const reserve = alias.values.length - index - 1;
      do {
        const size = Math.max(1, Math.min(PAGE, short ? 1 : limit - rows.length));
        count();
        remainingPages--;
        const page = await this.upstream(alias.resourceId, {
          ...base, [key]: value, offset: String(position), limit: String(size),
        });
        const n = num(page.total);
        if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 ||
            (matches !== undefined && matches !== n) ||
            (page.offset != null && num(page.offset) !== position)) {
          throw new UpstreamError("Could not verify the alias page totals or offsets. Retry with narrower filters.", "api");
        }
        matches = n;
        if (!source || (n > 0 && total === 0)) source = page;
        if (short || position >= n || rows.length >= limit) break;
        const batch = (page.records ?? []) as Record<string, unknown>[];
        if (!batch.length) {
          if (offset || !rows.length) throw new UpstreamError("Missing alias page. Retry with narrower filters.", "api");
          short = true;
          break;
        }
        if (batch.length > size || position + batch.length > n ||
            batch.some(row => field in row && row[field] !== value)) {
          throw new UpstreamError("Unexpected records for an exact alias partition. Retry with narrower filters.", "api");
        }
        rows.push(...batch);
        position += batch.length;
      } while (position < matches && rows.length < limit && remainingPages > reserve);
      if (position < matches && rows.length < limit && !short) {
        short = true;
        pageBudgetHit = remainingPages === reserve;
      }
      totals[value] = matches;
      skip = Math.max(0, skip - matches);
      total += matches;
    }
    return {
      title: source?.title, org: source?.org, updated_date: source?.updated_date,
      total, offset, records: rows, alias_counts: totals, page_budget_hit: pageBudgetHit,
    };
  }

  async records(q: RecordsQuery, ctx: CallContext = {}): Promise<Record<string, unknown>> {
    const started = Date.now();
    let upstreamCalls = 0;
    const count = () => void upstreamCalls++;

    try {
      const alias = resolveFilter(q);
      const exact = await this.filterParams(q.resource_id, q.filters, ctx, count);
      const base: Record<string, string> = { limit: String(q.limit), offset: String(q.offset), ...exact.params };
      if (q.fields?.length) base.fields = q.fields.join(",");
      const known = this.textFields.get(q.resource_id);
      // Sort keys keep the caller's order: it is the sort priority.
      let order: [string, string][] = Object.entries(q.sort ?? {}).map(([k, v]) => [known?.has(k) ? `${k}.keyword` : k, v]);
      const notes: string[] = order
        .filter(([k]) => k.endsWith(".keyword") && known?.has(k.slice(0, -8)))
        .map(([k]) => textSortNote(k.slice(0, -8)));

      // One retry per sort field at most: each text field named by the API is swapped for its .keyword sub-field.
      for (let attempt = 0; ; attempt++) {
        const params = { ...base };
        for (const [k, v] of order) params[`sort[${k}]`] = v;
        const key = `${CACHE_SCHEMA}:${alias ? "aliases-v1:" : ""}data:${q.resource_id}:${await sha256Hex(canonical(params))}`;
        let got: { value: { data: Record<string, unknown>; fetchedAt: number }; status: CacheStatus };
        try {
          got = await this.cache.getOrLoad(
            key,
            this.ttlFor(q.resource_id, "data"),
            async () => {
              if (alias) return this.aliasWindow(alias, params, q.offset, q.limit, count);
              upstreamCalls++;
              const page = pickRecords(await this.upstream(q.resource_id, params));
              if (page.total === 0) page.close = await this.closeValues(q.resource_id, q.filters, exact.keyword, count);
              return page;
            },
            ctx,
          );
        } catch (e) {
          if (!(e instanceof UpstreamError) || e.kind !== "api" || !e.reason) throw e;
          const missing = NO_SORT_MAPPING.exec(e.reason)?.[1];
          if (missing && notes.length) {
            throw new UpstreamError(`data.gov.in can't sort this dataset by "${missing}", a text field. Sort by a number field, or leave out sort.`, "api");
          }
          const field = TEXT_SORT.exec(e.reason)?.[1];
          if (!field || attempt >= order.length || !order.some(([k]) => k === field)) throw e;
          this.rememberTextField(q.resource_id, field);
          order = order.map(([k, v]): [string, string] => [k === field ? `${field}.keyword` : k, v]);
          notes.push(textSortNote(field));
          continue;
        }

        const d = got.value.data;
        const total = d.total as number | undefined;
        const suggestions = resultHints(q, total, d.close as string | undefined, notes, d.alias_counts);
        const records = ((d.records as Record<string, unknown>[] | undefined) ?? []);
        const asRows = (q.format ?? "rows") === "rows";
        const columns = asRows ? columnsOf(records, q.fields) : [];
        const items: unknown[] = asRows ? records.map((r) => columns.map((c) => r[c] ?? null)) : records;
        const kept = this.fit(items);
        const offset = typeof d.offset === "number" ? d.offset : q.offset;
        if (kept < items.length) {
          notes.push(
            `Output trimmed to ${kept} of ${items.length} records to stay under about ${Math.round(this.maxResultChars / 1000)} KB. ` +
              "Pass fields to return fewer columns (leave out the fields you filter on), or a smaller limit, then page with next_offset. " +
              "For statistics such as medians by state, use resource_summary instead.",
          );
        }
        const nextOffset = offset + kept;
        const page = kept < items.length ? items.slice(0, kept) : items;
        const out: Record<string, unknown> = {
          title: d.title,
          total,
          citation: citation(q.resource_id, d, got.value.fetchedAt),
          ...suggestions,
          coverage: {
            ...coverage(total, kept, offset),
            ...(kept < items.length ? { reason: "output_limit" } : {}),
          },
          count: kept,
          offset,
          ...(typeof total === "number" && nextOffset < total ? { next_offset: nextOffset } : {}),
          ...(notes.length ? { note: notes.join(" ") } : {}),
          retrieved_at: new Date(got.value.fetchedAt).toISOString(),
          ...(asRows ? { columns, rows: page } : { records: page }),
        };
        this.log?.({
          tool: "resource_data",
          cache: got.status,
          ms: Date.now() - started,
          upstreamCalls,
          ok: true,
          records: kept,
          trimmed: kept < records.length,
        });
        return out;
      }
    } catch (e) {
      this.log?.({ tool: "resource_data", cache: "miss", ms: Date.now() - started, upstreamCalls, ok: false, ...failureOf(e) });
      throw e;
    }
  }

  /**
   * Statistics of one number field over every record matching the filters, grouped by up to 3
   * fields. The server pages through data.gov.in itself (up to SUMMARY_MAX_ROWS records), so the
   * model gets one small answer instead of many large pages.
   */
  async summary(q: SummaryQuery, ctx: CallContext = {}): Promise<Record<string, unknown>> {
    const started = Date.now();
    let upstreamCalls = 0;
    const groupBy = q.group_by ?? [];
    const maxRows = Math.min(q.max_rows ?? SUMMARY_MAX_ROWS, SUMMARY_MAX_ROWS);
    const fields = [...new Set([...groupBy, q.value_field])];
    const count = () => void upstreamCalls++;

    try {
      const alias = resolveFilter(q);
      const exact = await this.filterParams(q.resource_id, q.filters, ctx, count);
      const base: Record<string, string> = { fields: fields.join(","), ...exact.params };
      const keyParams: Record<string, string> = {
        ...base,
        group_by: groupBy.join(","),
        value_field: q.value_field,
        max_rows: String(maxRows),
        ...(q.min_value !== undefined ? { min_value: String(q.min_value) } : {}),
        ...(q.max_value !== undefined ? { max_value: String(q.max_value) } : {}),
      };
      const key = `${CACHE_SCHEMA}:${alias ? "aliases-v1:" : ""}summary:${q.resource_id}:${await sha256Hex(canonical(keyParams))}`;

      const got = await this.cache.getOrLoad(
        key,
        this.ttlFor(q.resource_id, "data"),
        async () => {
          if (alias) {
            const { records, ...meta } = await this.aliasWindow(alias, base, 0, maxRows, count);
            // Aggregate once over all observations. Keep original spellings in record pages.
            if (groupBy.includes(alias.field)) {
              for (let i = 0; i < records.length; i++) records[i] = { ...records[i], [alias.field]: alias.values[0] };
            }
            return { ...meta, ...aggregate(records, groupBy, q) };
          }
          const fetchPage = async (offset: number, limit: number) => {
            upstreamCalls++;
            return this.upstream(q.resource_id, { ...base, limit: String(limit), offset: String(offset) });
          };
          const first = await fetchPage(0, Math.min(PAGE, maxRows));
          const total = num(first.total);
          const all: Record<string, unknown>[] = [...((first.records as Record<string, unknown>[] | undefined) ?? [])];
          const want = typeof total === "number" ? Math.min(total, maxRows) : all.length;
          // If data.gov.in sent a short first page while more remain, that is its page size.
          const step = all.length > 0 && all.length < Math.min(PAGE, want) ? all.length : PAGE;
          // Whatever pages remain are fetched a few at a time.
          const offsets: number[] = [];
          for (let o = all.length; all.length > 0 && o < want && offsets.length < SUMMARY_MAX_PAGES - 1; o += step) offsets.push(o);
          for (let i = 0; i < offsets.length; i += SUMMARY_CONCURRENCY) {
            const batch = offsets.slice(i, i + SUMMARY_CONCURRENCY);
            const pages = await Promise.all(batch.map((o) => fetchPage(o, Math.min(step, want - o))));
            for (const p of pages) all.push(...((p.records as Record<string, unknown>[] | undefined) ?? []));
          }
          const close = total === 0 ? await this.closeValues(q.resource_id, q.filters, exact.keyword, count) : undefined;
          return { title: first.title, org: first.org, updated_date: first.updated_date, total, ...(close ? { close } : {}), ...aggregate(all.slice(0, maxRows), groupBy, q) };
        },
        ctx,
      );

      const d = got.value.data as ReturnType<typeof aggregate> & { org: unknown; updated_date: unknown; title: unknown; total: unknown; alias_counts?: unknown; page_budget_hit?: boolean; close?: string };
      const notes: string[] = [];
      const total = d.total as number | undefined;
      const suggestions = resultHints(q, total, d.close, notes, d.alias_counts);
      const partial = summaryLimit(total, d.rows_read, maxRows, notes, d.page_budget_hit);
      if (d.not_a_number) notes.push(`${d.not_a_number} records had no number in "${q.value_field}" and were left out.`);
      if (d.out_of_range) notes.push(`${d.out_of_range} values outside the min_value/max_value range were left out.`);
      if (groupBy.length && d.values_used === 0 && d.rows_read > 0) {
        notes.push(`No values to summarize: check that "${q.value_field}" is a number field (see resource_meta).`);
      }

      // Keep the answer under the output budget: drop the smallest groups first.
      let rows = d.rows;
      let dropped = d.groups_dropped;
      const budget = this.maxResultChars - 2_000;
      if (JSON.stringify(rows).length > budget) {
        const bySize = [...rows].sort((a, b) => (b[groupBy.length] as number) - (a[groupBy.length] as number));
        let used = 2;
        let keep = 0;
        for (const r of bySize) {
          used += JSON.stringify(r).length + 1;
          if (used > budget) break;
          keep++;
        }
        const kept = new Set(bySize.slice(0, keep));
        dropped += rows.length - keep;
        rows = rows.filter((r) => kept.has(r));
      }
      if (dropped) notes.push(`${dropped} smaller groups were left out to keep the answer short; the overall figures include them.`);

      const out: Record<string, unknown> = {
        title: d.title,
        total,
        citation: citation(q.resource_id, d, got.value.fetchedAt),
        coverage: {
          ...coverage(total, d.rows_read),
          ...partial,
          excluded_values: d.rows_read - d.values_used,
          groups_omitted: dropped,
        },
        ...suggestions,
        methodology: {
          quartiles: "linear_interpolation_type_7",
          excel_equivalent: "QUARTILE.INC",
          rounding_decimal_places: 2,
          rounding: "JavaScript Math.round(value * 100) / 100, ties toward positive infinity after binary scaling",
          rounded_statistics: ["mean", "p25", "median", "p75"],
        },
        rows_read: d.rows_read,
        values_used: d.values_used,
        value_field: q.value_field,
        group_by: groupBy,
        overall: d.overall,
        ...(groupBy.length ? { columns: [...groupBy, ...STAT_COLUMNS], rows } : {}),
        ...(notes.length ? { note: notes.join(" ") } : {}),
        retrieved_at: new Date(got.value.fetchedAt).toISOString(),
      };
      this.log?.({
        tool: "resource_summary",
        cache: got.status,
        ms: Date.now() - started,
        upstreamCalls,
        ok: true,
        records: d.rows_read,
        groups: rows.length,
      });
      return out;
    } catch (e) {
      this.log?.({ tool: "resource_summary", cache: "miss", ms: Date.now() - started, upstreamCalls, ok: false, ...failureOf(e) });
      throw e;
    }
  }

  /**
   * Filter parameters that match whole values. A field with a .keyword sub-field is filtered on it;
   * the kind of each field is learnt once (one small request) and cached.
   */
  private async filterParams(
    resourceId: string,
    filters: Record<string, string> | undefined,
    ctx: CallContext,
    onUpstream: () => void,
  ): Promise<{ params: Record<string, string>; keyword: string[] }> {
    const entries = sorted(filters);
    const kinds = await Promise.all(
      entries.map(([k]) => (k.endsWith(".keyword") ? Promise.resolve<FieldKind>("plain") : this.fieldKind(resourceId, k, ctx, onUpstream))),
    );
    const params: Record<string, string> = {};
    const keyword: string[] = [];
    entries.forEach(([k, v], i) => {
      if (kinds[i] === "keyword") {
        params[`filters[${k}.keyword]`] = v;
        keyword.push(k);
      } else {
        params[`filters[${k}]`] = v;
      }
    });
    return { params, keyword };
  }

  /** Whether a field has a .keyword sub-field: sorting on it works only if it does. */
  private async fieldKind(resourceId: string, field: string, ctx: CallContext, onUpstream: () => void): Promise<FieldKind> {
    const { value } = await this.cache.getOrLoad(
      `${CACHE_SCHEMA}:field:${resourceId}:${field}`,
      FIELD_KIND_TTL,
      async () => {
        onUpstream();
        try {
          await this.upstream(resourceId, { limit: "1", fields: field, [`sort[${field}.keyword]`]: "asc" });
          return { kind: "keyword" };
        } catch (e) {
          // "No mapping found for [x.keyword]": no sub-field, so the field itself is what there is.
          if (e instanceof UpstreamError && e.kind === "api") return { kind: "plain" };
          throw e;
        }
      },
      ctx,
    );
    const kind = value.data.kind === "keyword" ? "keyword" : "plain";
    // A field with a .keyword sub-field is text, so a sort on it goes straight to the sub-field too.
    if (kind === "keyword") this.rememberTextField(resourceId, field);
    return kind;
  }

  /**
   * When exact filters match nothing: values of the exact-matched fields that share words with
   * what was asked, found with the same filters matched word by word. Most often the stored value
   * differs by a trailing space or letter case. Best effort: undefined if nothing helps.
   */
  private async closeValues(
    resourceId: string,
    filters: Record<string, string> | undefined,
    keyword: string[],
    onUpstream: () => void,
  ): Promise<string | undefined> {
    if (!filters || !keyword.length) return undefined;
    const params: Record<string, string> = { limit: String(CLOSE_VALUES_SAMPLE), fields: keyword.join(",") };
    for (const [k, v] of sorted(filters)) params[`filters[${k}]`] = v;
    let records: Record<string, unknown>[];
    try {
      onUpstream();
      records = ((await this.upstream(resourceId, params)).records ?? []) as Record<string, unknown>[];
    } catch {
      return undefined;
    }
    const norm = (v: string) => v.trim().replace(/\s+/g, " ").toLowerCase();
    const parts: string[] = [];
    for (const f of keyword) {
      const want = filters[f]!;
      // Results come best match first; values equal apart from spaces and case go to the front.
      const seen = [...new Set(records.map((r) => r[f]).filter((v): v is string => typeof v === "string" && v !== want))];
      seen.sort((a, b) => Number(norm(b) === norm(want)) - Number(norm(a) === norm(want)));
      if (seen.length) parts.push(`${f}: ${seen.slice(0, 5).map((v) => JSON.stringify(v)).join(", ")}`);
    }
    return parts.length ? `Stored values that share words with the filters: ${parts.join("; ")}.` : undefined;
  }

  /** How many leading items fit the output budget. Serializes once in the common, small case. */
  private fit(records: unknown[]): number {
    if (records.length === 0) return 0;
    const budget = this.maxResultChars - 1_000; // room for the envelope fields
    if (JSON.stringify(records).length <= budget) return records.length;
    let used = 2;
    for (let i = 0; i < records.length; i++) {
      used += JSON.stringify(records[i]).length + 1;
      if (used > budget) return Math.max(i, 1);
    }
    return records.length;
  }

  private rememberTextField(resourceId: string, field: string) {
    let set = this.textFields.get(resourceId);
    if (!set) {
      if (this.textFields.size >= 1000) this.textFields.delete(this.textFields.keys().next().value!);
      set = new Set();
      this.textFields.set(resourceId, set);
    }
    set.add(field);
  }
}

/** A record with long strings cut, for resource_meta. */
function sampleOf(rec: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec).slice(0, 60)) {
    out[k] = typeof v === "string" && v.length > SAMPLE_MAX_CHARS ? `${v.slice(0, SAMPLE_MAX_CHARS)}…` : v;
  }
  return out;
}

const textSortNote = (field: string) => `"${field}" is a text field, so it was sorted alphabetically (as "${field}.keyword").`;

function pickRecords(d: ApiResponse): Record<string, unknown> & { total?: unknown; close?: string } {
  return { title: d.title, org: d.org, updated_date: d.updated_date, total: num(d.total), count: num(d.count), offset: num(d.offset), records: d.records ?? [] };
}

function sorted(rec: Record<string, string> | undefined): [string, string][] {
  return Object.entries(rec ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** A stable string for a parameter set, independent of insertion order except for sort keys. */
function canonical(params: Record<string, string>): string {
  const sortKeys = Object.keys(params).filter((k) => k.startsWith("sort["));
  const rest = Object.keys(params)
    .filter((k) => !k.startsWith("sort["))
    .sort();
  return new URLSearchParams([...rest, ...sortKeys].map((k) => [k, params[k]!])).toString();
}

function failureOf(e: unknown): { error: string; status?: number; attempts?: number } {
  if (!(e instanceof UpstreamError)) return { error: "internal" };
  return {
    error: e.kind,
    ...(e.opts.status !== undefined ? { status: e.opts.status } : {}),
    ...(e.opts.attempts !== undefined ? { attempts: e.opts.attempts } : {}),
  };
}

function resolveFilter(q: RecordsQuery | SummaryQuery) {
  if (!q.resolve_aliases) return undefined;
  const alias = aliasFor(q.resource_id, q.filters);
  if (!alias || Object.hasOwn(q.filters!, alias.field + ".keyword")) {
    throw new UpstreamError("resolve_aliases requires a historical mandi State filter of Kerala or Keralam. Otherwise use exact matching.", "api");
  }
  if ("sort" in q && Object.keys(q.sort ?? {}).length) {
    throw new UpstreamError("Combined pages use registry order. Omit sort or sort each exact spelling separately.", "api");
  }
  return alias;
}

function resultHints(q: RecordsQuery | SummaryQuery, total: number | undefined, close: string | undefined, notes: string[], counts: unknown) {
  if (q.resolve_aliases) {
    const alias = aliasFor(q.resource_id, q.filters)!;
    const totals = counts as Record<string, number>;
    notes.push("Combined exact spellings in registry order. All observations retained. State groups use Kerala.");
    if (!total) notes.push("Neither spelling matched these filters.");
    return {
      suggestions: [],
      filter_resolution: {
        field: alias.field, requested: q.filters![alias.field], resolution: "dataset_alias",
        queried_values: alias.values, matched_values: alias.values.filter(v => totals[v] > 0),
        matching_records_by_value: totals, canonical_value: alias.values[0],
      },
    };
  }
  if (aliasFor(q.resource_id, q.filters)) {
    notes.push("Historical Kerala and Keralam records overlap by date. Coverage refers only to the exact filter. Use resolve_aliases=true for both spellings.");
  }
  if (total !== 0 || !q.filters || !Object.keys(q.filters).length) return { suggestions: [] };
  const suggestions = filterSuggestions(q.resource_id, q.filters);
  notes.push(noMatchNote(q.filters, close));
  for (const s of suggestions) notes.push(`Try "${s.suggested}" for ${s.field}. No substitution was made.`);
  return { suggestions };
}

function summaryLimit(total: number | undefined, read: number, limit: number, notes: string[], pageBudgetHit = false) {
  if (typeof total !== "number") {
    notes.push("The upstream response omitted the total. Coverage is unknown.");
    return {};
  }
  if (read >= total) return {};
  const prefix = `These figures cover ${read} of the ${total} matching records. These are the first rows retrieved, not a random sample. `;
  if (pageBudgetHit) {
    notes.push(prefix + `The shared ${SUMMARY_MAX_PAGES}-page limit was reached. Narrow the filters or partition the query.`);
    return { reason: "server_limit" };
  }
  if (read < limit) {
    notes.push(prefix + "The upstream pages returned fewer rows than requested. Retry or query smaller partitions.");
    return { reason: "upstream_shortfall" };
  }
  if (limit < SUMMARY_MAX_ROWS) {
    const recommended = Math.min(total, SUMMARY_MAX_ROWS);
    notes.push(prefix + `Raise max_rows to ${recommended} or omit it.` +
      (total > SUMMARY_MAX_ROWS ? " For full coverage, partition the query as well." : ""));
    return { reason: "user_limit", recommended_max_rows: recommended };
  }
  notes.push(prefix + `The server limit is ${SUMMARY_MAX_ROWS} rows. Narrow the filters or partition the query.`);
  return { reason: "server_limit" };
}

function noMatchNote(filters: Record<string, string>, close?: string): string {
  return (
    `No records matched ${JSON.stringify(filters)}. Filters match whole values: letter case and spaces count, ` +
    "including the trailing spaces in some market names. " +
    (close ? `${close} ` : "Check the field ids (from resource_meta) and the values. ") +
    "A valid value can also have no records, for example a market that didn't report on that date."
  );
}

/** Column order for rows: the requested fields first, in the order asked, then any others as first seen. */
function columnsOf(records: Record<string, unknown>[], fields?: string[]): string[] {
  const seen = new Set<string>();
  for (const r of records) for (const k of Object.keys(r)) seen.add(k);
  const first = (fields ?? []).filter((f) => seen.has(f));
  const rest = [...seen].filter((k) => !first.includes(k));
  return [...first, ...rest];
}

const STAT_COLUMNS = ["count", "min", "p25", "median", "p75", "max", "mean"] as const;

/** A number from a record value: data.gov.in sends numbers as numbers or as strings, sometimes with commas. */
function toNumber(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string") return undefined;
  const t = v.trim().replaceAll(",", "");
  if (t === "") return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Quantile of sorted values, linear between closest ranks (the common "type 7" definition). */
function quantile(sortedValues: number[], p: number): number {
  const pos = (sortedValues.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sortedValues[lo]! + (sortedValues[hi]! - sortedValues[lo]!) * (pos - lo);
}

export function stats(values: number[]): Stats | undefined {
  if (!values.length) return undefined;
  const v = [...values].sort((a, b) => a - b);
  const sum = v.reduce((a, b) => a + b, 0);
  return {
    count: v.length,
    min: v[0]!,
    p25: round2(quantile(v, 0.25)),
    median: round2(quantile(v, 0.5)),
    p75: round2(quantile(v, 0.75)),
    max: v[v.length - 1]!,
    mean: round2(sum / v.length),
  };
}

/** Groups records and computes the statistics. Group values are trimmed: market names carry stray spaces. */
function aggregate(records: Record<string, unknown>[], groupBy: string[], q: SummaryQuery) {
  const groups = new Map<string, { key: unknown[]; values: number[] }>();
  const all: number[] = [];
  let notANumber = 0;
  let outOfRange = 0;
  for (const r of records) {
    const n = toNumber(r[q.value_field]);
    if (n === undefined) {
      notANumber++;
      continue;
    }
    if ((q.min_value !== undefined && n < q.min_value) || (q.max_value !== undefined && n > q.max_value)) {
      outOfRange++;
      continue;
    }
    all.push(n);
    if (!groupBy.length) continue;
    const key = groupBy.map((g) => {
      const v = r[g];
      return typeof v === "string" ? v.trim() : (v ?? null);
    });
    const id = JSON.stringify(key);
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { key, values: [] }));
    g.values.push(n);
  }
  const compareKeys = (a: unknown[], b: unknown[]) => {
    for (let i = 0; i < a.length; i++) {
      const c = String(a[i] ?? "").localeCompare(String(b[i] ?? ""));
      if (c) return c;
    }
    return 0;
  };
  let list = [...groups.values()];
  let dropped = 0;
  if (list.length > SUMMARY_MAX_GROUPS) {
    list.sort((a, b) => b.values.length - a.values.length);
    dropped = list.length - SUMMARY_MAX_GROUPS;
    list = list.slice(0, SUMMARY_MAX_GROUPS);
  }
  list.sort((a, b) => compareKeys(a.key, b.key));
  const rows = list.map((g) => {
    const s = stats(g.values)!;
    return [...g.key, s.count, s.min, s.p25, s.median, s.p75, s.max, s.mean];
  });
  return {
    rows_read: records.length,
    values_used: all.length,
    not_a_number: notANumber,
    out_of_range: outOfRange,
    overall: stats(all) ?? null,
    rows,
    groups_dropped: dropped,
  };
}
