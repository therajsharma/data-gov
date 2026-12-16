// Tests against `wrangler dev` (workerd, local): the real Worker with OAuth on :8798, and the
// test-only /mcp path with a fake upstream on :8799. Started by scripts/run-tests.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";

const REAL = "http://127.0.0.1:8798";
const TEST = "http://127.0.0.1:8799";
const MANDI = "9ef84268-d588-465a-a308-a864a43d0070";
const KEY = "test-key-0123456789";

async function connect(legacy = false, headers = {}, skills = true) {
  const client = new Client(
    { name: "workerd-test", version: "0" },
    { capabilities: skills ? { extensions: { "io.modelcontextprotocol/skills": {} } } : {}, versionNegotiation: { mode: legacy ? "legacy" : { pin: "2026-07-28" } } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(`${TEST}/mcp`), { requestInit: { headers } }));
  return client;
}

test("workerd: the plugin's header leaves the skill out, tools stay", async () => {
  const client = await connect(false, { "X-Data-Gov-In-Skills": "off" });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["search_datasets", "resource_meta", "resource_data", "resource_summary", "list_known_datasets"]);
  await assert.rejects(client.readResource({ uri: "skill://indian-economic-data/SKILL.md" }));
  await client.close();
});

test("workerd: MCP over HTTP, skill, and the Cache API", async () => {
  const client = await connect();
  assert.equal(client.getNegotiatedProtocolVersion?.(), "2026-07-28");
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ["search_datasets", "resource_meta", "resource_data", "resource_summary", "list_known_datasets"]);
  const skill = await client.readResource({ uri: "skill://indian-economic-data/SKILL.md" });
  assert.ok(skill.contents[0].text.length > 500);
  assert.ok(new SkillsClient(client).supported);

  const before = await (await fetch(`${TEST}/__stats`)).json();
  const args = { resource_id: MANDI, limit: 2, filters: { state: "Punjab" }, fields: ["commodity", "modal_price"], sort: { modal_price: "desc" } };
  const a = await client.callTool({ name: "resource_data", arguments: args });
  const b = await client.callTool({ name: "resource_data", arguments: args });
  assert.ok(!a.isError, JSON.stringify(a).slice(0, 300));
  assert.deepEqual(a.structuredContent, b.structuredContent);
  assert.ok(!JSON.stringify(a).includes(KEY));
  const after = await (await fetch(`${TEST}/__stats`)).json();
  assert.equal(after.calls - before.calls, 2, "one field check and one page; the second call is served from cache");
  assert.ok(after.userAgents.every((ua) => ua.startsWith("data-gov-in-mcp/")));

  const summary = await client.callTool({
    name: "resource_summary",
    arguments: { resource_id: MANDI, value_field: "modal_price", group_by: ["state"] },
  });
  assert.ok(!summary.isError, JSON.stringify(summary).slice(0, 300));
  assert.deepEqual(summary.structuredContent.columns.slice(0, 2), ["state", "count"]);
  assert.deepEqual(summary.structuredContent.rows.map((r) => r[0]), ["Kerala", "Punjab"]);
  assert.equal(summary.structuredContent.overall.count, 4);
  await client.close();
});

test("workerd: results land in the Cache API, without the key", async () => {
  const client = await connect();
  const CPI = "352b3616-9d3d-42e5-80af-7d21a2a53fab";
  const out = await client.callTool({ name: "resource_meta", arguments: { resource_id: CPI } });
  assert.ok(!out.isError);
  let res;
  for (let i = 0; i < 20; i++) {
    res = await fetch(`${TEST}/__edge?key=${encodeURIComponent(`v5:meta:${CPI}`)}`);
    if (res.status === 200) break;
    await new Promise((r) => setTimeout(r, 100)); // the write runs in waitUntil
  }
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cache-control"), "public, max-age=3600");
  const body = await res.text();
  assert.match(body, /Retail inflation/);
  assert.ok(!body.includes(KEY));
  await client.close();
});

test("workerd: search_datasets reaches the catalogue through the Worker; an old plugin gets an update notice", async () => {
  const old = await connect(false, { "X-Data-Gov-In-Skills": "off" });
  const found = await old.callTool({ name: "search_datasets", arguments: { query: "consumer price index" } });
  assert.ok(!found.isError, JSON.stringify(found).slice(0, 300));
  assert.equal(found.structuredContent.datasets[0].resource_id, "352b3616-9d3d-42e5-80af-7d21a2a53fab");
  assert.match(found.structuredContent.notice, /older than 3\.3\.0.*claude plugin update/);
  await old.close();
  const current = await connect(false, { "X-Data-Gov-In-Skills": "off", "X-Data-Gov-In-Plugin": "99.0.0" });
  const meta = await current.callTool({ name: "resource_meta", arguments: { resource_id: MANDI } });
  assert.equal(meta.structuredContent.notice, undefined, "an up-to-date plugin gets no notice");
  assert.equal(meta.structuredContent.sample_record.state, "Punjab");
  await current.close();
});

test("workerd: 2025-era client", async () => {
  const client = await connect(true);
  const out = await client.callTool({ name: "resource_meta", arguments: { resource_id: MANDI } });
  assert.ok(!out.isError, JSON.stringify(out).slice(0, 300));
  await client.close();
});

test("workerd: a foreign Origin is refused", async () => {
  const res = await fetch(`${TEST}/mcp`, {
    method: "POST",
    headers: { Origin: "https://evil.example", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(res.status, 403);
});

test("direct clients without skills and Claude plugins receive the same guidance", async (t) => {
  const direct = await connect(false, { "X-Test-User": "direct" }, false);
  t.after(() => direct.close());
  const plugin = await connect(false, { "X-Test-User": "plugin", "X-Data-Gov-In-Skills": "off", "X-Data-Gov-In-Plugin": "3.4.0" });
  t.after(() => plugin.close());
  const skill = "skill://indian-economic-data/SKILL.md";
  assert.ok((await direct.listResources()).resources.some((r) => r.uri === skill));
  assert.ok(!(await plugin.listResources()).resources.some((r) => r.uri === skill));
  assert.deepEqual((await direct.listTools()).tools.map(t => t.name), (await plugin.listTools()).tools.map(t => t.name));
  const registry = { name: "list_known_datasets", arguments: {} };
  const listed = (await direct.callTool(registry)).structuredContent;
  assert.equal(listed.count, 8);
  assert.deepEqual(listed, (await plugin.callTool(registry)).structuredContent);
  const args = { name: "resource_meta", arguments: { resource_id: MANDI } };
  const meta = (await direct.callTool(args)).structuredContent;
  assert.equal(meta.notice, undefined);
  assert.match(meta.guidance.warnings.join(" "), /Keralam/);
  const bundled = (await plugin.callTool(args)).structuredContent;
  assert.deepEqual(bundled.guidance, meta.guidance);
  assert.match(bundled.notice, /claude plugin update/);
});

test("workerd: prior Claude headers support both exact and combined queries, including cached pages", async (t) => {
  const client = await connect(false, { "X-Test-User": "alias-test", "X-Data-Gov-In-Skills": "off", "X-Data-Gov-In-Plugin": "3.5.0" });
  t.after(() => client.close());
  const args = {
    resource_id: "35985678-0d79-46b4-9ed6-6f13308a1d24",
    filters: { State: "Kerala", Commodity: "Onion" },
    value_field: "Modal_Price",
  };
  const exact = await client.callTool({ name: "resource_summary", arguments: args });
  assert.equal(exact.structuredContent.total, 3);
  const both = { name: "resource_summary", arguments: { ...args, resolve_aliases: true } };
  const combined = await client.callTool(both);
  assert.equal(combined.structuredContent.overall.median, 150);
  assert.deepEqual(combined.structuredContent, (await client.callTool(both)).structuredContent);
  const meta = await client.callTool({ name: "resource_meta", arguments: { resource_id: args.resource_id } });
  assert.match(meta.structuredContent.notice, /claude plugin update/);
  assert.match(meta.structuredContent.guidance.warnings.join(" "), /resolve_aliases/);
});

test("workerd: the rate limit answers 429 once exceeded", async () => {
  // Exercise the test binding with an independent per-user counter.
  const client = await connect(false, { "X-Test-User": "limit-check" });
  let limited = false;
  for (let i = 0; i < 20 && !limited; i++) {
    try {
      await client.callTool({ name: "resource_meta", arguments: { resource_id: MANDI } });
    } catch (e) {
      limited = /429|Too many/i.test(String(e?.message ?? e));
    }
  }
  assert.ok(limited, "expected a 429 within 20 calls");
});

test("workerd (real Worker): /mcp without a token gets a Bearer challenge", async () => {
  const res = await fetch(`${REAL}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(res.status, 401);
  const challenge = res.headers.get("WWW-Authenticate") ?? "";
  assert.match(challenge, /^Bearer /);
  assert.match(challenge, /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test("workerd (real Worker): /healthz answers without sign-in", async () => {
  const res = await fetch(`${REAL}/healthz`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "data-gov-in-mcp");
  const pkg = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(body.version, pkg.version);
  assert.equal((await fetch(`${REAL}/healthz`, { method: "POST" })).status, 405);
});

test("workerd (real Worker): landing and privacy pages", async () => {
  const home = await fetch(`${REAL}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /\/mcp/);
  const privacy = await fetch(`${REAL}/privacy`);
  assert.equal(privacy.status, 200);
  assert.match(privacy.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.match(await privacy.text(), /API key/);
});

test("workerd (real Worker): protected resource and authorization server metadata", async () => {
  const prm = await (await fetch(`${REAL}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(prm.resource, `${REAL}/mcp`);
  assert.deepEqual(prm.authorization_servers, [REAL]);
  assert.deepEqual(prm.scopes_supported, ["mcp:read"]);
  const as = await (await fetch(`${REAL}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.ok(as.code_challenge_methods_supported.includes("S256"));
  assert.ok(as.registration_endpoint, "DCR kept for older clients");
});

test("workerd (real Worker): consent page for a registered client, and bad requests are rendered locally", async () => {
  const reg = await fetch(`${REAL}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test <script>", redirect_uris: ["https://client.example/cb"], token_endpoint_auth_method: "none", application_type: "web" }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const { client_id } = await reg.json();
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: "https://client.example/cb",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    scope: "mcp:read",
    state: "xyz",
    resource: `${REAL}/mcp`,
  });
  const page = await fetch(`${REAL}/authorize?${q}`);
  const html = await page.text();
  assert.equal(page.status, 200, `${page.status} ${html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 600)}`);
  assert.match(html, /Continue with Google/);
  assert.ok(!html.includes("<script>"), "client name is escaped");
  assert.equal(page.headers.get("X-Frame-Options"), "DENY");

  const bad = await fetch(`${REAL}/authorize?response_type=code&client_id=nope&redirect_uri=https://evil.example/cb`, { redirect: "manual" });
  assert.equal(bad.status, 400);
});
