/**
 * Node tests of the shared core, served over the SDK's createMcpHandler (the same HTTP path the
 * Worker uses), with a fake data.gov.in. Run by scripts/run-tests.mjs.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { MemoryCache, TieredCache, type CacheStore, type CachedValue } from "../src/cache.js";
import { KNOWN_DATASETS, createCatalogFetch, datasetGuidance, plainText, queryWords } from "../src/catalog.js";
import { type CallLog, DataGovIn } from "../src/datagov.js";
import { buildServer } from "../src/server.js";
import { loadSkills } from "../src/skills.js";
import { pluginNotice } from "../src/plugin-notice.js";
import { createUpstream } from "../src/upstream.js";
import { HISTORY as HISTORY_ID, AQI, RAINFALL, BIG, CPI, EDGE_DOWN, EDGE_FLAKY, FLAKY, HTML, MANDI, MANY, MANY_ROWS, SLOW, WORDY, createFakeUpstream } from "./fake-upstream.js";

const KEY = "secret-key-abcdef0123456789";

class MapStore implements CacheStore {
  readonly map = new Map<string, CachedValue>();
  async get(k: string) {
    return this.map.get(k);
  }
  async put(k: string, v: CachedValue) {
    this.map.set(k, v);
  }
}

async function setup(opts: { legacy?: boolean; upstreamTimeoutMs?: number; delayMs?: number; notice?: string } = {}) {
  const fake = createFakeUpstream(KEY, opts.delayMs);
  const logs: CallLog[] = [];
  const edge = new MapStore();
  const data = new DataGovIn(
    createUpstream({ apiKey: KEY, fetch: fake.fetch, timeoutMs: opts.upstreamTimeoutMs ?? 5_000, deadlineMs: 8_000 }),
    {
      cache: new TieredCache(new MemoryCache(), 2_000),
      ttl: { meta: 3600, data: 1800 },
      log: (l) => logs.push(l),
      catalog: createCatalogFetch(fake.fetch, { timeoutMs: 2_000, deadlineMs: 6_000 }),
    },
  );
  const skills = await loadSkills();
  const handler = createMcpHandler(() => buildServer(data, { skills, context: { edge, notice: opts.notice } }));
  const transport = new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client(
    { name: "test", version: "0" },
    {
      capabilities: { extensions: { "io.modelcontextprotocol/skills": {} } },
      versionNegotiation: { mode: opts.legacy ? "legacy" : { pin: "2026-07-28" } },
    },
  );
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const out = await client.callTool({ name, arguments: args });
    assert.ok(!JSON.stringify(out).includes(KEY), "key leaked into tool output");
    return out as { isError?: boolean; structuredContent?: Record<string, any>; content: { type: string; text: string }[] };
  };
  return { client, call, fake, logs, edge, handler, data };
}

test("2026-07-28: tools, annotations, output schemas, skill", async () => {
  const { client } = await setup();
  assert.equal(client.getNegotiatedProtocolVersion?.(), "2026-07-28");
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["search_datasets", "resource_meta", "resource_data", "resource_summary", "list_known_datasets"], "deterministic order");
  for (const t of tools) {
    assert.equal(t.annotations?.readOnlyHint, true);
    assert.ok(t.outputSchema, `${t.name} has an outputSchema`);
  }
  const skills = new SkillsClient(client);
  assert.ok(skills.supported);
  const r = await client.readResource({ uri: "skill://indian-economic-data/SKILL.md" });
  assert.ok((r.contents[0] as { text: string }).text.includes("indian-economic-data"));
});

test("tools/list carries a public one-hour cache hint on 2026-07-28", async () => {
  const { handler } = await setup();
  const res = await handler.fetch(
    new Request("http://test.local/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Method": "tools/list",
        "MCP-Protocol-Version": "2026-07-28",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "raw", version: "0" },
          },
        },
      }),
    }),
  );
  const text = await res.text();
  const body = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  assert.equal(body.result.ttlMs, 3_600_000, text.slice(0, 300));
  assert.equal(body.result.cacheScope, "public");
});

test("2025-era clients still work", async () => {
  const { client, call } = await setup({ legacy: true });
  const { tools } = await client.listTools();
  assert.equal(tools.length, 5);
  const out = await call("resource_meta", { resource_id: CPI });
  assert.ok(!out.isError);
});

test("meta is cached: a second call doesn't reach data.gov.in", async () => {
  const { call, fake, logs } = await setup();
  const a = await call("resource_meta", { resource_id: MANDI });
  const b = await call("resource_meta", { resource_id: MANDI.toUpperCase() });
  assert.ok(!a.isError && !b.isError);
  assert.equal(fake.stats.calls, 1);
  assert.deepEqual(logs.map((l) => l.cache), ["miss", "memory"]);
  assert.equal(a.structuredContent!.total, 4);
  assert.ok(Array.isArray(a.structuredContent!.field));
  assert.match(a.structuredContent!.retrieved_at, /^\d{4}-\d\d-\d\dT/);
});

test("edge cache (L2) serves a fresh isolate", async () => {
  const fake = createFakeUpstream(KEY);
  const edge = new MapStore();
  const mk = () => new DataGovIn(createUpstream({ apiKey: KEY, fetch: fake.fetch }));
  await mk().records({ resource_id: MANDI, limit: 2, offset: 0 }, { edge });
  const logs: CallLog[] = [];
  const second = new DataGovIn(createUpstream({ apiKey: KEY, fetch: fake.fetch }), { log: (l) => logs.push(l) });
  await second.records({ resource_id: MANDI, limit: 2, offset: 0 }, { edge });
  assert.equal(fake.stats.calls, 1);
  assert.equal(logs[0]!.cache, "edge");
  for (const k of edge.map.keys()) assert.ok(!k.includes(KEY), "key in a cache key");
  for (const v of edge.map.values()) assert.ok(!JSON.stringify(v).includes(KEY), "key in a cached value");
});

test("concurrent identical calls share one upstream request", async () => {
  const { call, fake } = await setup({ delayMs: 150 });
  const args = { resource_id: MANDI, limit: 2, filters: { state: "Punjab" }, fields: ["commodity", "modal_price"] };
  const outs = await Promise.all([call("resource_data", args), call("resource_data", args), call("resource_data", args)]);
  assert.ok(outs.every((o) => !o.isError));
  assert.equal(fake.stats.calls, 2, "one field check for state, one page");
});

test("filters, fields, numeric sort, numbers and next_offset", async () => {
  const { call, fake } = await setup();
  const out = await call("resource_data", {
    resource_id: MANDI,
    limit: 2,
    filters: { state: "Punjab" },
    fields: ["commodity", "modal_price"],
    sort: { modal_price: "desc" },
  });
  const s = out.structuredContent!;
  assert.deepEqual(s.columns, ["commodity", "modal_price"], "columns follow the fields asked for");
  assert.deepEqual(s.rows, [["Apple", "9000"], ["Wheat", "2400"]]);
  assert.equal(s.records, undefined);
  assert.equal(s.total, 3);
  assert.equal(s.offset, 0);
  assert.equal(s.next_offset, 2);
  assert.deepEqual(s.coverage, { matching_records: 3, records_read: 2, complete: false });
  assert.ok(fake.stats.userAgents.every((ua) => ua.startsWith("data-gov-in-mcp/")));
});

test("text-field sort falls back to .keyword, and remembers it", async () => {
  const { call, fake } = await setup();
  const first = await call("resource_data", { resource_id: MANDI, limit: 3, filters: { state: "Punjab" }, sort: { commodity: "asc" } });
  assert.ok(!first.isError);
  const col = first.structuredContent!.columns.indexOf("commodity");
  assert.deepEqual(first.structuredContent!.rows.map((r: any) => r[col]), ["Apple", "Onion", "Wheat"]);
  assert.match(first.structuredContent!.note, /sorted alphabetically/);
  assert.equal(fake.stats.calls, 3, "field check for the state filter, the refused sort, the .keyword sort");
  const second = await call("resource_data", { resource_id: MANDI, limit: 2, filters: { state: "Punjab" }, sort: { commodity: "desc" } });
  assert.ok(!second.isError);
  assert.match(second.structuredContent!.note, /sorted alphabetically/);
  assert.equal(fake.stats.calls, 4, "second sort goes straight to .keyword");
});

test("bad input is refused before any request", async () => {
  const { call, fake } = await setup();
  assert.ok((await call("resource_data", { resource_id: "bad" })).isError);
  assert.ok((await call("resource_data", { resource_id: MANDI, filters: { "a]b": "x" } })).isError);
  const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}`, "x"]));
  assert.ok((await call("resource_data", { resource_id: MANDI, filters: many })).isError);
  assert.ok((await call("resource_data", { resource_id: MANDI, sort: { a: "asc", b: "asc", c: "asc", d: "asc" } })).isError);
  assert.equal(fake.stats.calls, 0);
});

test("large results are trimmed to the budget and paged", async () => {
  const { call } = await setup();
  const out = await call("resource_data", { resource_id: BIG, limit: 1000 });
  const s = out.structuredContent!;
  assert.ok(!out.isError);
  assert.ok(s.count < 1000 && s.count > 100, `count ${s.count}`);
  assert.equal(s.next_offset, s.count);
  assert.match(s.note, /trimmed/);
  assert.ok(out.content[0]!.text.length <= 50_000, `text ${out.content[0]!.text.length}`);
});

test('format "records" returns one object per record, as before', async () => {
  const { call, fake } = await setup();
  const args = { resource_id: MANDI, limit: 2, filters: { state: "Punjab" }, fields: ["commodity", "modal_price"], sort: { modal_price: "desc" } };
  const rows = await call("resource_data", args);
  const records = await call("resource_data", { ...args, format: "records" });
  assert.deepEqual(records.structuredContent!.records, [
    { commodity: "Apple", modal_price: "9000" },
    { commodity: "Wheat", modal_price: "2400" },
  ]);
  assert.equal(records.structuredContent!.rows, undefined);
  assert.equal(fake.stats.calls, 2, "a field check, then one cached page for both formats");
  assert.ok(rows.content[0]!.text.length < records.content[0]!.text.length);
});

test("compact rows are about half the size of records", async () => {
  const { call } = await setup();
  const args = { resource_id: MANY, limit: 1000, fields: ["State", "Commodity", "Arrival_Date", "Modal_Price"] };
  const rows = await call("resource_data", args);
  const records = await call("resource_data", { ...args, format: "records" });
  assert.equal(rows.structuredContent!.count, 1000, "1000 four-field rows fit in one answer");
  assert.ok(records.structuredContent!.count < 1000, "the same page as objects is over the budget and trimmed");
  const perRow = rows.content[0]!.text.length / rows.structuredContent!.count;
  const perRecord = records.content[0]!.text.length / records.structuredContent!.count;
  assert.ok(perRow < perRecord * 0.65, `${perRow.toFixed(0)} vs ${perRecord.toFixed(0)} characters a record`);
});

test("errors are short, clear and never carry the key", async () => {
  const { call } = await setup({ upstreamTimeoutMs: 300 });
  const unknownSort = await call("resource_data", { resource_id: MANDI, limit: 1, sort: { nosuchfield: "asc" } });
  assert.ok(unknownSort.isError);
  assert.ok(unknownSort.content[0]!.text.length < 400 && !unknownSort.content[0]!.text.includes("root_cause"));
  const notFound = await call("resource_meta", { resource_id: "11111111-1111-4111-8111-111111111111" });
  assert.equal(notFound.content[0]!.text, "data.gov.in error: Meta not found");
  const html = await call("resource_meta", { resource_id: HTML });
  assert.match(html.content[0]!.text, /isn't JSON/);
  const slow = await call("resource_meta", { resource_id: SLOW });
  assert.match(slow.content[0]!.text, /timed out/);
});

test("Cloudflare 521/523 are retried, and a lasting one says what to do", async () => {
  const { call, fake, logs } = await setup();
  const ok = await call("resource_meta", { resource_id: EDGE_FLAKY });
  assert.ok(!ok.isError, JSON.stringify(ok).slice(0, 300));
  assert.equal(fake.stats.byResource[EDGE_FLAKY], 3, "two 521s, then success");

  const down = await call("resource_meta", { resource_id: EDGE_DOWN });
  assert.ok(down.isError);
  const msg = down.content[0]!.text;
  assert.match(msg, /Couldn't reach data\.gov\.in from the server \(HTTP 523/);
  assert.match(msg, /repeat the call/);
  assert.match(msg, /change it slightly/);
  assert.match(msg, /tried 3 times/);
  assert.equal(fake.stats.byResource[EDGE_DOWN], 3);
  // Each retry is the same request with its parameters in another order, so a different URL.
  const tries = fake.stats.queries.filter((q) => q.id === EDGE_DOWN).map((q) => q.params);
  assert.equal(new Set(tries).size, 3, "three different URLs");
  assert.equal(new Set(tries.map((t) => t.split("&").sort().join("&"))).size, 1, "the same parameters");
  const failure = logs.find((l) => !l.ok)!;
  assert.equal(failure.status, 523);
  assert.equal(failure.attempts, 3);
});

test("a 503 is retried; a wrong key is not", async () => {
  const { call, fake } = await setup();
  const flaky = await call("resource_meta", { resource_id: FLAKY });
  assert.ok(!flaky.isError);
  assert.equal(fake.stats.byResource[FLAKY], 2);

  const wrong = createFakeUpstream("another-key");
  const data = new DataGovIn(createUpstream({ apiKey: KEY, fetch: wrong.fetch }));
  await assert.rejects(data.meta(CPI), /refused the API key/);
  assert.equal(wrong.stats.calls, 1);
});

test("no-match filter explains itself", async () => {
  const { call } = await setup();
  const out = await call("resource_data", { resource_id: MANDI, filters: { state: "Atlantis" } });
  assert.equal(out.structuredContent!.total, 0);
  assert.match(out.structuredContent!.note, /No records matched \{"state":"Atlantis"\}/);
  assert.match(out.structuredContent!.note, /didn't report/);
});

test("filters match whole values, not shared words", async () => {
  const { call, fake } = await setup();
  const potato = await call("resource_data", { resource_id: WORDY, filters: { state: "Uttar Pradesh", commodity: "Potato" }, fields: ["state", "commodity"] });
  assert.ok(!potato.isError, JSON.stringify(potato).slice(0, 300));
  assert.equal(potato.structuredContent!.total, 1, "not Madhya Pradesh, not Sweet Potato");
  assert.deepEqual(potato.structuredContent!.rows, [["Uttar Pradesh", "Potato"]]);
  const sent = fake.stats.queries.filter((q) => q.id === WORDY).at(-1)!.params;
  assert.match(sent, /filters%5Bstate\.keyword%5D=Uttar\+Pradesh/);
  assert.match(sent, /filters%5Bcommodity\.keyword%5D=Potato/);
  assert.equal(fake.stats.byResource[WORDY], 3, "a check per filter field, then the page");

  const onion = await call("resource_data", { resource_id: WORDY, filters: { commodity: "Onion" }, fields: ["state"] });
  assert.equal(onion.structuredContent!.total, 3, "not Onion Green");
  assert.equal(fake.stats.byResource[WORDY], 4, "the field check is remembered");

  // A field known to have a .keyword sub-field sorts on it straight away.
  const sortedOut = await call("resource_data", { resource_id: WORDY, filters: { commodity: "Onion" }, fields: ["state"], sort: { state: "asc" } });
  assert.deepEqual(sortedOut.structuredContent!.rows, [["Madhya Pradesh"], ["Maharashtra"], ["Uttar Pradesh"]]);
  assert.match(sortedOut.structuredContent!.note, /sorted alphabetically/);
  assert.equal(fake.stats.byResource[WORDY], 5);

  const summary = await call("resource_summary", { resource_id: WORDY, value_field: "modal_price", group_by: ["state"], filters: { commodity: "Onion" } });
  assert.deepEqual(summary.structuredContent!.rows.map((r: any[]) => r[0]), ["Madhya Pradesh", "Maharashtra", "Uttar Pradesh"], "no Tamil Nadu Onion Green");
});

test("no exact match: the note offers the stored values that share words", async () => {
  const { call } = await setup();
  const nasik = await call("resource_data", { resource_id: WORDY, filters: { market: "APMC Nasik", commodity: "Onion" } });
  assert.equal(nasik.structuredContent!.total, 0);
  const note = nasik.structuredContent!.note as string;
  assert.match(note, /Filters match whole values/);
  assert.match(note, /market: "APMC Nasik "/, "the stored value, trailing space and all");

  const lower = await call("resource_summary", { resource_id: WORDY, value_field: "modal_price", filters: { state: "uttar pradesh" } });
  assert.equal(lower.structuredContent!.total, 0);
  assert.match(lower.structuredContent!.note, /state: "Uttar Pradesh", "Madhya Pradesh"/, "the same value in another case comes first");

  const none = await call("resource_data", { resource_id: WORDY, filters: { state: "Atlantis" } });
  assert.match(none.structuredContent!.note, /Check the field ids/);
});

/** Reference statistics for the MANY rows, computed independently of the server code. */
function expected(rows: typeof MANY_ROWS, min?: number) {
  const byState = new Map<string, number[]>();
  for (const r of rows) {
    const v = r.Modal_Price === "" ? NaN : Number(r.Modal_Price);
    if (Number.isNaN(v) || (min !== undefined && v < min)) continue;
    const k = r.State.trim();
    byState.set(k, [...(byState.get(k) ?? []), v]);
  }
  const median = (xs: number[]) => {
    const v = [...xs].sort((a, b) => a - b);
    const m = v.length / 2;
    return v.length % 2 ? v[Math.floor(m)]! : (v[m - 1]! + v[m]!) / 2;
  };
  return new Map([...byState].map(([k, v]) => [k, { count: v.length, median: median(v), min: Math.min(...v), max: Math.max(...v) }]));
}

test("resource_summary: grouped statistics over every page, in one call", async () => {
  const { call, fake, logs } = await setup();
  const out = await call("resource_summary", {
    resource_id: MANY,
    value_field: "Modal_Price",
    group_by: ["State"],
    filters: { Commodity: "Onion" },
    min_value: 100,
  });
  assert.ok(!out.isError, JSON.stringify(out).slice(0, 400));
  const s = out.structuredContent!;
  assert.equal(s.total, 2500);
  assert.equal(s.rows_read, 2500, "read all three pages");
  assert.equal(fake.stats.byResource[MANY], 4, "a field check (Commodity is a true keyword field), then three pages");
  assert.deepEqual(s.columns, ["State", "count", "min", "p25", "median", "p75", "max", "mean"]);
  assert.deepEqual(s.rows.map((r: any[]) => r[0]), ["Kerala", "Maharashtra", "Punjab"], "trailing spaces merged, sorted");
  const want = expected(MANY_ROWS, 100);
  for (const r of s.rows) {
    const w = want.get(r[0])!;
    assert.equal(r[1], w.count, `${r[0]} count`);
    assert.equal(r[2], w.min, `${r[0]} min`);
    assert.equal(r[4], w.median, `${r[0]} median`);
    assert.equal(r[6], w.max, `${r[0]} max`);
  }
  assert.equal(s.overall.count, [...want.values()].reduce((a, w) => a + w.count, 0));
  assert.deepEqual(s.coverage, { matching_records: 2500, records_read: 2500, complete: true,
    excluded_values: 2500 - s.overall.count, groups_omitted: 0 });
  assert.match(s.note, /had no number/);
  assert.match(s.note, /outside the min_value\/max_value range/);
  assert.ok(out.content[0]!.text.length < 2_000, "a small answer");
  assert.equal(logs.at(-1)!.tool, "resource_summary");

  // The same question again is served from the cache.
  await call("resource_summary", { resource_id: MANY, value_field: "Modal_Price", group_by: ["State"], filters: { Commodity: "Onion" }, min_value: 100 });
  assert.equal(fake.stats.byResource[MANY], 4);
});

test("resource_summary: overall only, max_rows, and no matches", async () => {
  const { call } = await setup();
  const overall = await call("resource_summary", { resource_id: MANY, value_field: "Modal_Price" });
  assert.equal(overall.structuredContent!.rows, undefined);
  assert.ok(overall.structuredContent!.overall.count > 2000);

  const capped = await call("resource_summary", { resource_id: MANY, value_field: "Modal_Price", max_rows: 1500 });
  assert.equal(capped.structuredContent!.rows_read, 1500);
  assert.equal(capped.structuredContent!.coverage.complete, false);
  assert.match(capped.structuredContent!.note, /cover 1500 of the 2500 matching records/);

  const none = await call("resource_summary", { resource_id: MANY, value_field: "Modal_Price", group_by: ["State"], filters: { State: "Atlantis" } });
  assert.equal(none.structuredContent!.total, 0);
  assert.equal(none.structuredContent!.overall, null);
  assert.match(none.structuredContent!.note, /No records matched/);

  const bad = await call("resource_summary", { resource_id: MANY, value_field: "Modal_Price", group_by: ["a", "b", "c", "d"] });
  assert.ok(bad.isError, "at most 3 group_by fields");
});

test("memory cache evicts by count and bytes", async () => {
  const m = new MemoryCache(3, 1_000_000);
  for (let i = 0; i < 5; i++) await m.put(`k${i}`, { data: { i }, fetchedAt: 0 }, 60);
  assert.equal(m.size, 3);
  assert.equal(m.getSync("k0"), undefined);
  assert.ok(m.getSync("k4"));
});

test("users with different keys share cached public data, and each key is used for its own misses", async () => {
  const fakeA = createFakeUpstream("key-a-0123456789");
  const cache = new TieredCache(new MemoryCache());
  const textFields = new Map<string, Set<string>>();
  const a = new DataGovIn(createUpstream({ apiKey: "key-a-0123456789", fetch: fakeA.fetch }), { cache, textFields });
  const b = new DataGovIn(createUpstream({ apiKey: "key-b-0123456789", fetch: fakeA.fetch }), { cache, textFields });
  await a.meta(CPI);
  await b.meta(CPI); // served from the shared cache
  assert.equal(fakeA.stats.calls, 1);
  await assert.rejects(b.meta(MANDI), /refused the API key/); // b's own key goes upstream on a miss
  assert.deepEqual(fakeA.stats.keysSeen, ["key-a-0123456789", "key-b-0123456789"]);
});

test("checkApiKey: valid, refused, unknown", async () => {
  const { checkApiKey } = await import("../src/upstream.js");
  const fake = createFakeUpstream("good-key-0123456789");
  assert.equal(await checkApiKey("good-key-0123456789", fake.fetch), "valid");
  assert.equal(await checkApiKey("bad-key-0123456789", fake.fetch), "refused");
  const down = (async () => { throw new TypeError("network"); }) as unknown as typeof fetch;
  assert.equal(await checkApiKey("good-key-0123456789", down), "unknown");
});

// ---- 3.3.0: finding datasets, sample records, plugin update notice ----

type Hit = { resource_id: string; title: string; publisher?: string; api: boolean; page?: string; file?: string; known?: string; period?: string; updated?: string };

test("search_datasets: every word first, known datasets pinned, markup and site noise removed", async () => {
  const { call, fake, logs } = await setup();
  const out = await call("search_datasets", { query: "consumer price index" });
  assert.ok(!out.isError, out.content[0]?.text);
  const s = out.structuredContent!;
  const ids = (s.datasets as Hit[]).map((d) => d.resource_id);
  assert.equal(ids[0], "352b3616-9d3d-42e5-80af-7d21a2a53fab", "the known CPI dataset comes first");
  assert.deepEqual(ids.slice(1, 3), ["aaaaaaaa-0000-4000-8000-000000000c91", "aaaaaaaa-0000-4000-8000-000000000c92"]);
  assert.equal(ids.at(-1), AQI, "the site's pinned air quality dataset, lacking two of the words, goes last");
  const cpi = (s.datasets as Hit[])[1]!;
  assert.equal(cpi.title, "Consumer Price Index (CPI) for Rural, Urban and Combined");
  assert.equal(cpi.publisher, "National Statistics Office, Ministry of Statistics and Programme Implementation");
  assert.equal(cpi.period, "2001-01-01 to 2023-12-31");
  assert.equal(cpi.catalog_updated_at, cpi.updated);
  assert.equal(cpi.updated, "2025-12-06");
  assert.equal(cpi.api, true);
  assert.match(cpi.page!, /^https:\/\/www\.data\.gov\.in\/resource\//);
  assert.ok((s.datasets as Hit[])[0]!.known, "known datasets carry their note");
  const text = out.content[0]!.text;
  assert.ok(!/<b>|_explanation|"missing"/.test(text), "no highlight markup or site internals");
  assert.equal(fake.stats.calls, 0, "no api.data.gov.in request, so no quota used");
  assert.match(fake.stats.searches[0]!, /filters%5Bis_api_available%5D=1/, "API datasets only by default");
  assert.equal(logs.at(-1)!.tool, "search_datasets");
});

test("search_datasets: rows matching none of the words are dropped; file-only datasets on request", async () => {
  const { call } = await setup();
  const rain = await call("search_datasets", { query: "rainfall" });
  const ids = (rain.structuredContent!.datasets as Hit[]).map((d) => d.resource_id);
  assert.equal(ids[0], RAINFALL, "known rainfall dataset first");
  assert.ok(!ids.includes(AQI), "the pinned air quality dataset matches no word, so it is dropped");
  const files = await call("search_datasets", { query: "rice price delhi", api_only: false });
  const rice = (files.structuredContent!.datasets as Hit[]).find((d) => !d.api)!;
  assert.equal(rice.title, "Price of Rice & Wheat in Delhi", "entities decoded");
  assert.equal(rice.file, "https://www.data.gov.in/files/rice-wheat.csv");
  assert.equal(rice.publisher, "Government of NCT of Delhi");
});

test("search_datasets: cached across spellings of the same words; empty and weak results explain themselves", async () => {
  const { call, fake } = await setup();
  await call("search_datasets", { query: "district rainfall" });
  await call("search_datasets", { query: "  District   RAINFALL " });
  assert.equal(fake.stats.searches.length, 1);
  const none = await call("search_datasets", { query: "nothingatall" });
  assert.equal(none.structuredContent!.count, 0);
  assert.match(none.structuredContent!.note, /No dataset with an API matched/);
  const weak = await call("search_datasets", { query: "zzzz" });
  assert.equal(weak.structuredContent!.datasets[0].resource_id, AQI);
  assert.match(weak.structuredContent!.note, /None of these datasets contain your words/);
});

test("search_datasets: one retry, then a clear error; known datasets still answer when the search is down", async () => {
  const { call, fake } = await setup();
  const flaky = await call("search_datasets", { query: "searchflaky" });
  assert.ok(!flaky.isError, flaky.content[0]?.text);
  assert.equal(fake.stats.searches.length, 2, "retried once");
  const down = await call("search_datasets", { query: "searchdown" });
  assert.ok(down.isError);
  assert.match(down.content[0]!.text, /dataset search answered HTTP 503.*Search again in a minute.*api\.data\.gov\.in\/resource/);
  const known = await call("search_datasets", { query: "rainfall searchdown" });
  assert.ok(!known.isError);
  assert.equal(known.structuredContent!.datasets[0].resource_id, RAINFALL);
  assert.match(known.structuredContent!.note, /HTTP 503.*knows well/);
  const bad = await call("search_datasets", { query: "x" });
  assert.ok(bad.isError, "a one-letter query is refused");
});

test("catalog helpers: words, markup, known list", () => {
  assert.deepEqual(queryWords("PM2.5 levels, Delhi!"), ["pm2.5", "levels", "delhi"]);
  assert.equal(plainText("Onion &amp; <b>Potato</b>  prices &#039;23"), "Onion & Potato prices '23");
  const ids = KNOWN_DATASETS.map((d) => d.resource_id);
  assert.equal(new Set(ids).size, ids.length, "no duplicates");
  for (const d of KNOWN_DATASETS) assert.match(d.resource_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("resource_meta includes one sample record, with long text cut", async () => {
  const { call } = await setup();
  const mandi = await call("resource_meta", { resource_id: MANDI });
  assert.deepEqual(mandi.structuredContent!.sample_record, { state: "Punjab", commodity: "Wheat", arrival_date: "07/12/2026", modal_price: "2400" });
  const big = await call("resource_meta", { resource_id: BIG });
  assert.equal(big.structuredContent!.sample_record.text.length, 121);
});

test("the known datasets are readable as a resource", async () => {
  const { client } = await setup();
  const { resources } = await client.listResources();
  assert.ok(resources.some((r) => r.uri === "data-gov-in://datasets/known"));
  const r = await client.readResource({ uri: "data-gov-in://datasets/known" });
  const text = (r.contents[0] as { text: string }).text;
  for (const d of KNOWN_DATASETS) assert.ok(text.includes(d.resource_id));
});

test("a plugin notice rides on search and meta results only", async () => {
  const { call } = await setup({ notice: "Update the plugin." });
  assert.equal((await call("search_datasets", { query: "rainfall" })).structuredContent!.notice, "Update the plugin.");
  assert.equal((await call("resource_meta", { resource_id: MANDI })).structuredContent!.notice, "Update the plugin.");
  assert.equal((await call("resource_data", { resource_id: MANDI, limit: 1 })).structuredContent!.notice, undefined);
  const plain = await setup();
  assert.equal((await plain.call("resource_meta", { resource_id: MANDI })).structuredContent!.notice, undefined);
});

test("pluginNotice: only for the plugin, only when a minor version or more behind", () => {
  const h = (o: Record<string, string>) => new Headers(o);
  assert.equal(pluginNotice(h({}), "3.3.0"), undefined, "a claude.ai connector: no plugin, no notice");
  assert.match(pluginNotice(h({ "X-Data-Gov-In-Skills": "off" }), "3.3.0")!, /older than 3\.3\.0.*claude plugin update data-gov-in@data-gov-in-hosted/);
  assert.equal(pluginNotice(h({ "X-Data-Gov-In-Skills": "off", "X-Data-Gov-In-Plugin": "3.3.0" }), "3.3.4"), undefined, "patch releases don't nag");
  assert.match(pluginNotice(h({ "X-Data-Gov-In-Plugin": "3.3.2" }), "3.4.0")!, /version 3\.3\.2 and the server is 3\.4\.0/);
  assert.equal(pluginNotice(h({ "X-Data-Gov-In-Plugin": "3.5.0" }), "3.4.0"), undefined, "a newer plugin is fine");
  assert.equal(pluginNotice(h({ "X-Data-Gov-In-Plugin": "garbage" }), "3.4.0"), undefined);
});

test("dataset guidance covers the catalogue and distinguishes today's mandi from history", () => {
  for (const d of KNOWN_DATASETS) assert.ok(datasetGuidance(d.resource_id)?.notes, d.title);
  const current = datasetGuidance(MANDI)!;
  assert.deepEqual(current.recommended_grouping, ["state", "variety"]);
  assert.match(current.warnings!.join(" "), /Keralam/);
  assert.match(current.warnings!.join(" "), /per kg/);
  const history = datasetGuidance(current.related_datasets![0]!.resource_id)!;
  assert.deepEqual(history.recommended_grouping, ["State", "Variety"]);
  assert.match(history.notes, /alphabetical/);
  assert.match(datasetGuidance(CPI)!.notes, /2022-23.*MoSPI/);
  assert.equal(datasetGuidance(MANY), undefined);
});

test("citations use the original response and never include a key or query", async () => {
  const { call, fake } = await setup();
  for (const name of ["resource_meta", "resource_data", "resource_summary"]) {
    const result = await call(name, { resource_id: MANDI, ...(name === "resource_summary" ? { value_field: "modal_price" } : {}) });
    const s = result.structuredContent!;
    assert.deepEqual(s.citation, {
      resource_id: MANDI, title: s.title, publisher: "Ministry of Agriculture, Directorate of Marketing and Inspection (DMI)",
      publisher_hierarchy: ["Ministry of Agriculture", "Directorate of Marketing and Inspection (DMI)"],
      publisher_source: "resource_and_registry", registry_agency: "Directorate of Marketing and Inspection (DMI)",
      reporting_period: { description: "Current reporting day only" },
      resource_updated_at: "2026-12-07T05:00:00Z",
      updated_date: "2026-12-07T05:00:00Z", retrieved_at: s.retrieved_at,
      source_url: `https://api.data.gov.in/resource/${MANDI}`,
    });
    assert.deepEqual(JSON.parse(result.content[0]!.text), s);
  }
  assert.equal(fake.stats.calls, 3);
});

test("unknown totals and absent publication dates are not inferred", async () => {
  const data = new DataGovIn(async () => ({ records: [{ value: "10" }] }));
  const page = await data.records({ resource_id: MANY, offset: 0, limit: 10 });
  assert.deepEqual(page.coverage, { matching_records: null, records_read: 1, complete: null });
  assert.equal(JSON.parse(JSON.stringify(page.citation)).updated_date, undefined);
  const summary = await data.summary({ resource_id: MANY, value_field: "value" });
  assert.equal((summary.coverage as { complete: unknown }).complete, null);
});

test("registry works offline, preserves verified IDs and separates the two mandi schemas", async () => {
  const { call, fake } = await setup();
  const result = await call("list_known_datasets", {});
  assert.ok(!result.isError);
  const { datasets, count } = result.structuredContent!;
  assert.equal(count, KNOWN_DATASETS.length);
  assert.deepEqual(datasets.map((d: any) => d.resource_id), KNOWN_DATASETS.map(d => d.resource_id));
  assert.equal(fake.stats.calls, 0);
  const [today, history] = datasets;
  assert.doesNotMatch(today.guidance.warnings.join(" "), /Arrival_Date|Commodity/);
  assert.match(history.guidance.warnings.join(" "), /Arrival_Date/);
  assert.match(history.guidance.warnings.join(" "), /`Variety`/);
  assert.ok(datasets.every((d: any) => d.guidance.reporting_period));
  assert.equal(datasets.find((d: any) => d.resource_id === RAINFALL).guidance.units, "mm");
});

test("zero matches suggest known aliases without rewriting the query or affecting other datasets", async () => {
  const data = new DataGovIn(async () => ({ total: 0, records: [] }));
  const q = { resource_id: MANDI, filters: { state: "Kerala" }, limit: 1, offset: 0 };
  for (const out of [await data.records(q), await data.summary({ ...q, value_field: "modal_price" })]) {
    assert.equal(out.total, 0);
    assert.deepEqual(out.suggestions, [{ field: "state", requested: "Kerala", suggested: "Keralam", reason: "Known mandi dataset spelling" }]);
    assert.match(String(out.note), /Keralam/);
  }
  assert.deepEqual((await data.records({ ...q, resource_id: CPI })).suggestions, []);
  assert.equal(q.filters.state, "Kerala");
  const { call } = await setup();
  const hit = await call("resource_data", q);
  assert.ok(hit.structuredContent!.total > 0, "the fixture really stores Kerala");
  assert.deepEqual(hit.structuredContent!.suggestions, []);
});

test("partial summaries distinguish user, server and upstream limits", async () => {
  const { call } = await setup();
  const truncated = (await call("resource_summary", { resource_id: MANY, value_field: "Modal_Price", max_rows: 5 })).structuredContent!;
  assert.equal(truncated.coverage.reason, "user_limit");
  assert.equal(truncated.coverage.recommended_max_rows, 2500);
  assert.match(truncated.note, /Raise max_rows/);
  assert.doesNotMatch(truncated.note, /one date/);
  assert.equal(truncated.methodology.excel_equivalent, "QUARTILE.INC");
  const args = { resource_id: MANY, value_field: "v" };
  const data = new DataGovIn(async (_, params) => ({ total: 12000, records: Array(Number(params.limit)).fill({ v: 1 }) }));
  const capped = await data.summary(args);
  assert.equal((capped.coverage as any).reason, "server_limit");
  assert.match(String(capped.note), /partition/);
  const short = await new DataGovIn(async () => ({ total: 50, records: [] })).summary(args);
  assert.equal((short.coverage as any).reason, "upstream_shortfall");
  const page = await call("resource_data", { resource_id: BIG, limit: 1000 });
  assert.equal(page.structuredContent!.coverage.reason, "output_limit");
});

test("resource dates, reporting periods and full publisher hierarchy stay distinct", async () => {
  const org = ["Ministry", "IMD", "IMD, Pune"];
  const data = new DataGovIn(async () => ({ org, updated_date: "2019-05-09" }));
  const meta = await data.meta(RAINFALL);
  assert.deepEqual(meta.reporting_period, { start: "1901", end: "2017" });
  assert.equal(meta.resource_updated_at, "2019-05-09");
  assert.deepEqual((meta.citation as any).publisher_hierarchy, org);
  assert.equal((meta.citation as any).publisher, "Ministry, IMD, Pune");
});


test("historical exact filters warn on hits and suggest either spelling on misses", async () => {
  for (const State of ["Kerala", "Keralam"]) {
    const q = { resource_id: HISTORY_ID, filters: { State }, offset: 0, limit: 1 };
    const hit = new DataGovIn(async () => ({ total: 1, records: [{ State }] }));
    assert.match(String((await hit.records(q)).note), /overlap/);
    const none = new DataGovIn(async () => ({ total: 0, records: [] }));
    const out = await none.summary({ ...q, value_field: "Modal_Price" });
    assert.equal((out.suggestions as any[])[0].suggested, State === "Kerala" ? "Keralam" : "Kerala");
  }
  assert.doesNotMatch(datasetGuidance(HISTORY_ID)!.warnings!.join(" "), /finds nothing/);
});

test("pinned CPI fallback provides provenance and distinguishes catalogue from fiscal years", async () => {
  const { call } = await setup();
  const hit = (await call("search_datasets", { query: "consumer price index" })).structuredContent!.datasets[0];
  assert.equal(hit.publisher, "Rajya Sabha");
  assert.ok(hit.registry_fields.includes("publisher"));
  assert.match(hit.page, /retail-inflation/);
  assert.equal(hit.catalog_updated_at, "2023-05-30");
  assert.equal(hit.reporting_period.end, "2022-23");
});

test("alias windows cross a spelling boundary with exact pagination and isolated cache entries", async () => {
  const { call } = await setup();
  const args = { resource_id: HISTORY_ID, filters: { State: "Kerala", Commodity: "Onion" }, limit: 2, offset: 2, format: "records" };
  const exact = (await call("resource_data", args)).structuredContent!;
  assert.equal(exact.total, 3);
  assert.match(exact.note, /overlap/);
  const joint = { ...args, resolve_aliases: true };
  const both = (await call("resource_data", joint)).structuredContent!;
  assert.deepEqual(both.records.map((r: any) => r.State), ["Kerala", "Keralam"]);
  assert.deepEqual(both.filter_resolution.matching_records_by_value, { Kerala: 3, Keralam: 1 });
  assert.equal(both.total, 4);
  assert.equal(both.next_offset, undefined);
  const last = (await call("resource_data", { ...joint, offset: 3 })).structuredContent!;
  assert.deepEqual(last.records, both.records.slice(1));
  assert.ok((await call("resource_data", { ...joint, sort: { Modal_Price: "desc" } })).isError);
  assert.ok((await call("resource_data", { ...joint, resource_id: MANDI })).isError);
  assert.equal((await call("resource_data", args)).structuredContent!.total, 3);
});

test("alias summaries pool raw observations, retain duplicates, preserve other filters and cap the combined result", async () => {
  const { call } = await setup();
  for (const State of ["Kerala", "Keralam"]) {
    const args = { resource_id: HISTORY_ID, filters: { State, Commodity: "Onion" }, value_field: "Modal_Price", group_by: ["State"] };
    const joint = { ...args, resolve_aliases: true };
    const s = (await call("resource_summary", joint)).structuredContent!;
    assert.equal(s.filter_resolution.requested, State);
    assert.equal(s.overall.median, 150);
    assert.equal(s.overall.mean, 325);
    assert.equal(s.coverage.complete, true);
    assert.equal(s.rows.length, 1);
    assert.deepEqual(s.rows[0].slice(0, 2), ["Kerala", 4]);
    const small = (await call("resource_summary", { ...joint, max_rows: 2 })).structuredContent!;
    assert.equal(small.coverage.reason, "user_limit");
    assert.equal(small.coverage.recommended_max_rows, 4);
    assert.equal(small.overall.median, 100);
    const exact = (await call("resource_summary", args)).structuredContent!;
    assert.equal(exact.total, State === "Kerala" ? 3 : 1);
  }
});

test("alias partition failures never become complete results, and requests share the ten-page ceiling", async () => {
  const q = { resource_id: HISTORY_ID, filters: { State: "Kerala" }, value_field: "price", resolve_aliases: true };
  let calls = 0;
  const data = new DataGovIn(async (_, p) => {
    if (p.limit === "1" && p.fields === "State") return {};
    calls++;
    return { total: 15000, records: Array(Number(p.limit)).fill({ price: 100 }) };
  });
  const s = await data.summary(q);
  assert.equal(calls, 10);
  assert.equal(s.total, 30000);
  assert.equal((s.coverage as any).reason, "server_limit");
  assert.match(String(s.note), /10-page/);
  assert.ok((s.rows_read as number) <= 10000);
  assert.equal((s.coverage as any).complete, false);
  const broken = new DataGovIn(async (_, p) => {
    if (Object.values(p).includes("Keralam")) throw new Error("missing partition");
    return { total: 1, records: [{ price: 1 }] };
  });
  await assert.rejects(broken.summary(q), /missing partition/);
});

test("field units and intraday TTL caps apply only to the relevant datasets", async () => {
  assert.equal(datasetGuidance(CPI)!.field_units.cpi_c_inflation_, "percent");
  assert.equal(datasetGuidance(HISTORY_ID)!.field_units.Modal_Price, "INR per quintal");
  const ttls: number[] = [];
  const ctx = { edge: { get: async () => undefined, put: async (_: string, __: CachedValue, ttl: number) => { ttls.push(ttl); } } };
  const data = new DataGovIn(async () => ({ total: 0, records: [] }));
  for (const resource_id of [MANDI, AQI, HISTORY_ID]) {
    await data.meta(resource_id, ctx);
    await data.records({ resource_id, offset: 0, limit: 1 }, ctx);
    await data.summary({ resource_id, value_field: "price" }, ctx);
  }
  assert.deepEqual(ttls, [900,900,900,900,900,900,3600,1800,1800]);
});
