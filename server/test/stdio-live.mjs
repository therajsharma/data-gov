import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
const KEY = process.env.DATA_GOV_API_KEY ?? "dummy-key-123456";
const LIVE = !!process.env.DATA_GOV_API_KEY;
const MANDI = "9ef84268-d588-465a-a308-a864a43d0070";
const CPI = "352b3616-9d3d-42e5-80af-7d21a2a53fab";
let failed = 0;
const check = (name, ok) => { console.log(ok ? "  PASS" : "  FAIL", name); if (!ok) failed++; };

const t = new StdioClientTransport({ command: "node", args: [process.argv[2]], env: { ...process.env, DATA_GOV_API_KEY: KEY }, stderr: "pipe" });
let stderr = ""; t.stderr?.on("data", (d) => (stderr += d));
const c = new Client({ name: "test", version: "0" }, { capabilities: { extensions: { "io.modelcontextprotocol/skills": {} } }, versionNegotiation: { mode: process.env.LEGACY ? "legacy" : { pin: "2026-07-28" } } });
await c.connect(t);
console.log("protocol:", c.getNegotiatedProtocolVersion?.() ?? "?");
const tools = await c.listTools();
console.log("tools:", tools.tools.map((x) => `${x.name} ro=${x.annotations?.readOnlyHint}`));
const dataTool = tools.tools.find((x) => x.name === "resource_data");
check("sort example uses a number field, not arrival_date", !JSON.stringify(dataTool.inputSchema).includes('arrival_date\\": \\"desc'));
const s = new SkillsClient(c);
console.log("skills supported:", s.supported);
// The plugin ships the skill itself and starts the server with DATA_GOV_MCP_SKILLS=off.
if (/^(0|off|false|no)$/i.test((process.env.DATA_GOV_MCP_SKILLS ?? "").trim())) {
  check("DATA_GOV_MCP_SKILLS=off serves no skills", !s.supported);
} else {
  check("skills are served by default", s.supported);
  const list = await s.list();
  console.log("skills:", JSON.stringify(list).slice(0, 300));
  const r = await c.readResource({ uri: "skill://indian-economic-data/SKILL.md" });
  console.log("SKILL.md bytes:", r.contents[0].text.length);
}

const call = async (args, name = "resource_data") => {
  // The live checks read records as objects; format "rows" (the default) is checked separately below.
  const out = await c.callTool({ name, arguments: name === "resource_data" && !args.format ? { ...args, format: "records" } : args });
  const txt = JSON.stringify(out);
  console.log("call", JSON.stringify(args).slice(0, 90), "=>", out.isError ? "ERROR" : "ok", txt.slice(0, 300));
  check("key not in output", !txt.includes(KEY));
  return out;
};

const bad = await call({ resource_id: "bad" });
check("bad resource id is refused", bad.isError);
const badField = await call({ resource_id: MANDI, filters: { "a]b": "x" } });
check("bad field id is refused", badField.isError);

if (LIVE) {
  const punjab = await call({ resource_id: MANDI, limit: 2, filters: { state: "Punjab" }, fields: ["state", "market", "commodity", "modal_price"] });
  check("Punjab filter returns records", !punjab.isError && punjab.structuredContent.records.length > 0);
  check("offset, total and count are numbers", ["offset", "total", "count"].every((k) => typeof punjab.structuredContent[k] === "number"));

  const byNumber = await call({ resource_id: MANDI, limit: 3, filters: { state: "Punjab" }, fields: ["commodity", "modal_price"], sort: { modal_price: "desc" } });
  const prices = byNumber.structuredContent?.records?.map((x) => Number(x.modal_price)) ?? [];
  check("sort by a number field works, descending", !byNumber.isError && prices.length > 1 && prices.every((p, i) => i === 0 || p <= prices[i - 1]));

  const byText = await call({ resource_id: MANDI, limit: 3, filters: { state: "Punjab" }, fields: ["commodity", "modal_price"], sort: { commodity: "asc" } });
  const names = byText.structuredContent?.records?.map((x) => x.commodity) ?? [];
  check("sort by a text field falls back to .keyword", !byText.isError && names.length > 1 && names.every((n, i) => i === 0 || n >= names[i - 1]));
  check("text-field sort says so in a note", /sorted alphabetically/.test(byText.structuredContent?.note ?? ""));

  const byDate = await call({ resource_id: MANDI, limit: 2, filters: { state: "Punjab" }, fields: ["arrival_date"], sort: { arrival_date: "desc" } });
  check("sort by arrival_date no longer fails", !byDate.isError);

  const unknownSort = await call({ resource_id: MANDI, limit: 1, sort: { nosuchfield: "asc" } });
  const msg = unknownSort.content?.[0]?.text ?? "";
  check("unknown sort field gives one short error line", unknownSort.isError && msg.length < 400 && !msg.includes("root_cause"));

  const compact = await call({ resource_id: MANDI, limit: 3, filters: { state: "Punjab" }, fields: ["market", "modal_price"], format: "rows" });
  check("format rows returns columns and rows", !compact.isError && compact.structuredContent.columns?.[0] === "market" && compact.structuredContent.rows?.length > 0);

  const summary = await call({ resource_id: MANDI, value_field: "modal_price", group_by: ["state"], filters: { commodity: "Onion" }, min_value: 100 }, "resource_summary");
  check("resource_summary returns grouped medians", !summary.isError && summary.structuredContent.rows?.length > 0 && summary.structuredContent.overall?.median > 0);

  const up = await call({ resource_id: MANDI, limit: 1000, filters: { state: "Uttar Pradesh", commodity: "Potato" }, fields: ["state", "commodity"], format: "rows" });
  const upRows = up.structuredContent?.rows ?? [];
  check("filters match whole values (no Madhya Pradesh, no Sweet Potato)", !up.isError && upRows.length > 0 && upRows.every(([s, c]) => s === "Uttar Pradesh" && c === "Potato"));

  const onion = await call({ resource_id: MANDI, limit: 1000, filters: { commodity: "Onion" }, fields: ["commodity"], format: "rows" });
  check("commodity Onion leaves out Onion Green", !onion.isError && (onion.structuredContent?.rows ?? []).every(([c]) => c === "Onion"));

  const noMatch = await call({ resource_id: MANDI, limit: 1, filters: { nosuchfield: "x" } });
  check("no-match filter explains itself", !noMatch.isError && noMatch.structuredContent.total === 0 && /No records matched/.test(noMatch.structuredContent.note ?? ""));
} else {
  console.log("(set DATA_GOV_API_KEY to run the live checks)");
}

const m = await c.callTool({ name: "resource_meta", arguments: { resource_id: CPI } });
console.log("meta:", JSON.stringify(m).slice(0, 300));
check("key not in meta output", !JSON.stringify(m).includes(KEY));
if (!LIVE) check("a wrong key gets a clear message", m.isError && /refused the API key/.test(m.content?.[0]?.text ?? ""));
await c.close();
console.log("stderr:", JSON.stringify(stderr.slice(0, 300)));
check("key not in stderr", !stderr.includes(KEY));
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
