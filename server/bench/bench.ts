/**
 * Per-request CPU cost of the HTTP path, measured in Node (V8, as on Workers) with a fake upstream.
 * Each request builds a fresh McpServer, exactly as createMcpHandler does on Workers.
 */
import { createMcpHandler, preloadSchemas } from "@modelcontextprotocol/server";
import { MemoryCache, TieredCache } from "../src/cache.js";
import { DataGovIn } from "../src/datagov.js";
import { buildServer } from "../src/server.js";
import { loadSkills } from "../src/skills.js";
import { createUpstream } from "../src/upstream.js";
import { BIG, MANDI, createFakeUpstream } from "../test/fake-upstream.js";

const t0 = performance.now();
preloadSchemas();
const preloadMs = performance.now() - t0;
const KEY = "bench-key-0123456789";
const fake = createFakeUpstream(KEY);
const data = new DataGovIn(createUpstream({ apiKey: KEY, fetch: fake.fetch }), { cache: new TieredCache(new MemoryCache()) });
const skills = await loadSkills();
const handler = createMcpHandler(() => buildServer(data, { skills }));

const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "bench", version: "0" },
};
let id = 0;
const rpc = (method: string, params: Record<string, unknown> = {}, name?: string) =>
  new Request("http://bench.local/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
      "MCP-Protocol-Version": "2026-07-28",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: { ...params, _meta: meta } }),
  });

async function measure(label: string, make: () => Request, n = 400) {
  const times: number[] = [];
  let bytes = 0;
  for (let i = 0; i < n + 50; i++) {
    const req = make();
    const s = performance.now();
    const res = await handler.fetch(req);
    const body = await res.text();
    const e = performance.now() - s;
    if (!res.ok || body.includes('"isError":true')) throw new Error(`${label}: ${res.status} ${body.slice(0, 200)}`);
    if (i >= 50) times.push(e);
    bytes = body.length;
  }
  times.sort((a, b) => a - b);
  const q = (p: number) => times[Math.floor((times.length - 1) * p)]!.toFixed(2);
  console.log(`${label.padEnd(44)} p50 ${q(0.5)} ms  p95 ${q(0.95)} ms  p99 ${q(0.99)} ms  response ${(bytes / 1024).toFixed(1)} KB`);
}

console.log(`preloadSchemas (once per isolate): ${preloadMs.toFixed(1)} ms`);
for (const [label, req] of [
  ["first tools/list in a fresh isolate", rpc("tools/list")],
  ["first tools/call in a fresh isolate", rpc("tools/call", { name: "resource_meta", arguments: { resource_id: MANDI } }, "resource_meta")],
] as const) {
  const s = performance.now();
  await (await handler.fetch(req)).text();
  console.log(`${label.padEnd(44)} ${(performance.now() - s).toFixed(2)} ms`);
}
await measure("server/discover", () => rpc("server/discover"));
await measure("tools/list", () => rpc("tools/list"));
const small = { resource_id: MANDI, limit: 2, filters: { state: "Punjab" }, fields: ["commodity", "modal_price"] };
await measure("tools/call resource_data, small, cache hit", () => rpc("tools/call", { name: "resource_data", arguments: small }, "resource_data"));
let off = 0;
await measure("tools/call resource_data, small, cache miss", () =>
  rpc("tools/call", { name: "resource_data", arguments: { ...small, offset: off++ % 100000 } }, "resource_data"), 300);
await measure("tools/call resource_data, 1000 wide rows (trimmed)", () =>
  rpc("tools/call", { name: "resource_data", arguments: { resource_id: BIG, limit: 1000 } }, "resource_data"), 100);
console.log(`upstream calls made: ${fake.stats.calls}`);
