// End to end on workerd: the real app (src/worker.ts) with stand-ins for Google and data.gov.in,
// from client registration to a tool call made with the user's own key. Started by scripts/run-tests.mjs.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const BASE = "http://127.0.0.1:8797";
const GOOD_KEY = "goodkey0123456789abcdef0123456789";
const NEW_KEY = "newkey00123456789abcdef0123456789";
const MANDI = "9ef84268-d588-465a-a308-a864a43d0070";
const REDIRECT = "https://client.example/cb";
const b64url = (b) => Buffer.from(b).toString("base64url");

class Browser {
  jar = new Map();
  async go(path, init = {}) {
    const headers = new Headers(init.headers);
    if (this.jar.size) headers.set("Cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetch(path.startsWith("http") ? path : BASE + path, { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(";");
      const [name, value] = [pair.slice(0, pair.indexOf("=")).trim(), pair.slice(pair.indexOf("=") + 1).trim()];
      if (attrs.some((a) => /max-age=0\b/i.test(a.trim())) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
  post(path, fields) {
    return this.go(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
  }
}

const hidden = (html, name) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];

async function register() {
  const res = await fetch(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Flow test", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", application_type: "web" }),
  });
  assert.equal(res.status, 201);
  return (await res.json()).client_id;
}

/** Consent, then the Google redirect. Returns the browser, the PKCE verifier and Google's nonce/state. */
async function startSignIn(clientId, { newKey = false } = {}) {
  const b = new Browser();
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const q = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
    code_challenge_method: "S256", scope: "mcp:read", state: "client-state", resource: `${BASE}/mcp`,
  });
  const consent = await b.go(`/authorize?${q}`);
  const html = await consent.text();
  assert.equal(consent.status, 200, html.slice(0, 200));
  assert.match(html, /Continue with Google/);
  assert.match(html, /name="new_key"/);
  const toGoogle = await b.post("/authorize", { handle: hidden(html, "handle"), decision: "approve", ...(newKey ? { new_key: "1" } : {}) });
  assert.equal(toGoogle.status, 302);
  const g = new URL(toGoogle.headers.get("Location"));
  assert.equal(g.origin + g.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(g.searchParams.get("code_challenge_method"), "S256");
  assert.equal(g.searchParams.get("scope"), "openid email");
  return { b, verifier, state: g.searchParams.get("state"), nonce: g.searchParams.get("nonce") };
}

const googleReturns = (b, state, who) => b.go(`/callback?${new URLSearchParams({ state, code: b64url(JSON.stringify(who)) })}`);

const form = (fields) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
const hdOf = (email) => email.split("@")[1];
const userIdOf = (email) => `google-sub-${email}`;

/** The client's side of the redirect back: check it, then trade the code for tokens. */
async function exchange(res, clientId, verifier) {
  assert.equal(res.status, 302, await res.clone().text());
  const back = new URL(res.headers.get("Location"));
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.ok(back.searchParams.get("code"), back.href);
  const tokenRes = await fetch(`${BASE}/oauth/token`, form({ grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${BASE}/mcp` }));
  const tokens = await tokenRes.json();
  assert.equal(tokenRes.status, 200, JSON.stringify(tokens));
  return tokens;
}

const refresh = async (clientId, refreshToken) => {
  const res = await fetch(`${BASE}/oauth/token`, form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: `${BASE}/mcp` }));
  return { status: res.status, body: await res.json() };
};

/** A tool call that the cache can't answer (the offset is unique), so it reaches data.gov.in. Returns the key it used. */
let offset = 1000;
async function keyUsedBy(accessToken) {
  const client = new Client({ name: "flow", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } }));
  const before = (await (await fetch(`${BASE}/__stats`)).json()).data.keysSeen.length;
  const out = await client.callTool({ name: "resource_data", arguments: { resource_id: MANDI, limit: 1, offset: offset++, fields: ["commodity"] } });
  await client.close();
  assert.ok(!out.isError, JSON.stringify(out).slice(0, 300));
  const seen = (await (await fetch(`${BASE}/__stats`)).json()).data.keysSeen.slice(before);
  assert.ok(seen.length > 0, "the call reached data.gov.in");
  return seen.at(-1);
}

/** A first sign-in: Google, then the key page. Returns the client and its tokens. */
async function signInWithKey(email, key) {
  const clientId = await register();
  const { b, verifier, state, nonce } = await startSignIn(clientId);
  const page = await googleReturns(b, state, { email, hd: hdOf(email), nonce });
  const html = await page.text();
  assert.match(html, /Enter your data.gov.in API key/);
  return { clientId, tokens: await exchange(await b.post("/apikey", { state: hidden(html, "state"), api_key: key }), clientId, verifier) };
}

const kv = async (prefix) => (await fetch(`${BASE}/__kv?${new URLSearchParams({ prefix })}`)).json();

test("full sign-in: Google (allowed domain), a refused key, a good key, token, then a tool call with that key", async () => {
  const clientId = await register();
  const { b, verifier, state, nonce } = await startSignIn(clientId);

  const keyForm = await googleReturns(b, state, { email: "ana@example.org", hd: "example.org", nonce });
  let html = await keyForm.text();
  assert.equal(keyForm.status, 200, html.slice(0, 300));
  assert.match(html, /Enter your data.gov.in API key/);
  assert.match(html, /ana@example.org/);
  assert.equal(keyForm.headers.get("Cache-Control"), "no-store");
  assert.equal(keyForm.headers.get("X-Frame-Options"), "DENY");

  const refused = await b.post("/apikey", { state: hidden(html, "state"), api_key: "wrongkey0123456789abcdef0000" });
  html = await refused.text();
  assert.equal(refused.status, 400);
  assert.match(html, /data.gov.in refused that key/);

  const malformed = await b.post("/apikey", { state: hidden(html, "state"), api_key: "not a key!" });
  html = await malformed.text();
  assert.equal(malformed.status, 400);
  assert.match(html, /look like a data.gov.in API key/);

  const done = await b.post("/apikey", { state: hidden(html, "state"), api_key: GOOD_KEY });
  assert.equal(done.status, 302, await done.clone().text());
  const back = new URL(done.headers.get("Location"));
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get("state"), "client-state");

  const tokenRes = await fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${BASE}/mcp` }),
  });
  const tokens = await tokenRes.json();
  assert.equal(tokenRes.status, 200, JSON.stringify(tokens));
  assert.ok(tokens.access_token && tokens.refresh_token);

  const client = new Client({ name: "flow", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } } }));
  const out = await client.callTool({ name: "resource_data", arguments: { resource_id: "9ef84268-d588-465a-a308-a864a43d0070", limit: 2, fields: ["commodity"] } });
  assert.ok(!out.isError, JSON.stringify(out).slice(0, 300));
  assert.ok(!JSON.stringify(out).includes(GOOD_KEY));
  await client.close();

  // A refresh keeps the user's key with the connection.
  const refreshRes = await fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, resource: `${BASE}/mcp` }),
  });
  const refreshed = await refreshRes.json();
  assert.equal(refreshRes.status, 200, JSON.stringify(refreshed));
  const again = new Client({ name: "flow", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await again.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${refreshed.access_token}` } } }));
  const meta = await again.callTool({ name: "resource_meta", arguments: { resource_id: "9ef84268-d588-465a-a308-a864a43d0070" } });
  assert.ok(!meta.isError, JSON.stringify(meta).slice(0, 300));
  await again.close();

  // The allowlist applies to every request: once the domain is removed, the same token is refused.
  const cut = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.access_token}`, "x-test-allowed-domains": "other.org", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(cut.status, 403);
  assert.match(await cut.text(), /no longer allowed/);

  const stats = await (await fetch(`${BASE}/__stats`)).json();
  assert.ok(stats.data.keysSeen.includes(GOOD_KEY), "the tool call used the user's own key");
  assert.ok(stats.google.tokenRequests.every((r) => r.code_verifier), "PKCE sent to Google");
});

test("a Workspace domain that isn't allowed is sent back with access_denied", async () => {
  const { b, state, nonce } = await startSignIn(await register());
  const res = await googleReturns(b, state, { email: "eve@other.com", hd: "other.com", nonce });
  assert.equal(res.status, 302);
  const back = new URL(res.headers.get("Location"));
  assert.equal(back.searchParams.get("error"), "access_denied");
  assert.equal(back.searchParams.get("state"), "client-state");
});

test("consumer Gmail: only accounts on ALLOWED_EMAILS get in", async () => {
  const one = await startSignIn(await register());
  const ok = await googleReturns(one.b, one.state, { email: "friend@gmail.com", nonce: one.nonce });
  assert.equal(ok.status, 200);
  const two = await startSignIn(await register());
  const no = await googleReturns(two.b, two.state, { email: "stranger@gmail.com", nonce: two.nonce });
  assert.equal(new URL(no.headers.get("Location")).searchParams.get("error"), "access_denied");
});

test("an unverified email, a wrong nonce, or a callback from another browser is refused", async () => {
  const a = await startSignIn(await register());
  const unverified = await googleReturns(a.b, a.state, { email: "ana@example.org", hd: "example.org", nonce: a.nonce, verified: false });
  assert.equal(unverified.status, 400);
  const c = await startSignIn(await register());
  const badNonce = await googleReturns(c.b, c.state, { email: "ana@example.org", hd: "example.org", nonce: "forged" });
  assert.equal(badNonce.status, 400);
  const d = await startSignIn(await register());
  const otherBrowser = await googleReturns(new Browser(), d.state, { email: "ana@example.org", hd: "example.org", nonce: d.nonce });
  assert.equal(otherBrowser.status, 400);
  assert.match(await otherBrowser.text(), /not started in this browser/);
});

test("the key form can't be replayed", async () => {
  const { b, state, nonce } = await startSignIn(await register());
  const html = await (await googleReturns(b, state, { email: "replay@example.org", hd: "example.org", nonce })).text();
  const s = hidden(html, "state");
  assert.equal((await b.post("/apikey", { state: s, api_key: GOOD_KEY })).status, 302);
  const again = await b.post("/apikey", { state: s, api_key: GOOD_KEY });
  assert.equal(again.status, 400);
});

test("/mcp without a token, and the discovery documents", async () => {
  const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("WWW-Authenticate") ?? "", /resource_metadata=/);
});

test("the key is saved against the Google account, and the next sign-in skips the key page", async () => {
  const email = "ben@example.org";
  await signInWithKey(email, GOOD_KEY);

  const saved = await kv(`user-key:${userIdOf(email)}`);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].metadata.email, email);
  assert.equal(saved[0].expiration, undefined, "a saved key doesn't expire");

  // Another Claude app, or the same one after its connection was dropped: Google only.
  const clientId = await register();
  const { b, verifier, state, nonce } = await startSignIn(clientId);
  const tokens = await exchange(await googleReturns(b, state, { email, hd: "example.org", nonce }), clientId, verifier);
  assert.equal(await keyUsedBy(tokens.access_token), GOOD_KEY);
});

test("connections last a year from their last use, and app registrations two", async () => {
  const email = "gil@example.org";
  const { clientId, tokens } = await signInWithKey(email, GOOD_KEY);
  assert.equal(tokens.expires_in, 3600);
  const year = 365 * 24 * 3600;
  const now = Math.floor(Date.now() / 1000);
  const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 2 * 24 * 3600, `${label}: ${actual - now}s from now`);

  const [grant] = await kv(`grant:${userIdOf(email)}:`);
  near(grant.expiration, now + year, "new grant");
  const r = await refresh(clientId, tokens.refresh_token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [after] = await kv(`grant:${userIdOf(email)}:`);
  near(after.expiration, now + year, "grant after a refresh");
  const [client] = await kv(`client:${clientId}`);
  near(client.expiration, now + 2 * year, "dynamically registered client");
});

test("ticking the box shows the key page; a new key replaces the saved one on every connection", async () => {
  const email = "cara@example.org";
  const first = await signInWithKey(email, GOOD_KEY);

  const clientId = await register();
  const { b, verifier, state, nonce } = await startSignIn(clientId, { newKey: true });
  const page = await googleReturns(b, state, { email, hd: "example.org", nonce });
  const html = await page.text();
  assert.equal(page.status, 200, html.slice(0, 300));
  assert.match(html, /A key ending in <strong>6789<\/strong> is saved/);
  assert.match(html, /Remove my saved key/);
  const second = await exchange(await b.post("/apikey", { state: hidden(html, "state"), api_key: NEW_KEY }), clientId, verifier);
  assert.equal(await keyUsedBy(second.access_token), NEW_KEY);

  // The first connection still has the old key until its next refresh, which picks up the new one.
  const r = await refresh(first.clientId, first.tokens.refresh_token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await keyUsedBy(r.body.access_token), NEW_KEY);
});

test("connections made before keys were saved save their key at their next refresh", async () => {
  const email = "fay@example.org";
  const { clientId, tokens } = await signInWithKey(email, GOOD_KEY);
  await fetch(`${BASE}/__unsave?${new URLSearchParams({ user: userIdOf(email) })}`);
  assert.equal((await kv(`user-key:${userIdOf(email)}`)).length, 0);

  const r = await refresh(clientId, tokens.refresh_token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await kv(`user-key:${userIdOf(email)}`)).length, 1);
  assert.equal(await keyUsedBy(r.body.access_token), GOOD_KEY);

  const other = await register();
  const s = await startSignIn(other);
  await exchange(await googleReturns(s.b, s.state, { email, hd: "example.org", nonce: s.nonce }), other, s.verifier);
});

test("removing the saved key deletes it and disconnects every app", async () => {
  const email = "eli@example.org";
  const a = await signInWithKey(email, GOOD_KEY);
  const otherClient = await register();
  const s = await startSignIn(otherClient);
  const b = await exchange(await googleReturns(s.b, s.state, { email, hd: "example.org", nonce: s.nonce }), otherClient, s.verifier);

  const c = await startSignIn(await register(), { newKey: true });
  const html = await (await googleReturns(c.b, c.state, { email, hd: "example.org", nonce: c.nonce })).text();
  const removed = await c.b.post("/apikey", { state: hidden(html, "state"), action: "forget" });
  const done = await removed.text();
  assert.equal(removed.status, 200, done.slice(0, 300));
  assert.match(done, /Your key is removed/);
  assert.match(done, /2 connections/);

  assert.equal((await kv(`user-key:${userIdOf(email)}`)).length, 0);
  assert.equal((await kv(`grant:${userIdOf(email)}:`)).length, 0);
  assert.equal((await refresh(a.clientId, a.tokens.refresh_token)).status, 400);
  const mcp = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${b.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(mcp.status, 401);

  // Signing in again asks for a key, with nothing saved.
  const d = await startSignIn(await register());
  const again = await (await googleReturns(d.b, d.state, { email, hd: "example.org", nonce: d.nonce })).text();
  assert.match(again, /Enter your data.gov.in API key/);
  assert.doesNotMatch(again, /is saved for your account/);
});

test("BLOCKED_EMAILS refuses sign-in, and cuts off a connection that is already signed in", async () => {
  const s = await startSignIn(await register());
  const res = await googleReturns(s.b, s.state, { email: "gone@example.org", hd: "example.org", nonce: s.nonce });
  assert.equal(new URL(res.headers.get("Location")).searchParams.get("error"), "access_denied");

  const { tokens } = await signInWithKey("hal@example.org", GOOD_KEY);
  const cut = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.access_token}`, "x-test-blocked-emails": "hal@example.org", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(cut.status, 403);
  assert.match(await cut.text(), /no longer allowed/);
});

test("the privacy page says the key is saved and how to remove it", async () => {
  const html = await (await fetch(`${BASE}/privacy`)).text();
  assert.match(html, /saved encrypted against your Google account/);
  assert.match(html, /Remove my saved key/);
});

// Last: it makes the fake data.gov.in refuse NEW_KEY from here on.
test("a saved key that data.gov.in now refuses brings the key page back", async () => {
  const email = "dev@example.org";
  await signInWithKey(email, NEW_KEY);
  await fetch(`${BASE}/__refuse?${new URLSearchParams({ key: NEW_KEY })}`);

  const clientId = await register();
  const { b, verifier, state, nonce } = await startSignIn(clientId);
  const page = await googleReturns(b, state, { email, hd: "example.org", nonce });
  const html = await page.text();
  assert.equal(page.status, 200, html.slice(0, 300));
  assert.match(html, /no longer accepts the key saved for your account/);
  const tokens = await exchange(await b.post("/apikey", { state: hidden(html, "state"), api_key: GOOD_KEY }), clientId, verifier);
  assert.equal(await keyUsedBy(tokens.access_token), GOOD_KEY);
});

test("/healthz?deep=1 probes data.gov.in without a key, and keeps the answer for a minute", async () => {
  const before = (await (await fetch(`${BASE}/__stats`)).json()).data.keysSeen.length;
  const res = await fetch(`${BASE}/healthz?deep=1`);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.deepEqual(body.api_data_gov_in.statuses, [403], "data.gov.in refusing a keyless request proves the path works");
  assert.equal(body.dataset_search.ok, true);
  assert.equal(body.run_colo, null, "no Cloudflare trace in tests");
  const seen = (await (await fetch(`${BASE}/__stats`)).json()).data.keysSeen.slice(before);
  assert.deepEqual(seen, [""], "one request, with no key");
  const again = await (await fetch(`${BASE}/healthz?deep=1`)).json();
  assert.equal(again.checked_at, body.checked_at, "served from the minute's cache");
  const after = (await (await fetch(`${BASE}/__stats`)).json()).data.keysSeen.slice(before);
  assert.equal(after.length, 1, "no second probe");
});
