#!/usr/bin/env node
// Smoke test of a deployed Worker, from outside, with no sign-in and no data.gov.in key.
// Used by the release workflow (on the version's preview URL, then on production) and by the monitor.
//
//   node scripts/smoke.mjs --base https://data-gov-in-mcp.cf-domain.workers.dev
//     [--public-url <canonical origin, default: base>]   where OAuth metadata should point
//     [--expect-version 3.3.0]                           package version /healthz must report
//     [--expect-worker-version <uuid>]                   Cloudflare version id /healthz must report
//     [--wait 90]                                         seconds to wait for the expected version
//     [--deep]                                            also require that the Worker reaches api.data.gov.in
//     [--saved-keys]                                      require that saved keys are on (DATAGOV_KEY_SECRET set)
//
// Prints one line per check and a JSON summary on the last line; exits 1 if any check fails.
import { parseArgs } from "node:util";

const { values: o } = parseArgs({
  options: {
    base: { type: "string" },
    "public-url": { type: "string" },
    "expect-version": { type: "string" },
    "expect-worker-version": { type: "string" },
    wait: { type: "string", default: "0" },
    deep: { type: "boolean", default: false },
    "saved-keys": { type: "boolean", default: false },
  },
});
if (!o.base) {
  console.error("usage: smoke.mjs --base <url> [--public-url <url>] [--expect-version x.y.z] [--expect-worker-version id] [--wait s] [--deep] [--saved-keys]");
  process.exit(2);
}
const base = new URL(o.base).origin;
const publicUrl = new URL(o["public-url"] ?? base).origin;
// The OAuth library serves the protected resource metadata, and names it in the 401 challenge, only on the
// resource's own (canonical) origin, as RFC 9728 requires. A version's preview URL is another origin, so
// those two checks only apply when the base is the canonical URL: the deploy job runs them on production.
const canonical = base === publicUrl;
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - started, ...(detail ? { detail } : {}) });
    console.log(`ok    ${name}${detail ? ` (${detail})` : ""}`);
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - started, error: String(e?.message ?? e) });
    console.log(`FAIL  ${name}: ${e?.message ?? e}`);
  }
}
const must = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const get = (path, init = {}) => fetch(base + path, { ...init, redirect: "manual", signal: AbortSignal.timeout(30_000) });

await check("health: the expected version is serving", async () => {
  const deadline = Date.now() + Number(o.wait) * 1000;
  for (;;) {
    let body;
    try {
      const res = await get("/healthz");
      body = res.ok ? await res.json() : { status: res.status };
    } catch (e) {
      body = { error: String(e) };
    }
    const versionOk = !o["expect-version"] || body.version === o["expect-version"];
    const idOk = !o["expect-worker-version"] || body.worker_version === o["expect-worker-version"];
    if (body.ok === true && versionOk && idOk) return `version ${body.version}, worker version ${body.worker_version ?? "?"}`;
    if (Date.now() >= deadline) throw new Error(`got ${JSON.stringify(body).slice(0, 300)}`);
    await sleep(5_000);
  }
});

await check("oauth: protected resource metadata names the canonical /mcp", async () => {
  if (!canonical) return "skipped on a preview URL: served only on the canonical origin";
  const res = await get("/.well-known/oauth-protected-resource/mcp");
  must(res.status === 200, `HTTP ${res.status}`);
  const prm = await res.json();
  must(prm.resource === `${publicUrl}/mcp`, `resource ${prm.resource}`);
  must(prm.authorization_servers?.[0] === publicUrl, `authorization_servers ${JSON.stringify(prm.authorization_servers)}`);
});

await check("oauth: authorization server metadata", async () => {
  const res = await get("/.well-known/oauth-authorization-server");
  must(res.status === 200, `HTTP ${res.status}`);
  const as = await res.json();
  must(as.code_challenge_methods_supported?.includes("S256"), "no S256");
  must(as.client_id_metadata_document_supported === true, "CIMD off");
});

await check("mcp: a call without a token gets a Bearer challenge", async () => {
  const res = await get("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  must(res.status === 401, `HTTP ${res.status}`);
  const challenge = res.headers.get("WWW-Authenticate") ?? "";
  must(/^Bearer /.test(challenge), "no Bearer challenge");
  if (!canonical) return "resource_metadata not checked on a preview URL";
  must(/resource_metadata="/.test(challenge), "no resource_metadata in the challenge");
});

await check("pages: landing and privacy", async () => {
  const home = await get("/");
  must(home.status === 200, `landing HTTP ${home.status}`);
  const privacy = await get("/privacy");
  must(privacy.status === 200, `privacy HTTP ${privacy.status}`);
  const text = await privacy.text();
  if (o["saved-keys"]) must(text.includes("saved encrypted against your Google account"), "saved keys are off: is DATAGOV_KEY_SECRET set?");
});

if (o.deep) {
  await check("deep: the Worker reaches api.data.gov.in", async () => {
    const res = await get("/healthz?deep=1");
    const body = await res.json().catch(() => ({}));
    must(res.status === 200 && body.ok === true, `HTTP ${res.status} ${JSON.stringify(body).slice(0, 400)}`);
    const search = body.dataset_search?.ok ? "dataset search ok" : `dataset search FAILING ${JSON.stringify(body.dataset_search?.statuses)}`;
    return `api statuses ${JSON.stringify(body.api_data_gov_in?.statuses)}, ${search}, runs in ${body.run_colo ?? "?"}`;
  });
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ base, ok: failed.length === 0, failed: failed.map((r) => r.name), results }));
process.exit(failed.length ? 1 : 0);
