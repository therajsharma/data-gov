/**
 * A stand-in for api.data.gov.in, for tests only. It answers like the real API for the
 * mandi-prices dataset shape, including the Elasticsearch text-field sort error.
 */
export const MANDI = "9ef84268-d588-465a-a308-a864a43d0070";
export const HISTORY = "35985678-0d79-46b4-9ed6-6f13308a1d24";
export const CPI = "352b3616-9d3d-42e5-80af-7d21a2a53fab";
export const BIG = "00000000-0000-4000-8000-000000000b16";
export const FLAKY = "00000000-0000-4000-8000-00000000f1a7";
export const HTML = "00000000-0000-4000-8000-0000000004a1";
export const SLOW = "00000000-0000-4000-8000-0000000051d0";
/** Answers Cloudflare 521 twice, then works: the edge error seen in real use. */
export const EDGE_FLAKY = "00000000-0000-4000-8000-000000000521";
/** Always answers Cloudflare 523. */
export const EDGE_DOWN = "00000000-0000-4000-8000-000000000523";
/** 2,500 mandi-like rows, for summaries that need several pages. */
export const MANY = "00000000-0000-4000-8000-0000000a2500";
/** Rows whose values share words (Uttar/Madhya Pradesh, Onion/Onion Green), indexed as text like the live mandi dataset. */
export const WORDY = "00000000-0000-4000-8000-0000000a0d5e";

export const WORDY_ROWS = [
  { state: "Uttar Pradesh", market: "Agra APMC", commodity: "Onion", modal_price: 2400 },
  { state: "Uttar Pradesh", market: "Agra APMC", commodity: "Potato", modal_price: 800 },
  { state: "Uttar Pradesh", market: "Agra APMC", commodity: "Sweet Potato", modal_price: 2000 },
  { state: "Madhya Pradesh", market: "Indore APMC", commodity: "Onion", modal_price: 1600 },
  { state: "Madhya Pradesh", market: "Indore APMC", commodity: "Potato", modal_price: 900 },
  { state: "Maharashtra", market: "APMC Nasik ", commodity: "Onion", modal_price: 3000 },
  { state: "Tamil Nadu", market: "Tuticorin(Uzhavar Sandhai )", commodity: "Onion Green", modal_price: 15500 },
];

/**
 * Fields indexed as Elasticsearch text with a .keyword sub-field, as in the live mandi dataset: a plain
 * filter matches any shared word, a .keyword filter the whole value, and a sort needs the sub-field.
 * Other datasets here use true keyword fields: plain filters are exact and there is no sub-field.
 */
const TEXT_FIELDS: Record<string, string[]> = {
  "9ef84268-d588-465a-a308-a864a43d0070": ["state", "commodity", "arrival_date"],
  [HISTORY]: ["State"],
  [WORDY]: ["state", "market", "commodity"],
};
const words = (v: unknown) => new Set(String(v ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));

/** The MANY dataset: deterministic rows across 3 states, with the quirks of the real data. */
export const MANY_ROWS = Array.from({ length: 2500 }, (_, i) => {
  const state = ["Maharashtra", "Punjab", "Kerala"][i % 3]!;
  // Prices 1000..3490 in steps of 10; every 100th row is a per-kg typo; every 250th has no price.
  let price: string | number = 1000 + (i % 250) * 10;
  if (i % 100 === 7) price = 12;
  if (i % 250 === 3) price = "";
  return {
    State: i % 2 ? state : `${state} `, // stray trailing spaces on half the rows
    Commodity: "Onion",
    Arrival_Date: "15/12/2021",
    Modal_Price: i % 2 ? String(price) : price, // strings and numbers mixed, like the history dataset
  };
});

/**
 * A stand-in for data.gov.in's catalogue search (www.data.gov.in/backend/dmspublic/v1/search), in the
 * shape the site sends: every value an array, highlight markup in titles, an `_explanation` blob, and
 * `missing` listing the query words a row lacks. Like the site, it puts the air quality dataset first
 * whatever the query (but not for the word "nothingatall"). A query with the word "searchdown" always
 * fails with 503; "searchflaky" fails once.
 */
export const AQI = "3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69";
export const RAINFALL = "8e0bd482-4aba-4d99-9cb9-ff124f6f1c2f";
const CATALOG = [
  { uuid: AQI, title: "Real time Air Quality Index from various locations", org: ["Central Pollution Control Board", "Ministry of Environment, Forest and Climate Change"], api: "1", hv: true },
  { uuid: "aaaaaaaa-0000-4000-8000-000000000c91", title: "Consumer Price Index (CPI) for Rural, Urban and Combined", org: ["National Statistics Office", "Ministry of Statistics and Programme Implementation"], api: "1" },
  { uuid: "aaaaaaaa-0000-4000-8000-000000000c92", title: "Consumer Price Index for Agricultural Labourers", org: ["Labour Bureau", "Ministry of Labour and Employment"], api: "1" },
  { uuid: "aaaaaaaa-0000-4000-8000-0000000f11e0", title: "Price of Rice &amp; Wheat in Delhi", org: ["Government of NCT of Delhi"], api: "0", file: "https://www.data.gov.in/files/rice-wheat.csv", state: true },
  { uuid: "aaaaaaaa-0000-4000-8000-0000000ba1e0", title: "District-wise Rainfall 2023", org: ["India Meteorological Department", "Ministry of Earth Sciences"], api: "1" },
  { uuid: RAINFALL, title: "Sub Divisional Monthly Rainfall from 1901 to 2017", org: ["India Meteorological Department", "Ministry of Earth Sciences"], api: "1", hv: true },
];
const catWords = (s: string) => s.toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);

export function fakeCatalog(url: URL, calls: { failed: Record<string, number> }): Response {
  const query = url.searchParams.get("query") ?? "";
  const q = catWords(query);
  if (q.includes("searchdown")) return new Response("<html>503</html>", { status: 503 });
  if (query === "searchflaky" && (calls.failed[query] = (calls.failed[query] ?? 0) + 1) === 1) return new Response("busy", { status: 502 });
  const apiOnly = url.searchParams.get("filters[is_api_available]") === "1";
  const matched = CATALOG.filter((c) => ((c.uuid === AQI && !q.includes("nothingatall")) || q.some((w) => catWords(c.title).includes(w))) && (!apiOnly || c.api === "1"));
  const limit = Number(url.searchParams.get("limit") ?? 10);
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const rows = matched.slice(offset, offset + limit).map((c) => {
    const words = catWords(c.title);
    return {
      uuid: [c.uuid],
      title: [c.title.replace(new RegExp(`\\b(${q.join("|") || "x^"})\\b`, "gi"), "<b>$1</b>")],
      ...(c.state ? { catalog_resource_state: c.org } : { catalog_resource_ministry: [...c.org].reverse() }),
      sector: ["All"],
      changed: [1765000000],
      data_time_period_from: [978307200],
      data_time_period_to: [1703980800],
      is_api_available: [c.api],
      node_alias: [`/resource/${c.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`],
      ...(c.file ? { datafile: [c.file] } : {}),
      ...(c.hv ? { field_high_value_dataset: [true] } : {}),
      missing: q.filter((w) => !words.includes(w)),
      _explanation: { value: 1.5, description: "sum of:", details: [] },
    };
  });
  return Response.json({ total: matched.length, data: { rows } });
}

export interface FakeStats {
  calls: number;
  byResource: Record<string, number>;
  userAgents: string[];
  keysSeen: string[];
  /** Each request's resource and query string, with the key's value masked. */
  queries: { id: string; params: string }[];
  /** Query strings sent to the catalogue search. */
  searches: string[];
}

const FIELDS = [
  { id: "state", name: "State", type: "keyword" },
  { id: "commodity", name: "Commodity", type: "keyword" },
  { id: "arrival_date", name: "Arrival_Date", type: "date" },
  { id: "modal_price", name: "Modal_Price", type: "double" },
];

const ROWS = [
  { state: "Punjab", commodity: "Wheat", arrival_date: "07/12/2026", modal_price: "2400" },
  { state: "Punjab", commodity: "Apple", arrival_date: "07/12/2026", modal_price: "9000" },
  { state: "Punjab", commodity: "Onion", arrival_date: "07/12/2026", modal_price: "1800" },
  { state: "Kerala", commodity: "Banana", arrival_date: "07/12/2026", modal_price: "3000" },
];

const esError = (reason: string) =>
  JSON.stringify({ error: { root_cause: [{ type: "illegal_argument_exception", reason }], type: "search_phase_execution_exception" } });

export function createFakeUpstream(expectedKey: string, delayMs = 0) {
  const stats: FakeStats = { calls: 0, byResource: {}, userAgents: [], keysSeen: [], queries: [], searches: [] };
  const catalogCalls = { failed: {} as Record<string, number> };
  let flakyCount = 0;
  let edgeCount = 0;
  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    if (url.hostname === "www.data.gov.in" && url.pathname === "/backend/dmspublic/v1/search") {
      stats.searches.push(url.search);
      return fakeCatalog(url, catalogCalls);
    }
    stats.calls++;
    stats.userAgents.push(headers.get("User-Agent") ?? "");
    stats.keysSeen.push(url.searchParams.get("api-key") ?? "");
    const id = url.pathname.replace("/resource/", "");
    stats.byResource[id] = (stats.byResource[id] ?? 0) + 1;
    const withoutKey = new URLSearchParams([...url.searchParams].map(([k, v]) => [k, k === "api-key" ? "KEY" : v]));
    stats.queries.push({ id, params: withoutKey.toString() });
    if (url.hostname !== "api.data.gov.in") return new Response("wrong host", { status: 500 });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (id === SLOW) {
      await new Promise((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    }
    if (url.searchParams.get("api-key") !== expectedKey) return new Response("Forbidden", { status: 403 });
    if (id === FLAKY && flakyCount++ === 0) return new Response("upstream down", { status: 503 });
    if (id === EDGE_FLAKY && edgeCount++ < 2) return new Response("error code: 521", { status: 521 });
    if (id === EDGE_DOWN) return new Response("error code: 523", { status: 523 });
    if (id === HTML) return new Response("<html>Service Unavailable</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    const limit = Number(url.searchParams.get("limit") ?? 10);
    const offset = Number(url.searchParams.get("offset") ?? 0);

    if (id === BIG) {
      const records = Array.from({ length: limit }, (_, i) => ({ row: offset + i, text: "x".repeat(400) }));
      return Response.json({ title: "Big", total: 5000, count: records.length, offset: String(offset), records, field: [] });
    }
    if (id !== MANDI && id !== HISTORY && id !== CPI && id !== FLAKY && id !== EDGE_FLAKY && id !== MANY && id !== WORDY) {
      return Response.json({ status: "error", message: "Meta not found" });
    }

    const text = new Set(TEXT_FIELDS[id] ?? []);
    let rows: Record<string, unknown>[] = id === MANY ? [...MANY_ROWS] : id === WORDY ? [...WORDY_ROWS] : [...ROWS];
    if (id === HISTORY) rows = [
      { State: "Kerala", Commodity: "Onion", Modal_Price: "100" },
      { State: "Kerala", Commodity: "Onion", Modal_Price: "100" },
      { State: "Kerala", Commodity: "Onion", Modal_Price: "200" },
      { State: "Keralam", Commodity: "Onion", Modal_Price: "900" },
      { State: "Keralam", Commodity: "Rice", Modal_Price: "500" },
    ];
    for (const [k, v] of url.searchParams) {
      const m = /^filters\[(.+)\]$/.exec(k);
      if (!m) continue;
      const field = m[1]!;
      const sub = field.endsWith(".keyword") ? field.slice(0, -8) : undefined;
      if (sub !== undefined) {
        // No such sub-field: Elasticsearch matches nothing, without an error.
        rows = text.has(sub) ? rows.filter((r) => r[sub] === v) : [];
      } else if (text.has(field)) {
        const want = words(v);
        rows = rows.filter((r) => [...words(r[field])].some((w) => want.has(w)));
      } else {
        rows = rows.filter((r) => r[field] === v);
      }
    }
    for (const [k, v] of url.searchParams) {
      const m = /^sort\[(.+)\]$/.exec(k);
      if (!m) continue;
      const field = m[1]!;
      if (text.has(field)) {
        return Response.json({ status: "error", message: esError(`Fielddata is disabled on text fields by default. Set fielddata=true on [${field}] in order to load fielddata in memory`) });
      }
      if (field.endsWith(".keyword") ? !text.has(field.slice(0, -8)) : field === "nosuchfield") {
        return Response.json({ status: "error", message: esError(`No mapping found for [${field}] in order to sort on`) });
      }
      const base = field.replace(/\.keyword$/, "");
      const numeric = base === "modal_price";
      rows.sort((a, b) => {
        const x = a[base] as string;
        const y = b[base] as string;
        const c = numeric ? Number(x) - Number(y) : x < y ? -1 : x > y ? 1 : 0;
        return v === "desc" ? -c : c;
      });
    }
    const fields = url.searchParams.get("fields")?.split(",");
    const page = rows.slice(offset, offset + limit).map((r) =>
      fields ? Object.fromEntries(Object.entries(r).filter(([k]) => fields.includes(k))) : r,
    );
    return Response.json({
      index_name: id,
      title: id === CPI ? "Retail inflation (CPI-C)" : "Current Daily Price of Various Commodities",
      desc: "test",
      org: ["Ministry of Agriculture"],
      sector: ["Agriculture"],
      source: "data.gov.in",
      updated_date: "2026-12-07T05:00:00Z",
      created_date: "2017-01-01T00:00:00Z",
      field: FIELDS,
      total: rows.length,
      count: page.length,
      offset: String(offset),
      limit: String(limit),
      records: page,
    });
  };
  return { fetch: fakeFetch as typeof fetch, stats };
}
