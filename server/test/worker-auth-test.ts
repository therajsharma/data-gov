/**
 * TEST-ONLY Worker: the real app from src/worker.ts, with stand-ins for Google's token endpoint and
 * for data.gov.in. Never deploy. Run by `wrangler dev -c wrangler.auth-test.jsonc`.
 *
 * The fake Google reads the identity to return from the authorization code, which the test builds as
 * base64url(JSON {email, hd?, nonce}). The fake data.gov.in accepts two keys, GOOD_KEY and NEW_KEY,
 * until a test tells it to refuse one (/__refuse), as data.gov.in would after the user regenerates it.
 */
import { createApp } from "../src/worker.js";
import { createFakeUpstream } from "./fake-upstream.js";

const GOOD_KEY = "goodkey0123456789abcdef0123456789";
const NEW_KEY = "newkey00123456789abcdef0123456789";
const fakeData = createFakeUpstream(GOOD_KEY);
const fakeNew = createFakeUpstream(NEW_KEY);
const refused = new Set<string>();
/** Every key sent to the fake data.gov.in, in order. */
const keysSeen: string[] = [];
const seen: { tokenRequests: Record<string, string>[] } = { tokenRequests: [] };

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.href === "https://oauth2.googleapis.com/token") {
    const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
    seen.tokenRequests.push({ ...form, client_secret: form.client_secret ? "(set)" : "(missing)" });
    if (!form.code_verifier || form.client_id !== "test-client.apps.googleusercontent.com") return new Response("bad", { status: 400 });
    const who = JSON.parse(atob(form.code!.replace(/-/g, "+").replace(/_/g, "/"))) as { email: string; hd?: string; nonce: string; verified?: boolean };
    const claims = {
      iss: "https://accounts.google.com",
      aud: "test-client.apps.googleusercontent.com",
      sub: `sub-${who.email}`,
      email: who.email,
      email_verified: who.verified ?? true,
      ...(who.hd ? { hd: who.hd } : {}),
      nonce: who.nonce,
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    return Response.json({ access_token: "g", id_token: `${b64url('{"alg":"RS256"}')}.${b64url(JSON.stringify(claims))}.sig` });
  }
  if (url.hostname === "api.data.gov.in") {
    const key = url.searchParams.get("api-key") ?? "";
    keysSeen.push(key);
    if (refused.has(key)) return new Response("Forbidden", { status: 403 });
    return key === NEW_KEY ? fakeNew.fetch(input, init) : fakeData.fetch(input, init);
  }
  // data.gov.in's catalogue search (search_datasets and the deep health check).
  if (url.hostname === "www.data.gov.in") return fakeData.fetch(input, init);
  return new Response("unexpected host in test", { status: 599 });
}

const app = createApp({ fetch: fakeFetch as typeof fetch });

export default {
  async fetch(request: Request, env: Record<string, unknown>, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/__stats") {
      return Response.json({ data: { ...fakeData.stats, keysSeen }, google: seen });
    }
    if (url.pathname === "/__refuse") {
      refused.add(url.searchParams.get("key") ?? "");
      return new Response("ok");
    }
    // What KV holds under a prefix: names, expirations and metadata, never values.
    if (url.pathname === "/__kv") {
      const kv = env.OAUTH_KV as KVNamespace;
      const listed = await kv.list({ prefix: url.searchParams.get("prefix") ?? "" });
      return Response.json(listed.keys);
    }
    // Stand in for a connection made before keys were saved: delete the user's saved key, leave grants.
    if (url.pathname === "/__unsave") {
      await (env.OAUTH_KV as KVNamespace).delete(`user-key:${url.searchParams.get("user")}`);
      return new Response("ok");
    }
    // Test-only: stand in for an admin who has since narrowed the allowlist, or blocked someone.
    const narrowed = request.headers.get("x-test-allowed-domains");
    if (narrowed !== null) env = { ...env, ALLOWED_GOOGLE_DOMAINS: narrowed, ALLOWED_EMAILS: "" };
    const blocked = request.headers.get("x-test-blocked-emails");
    if (blocked !== null) env = { ...env, BLOCKED_EMAILS: blocked };
    return app.fetch!(request as never, env as never, ctx);
  },
};
