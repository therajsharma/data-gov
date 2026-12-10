// A/B: zod schemas built per request (v2) vs once at module scope (v3), for tools/list.
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
const mk = () => ({
  meta: z.object({ resource_id: z.string().trim().toLowerCase().regex(/^[0-9a-f-]{36}$/) }),
  data: z.object({
    resource_id: z.string().trim().toLowerCase().regex(/^[0-9a-f-]{36}$/),
    limit: z.number().int().min(1).max(1000).default(100),
    offset: z.number().int().min(0).default(0),
    filters: z.record(z.string().regex(/^[A-Za-z0-9_.]{1,100}$/), z.string()).optional().describe("x"),
    fields: z.array(z.string()).optional().describe("y"),
    sort: z.record(z.string(), z.enum(["asc", "desc"])).optional().describe("z"),
  }),
});
const shared = mk();
const factory = (perRequest: boolean) => () => {
  const s = perRequest ? mk() : shared;
  const server = new McpServer({ name: "ab", version: "0" }, { capabilities: { tools: {} } });
  server.registerTool("resource_meta", { description: "a", inputSchema: s.meta }, async () => ({ content: [] }));
  server.registerTool("resource_data", { description: "b", inputSchema: s.data }, async () => ({ content: [] }));
  return server;
};
const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
for (const perRequest of [true, false, true, false]) {
  const h = createMcpHandler(factory(perRequest));
  const times: number[] = [];
  for (let i = 0; i < 600; i++) {
    const req = new Request("http://x/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Mcp-Method": "tools/list", "MCP-Protocol-Version": "2026-07-28" },
      body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/list", params: { _meta: meta } }),
    });
    const s = performance.now();
    await (await h.fetch(req)).text();
    if (i >= 100) times.push(performance.now() - s);
  }
  times.sort((a, b) => a - b);
  console.log(perRequest ? "schemas per request " : "schemas module scope", "p50", times[250]!.toFixed(3), "ms  p95", times[475]!.toFixed(3), "ms");
}
