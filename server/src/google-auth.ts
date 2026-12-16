/**
 * The browser side of sign-in, in three steps:
 *
 *   1. Consent:  which app is asking, and where access will be sent.
 *   2. Google:   sign in with a Google account in an allowed Workspace domain (ALLOWED_GOOGLE_DOMAINS)
 *                or on the email allowlist (ALLOWED_EMAILS).
 *   3. API key:  the first time, the user enters their own data.gov.in key, which is checked against
 *                data.gov.in and saved against their Google account (saved-keys.ts). Later sign-ins
 *                reuse the saved key and skip this page, unless the user asks for it on the consent
 *                page, to replace or remove the key.
 *
 * MCP clients get tokens from this Worker (OAuth 2.1, PKCE, CIMD or DCR). Google is only the identity
 * check: its tokens are used once, to read the verified email and Workspace domain, and discarded.
 * Nothing about the connection depends on Google afterwards, so Google's own token lifetimes (7 days
 * for apps in Testing) don't apply to it. The data.gov.in key also goes into the grant's props, which
 * the OAuth provider stores encrypted with a key only the holder of a valid token can unwrap.
 */
import {
  AuthorizationError,
  CimdFetchError,
  type AuthRequest,
  type ConsentDescription,
  type OAuthHelpers,
  authorizationErrorRedirect,
} from "@cloudflare/workers-oauth-provider";
import { type SavedKeyEnv, deleteSavedKey, keyHint, loadSavedKey, saveKey, savedKeysEnabled } from "./saved-keys.js";
import { checkApiKey } from "./upstream.js";

const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

export interface AuthEnv {
  /** Secrets: the Google OAuth client (Google Cloud console, "Web application"). */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Comma-separated Google Workspace domains whose users may sign in, or "*" for any Workspace domain. */
  ALLOWED_GOOGLE_DOMAINS?: string;
  /** Comma-separated individual Google accounts allowed whatever their domain (consumer Gmail too). */
  ALLOWED_EMAILS?: string;
  /** Comma-separated Google accounts refused even if their domain is allowed (e.g. people who left). */
  BLOCKED_EMAILS?: string;
  /** Secret that encrypts saved data.gov.in keys (saved-keys.ts). Without it, keys aren't saved. */
  DATAGOV_KEY_SECRET?: string;
}

/** What a grant carries. The OAuth provider stores it encrypted. */
export interface AuthProps {
  email: string;
  /** The Workspace domain (Google's `hd` claim), absent for consumer accounts. */
  hd?: string;
  /** The user's own data.gov.in key. */
  dataGovKey: string;
}

/** The signed-in identity, carried between the Google callback and the key form. */
interface Identity {
  sub: string;
  email: string;
  hd?: string;
}

/** What the key form carries: the identity, and the last characters of a saved key if there is one. */
interface KeyForm extends Identity {
  hint?: string;
}

/** The grant's user id. Google's `sub` is the stable account id; the OAuth provider forbids ":". */
export const userIdFor = (sub: string) => `google-${sub}`;

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const list = (raw: string | undefined) =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

// Pages that take a decision or a secret: never framed, never cached, never leak a referrer.
function html(body: string, headers = new Headers(), status = 200): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(body, { status, headers });
}

const page = (title: string, body: string) => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#222}
button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}input{font:inherit;width:100%;padding:.5rem;box-sizing:border-box}
.warn{background:#fff4e5;padding:.5rem .75rem}.err{background:#fde8e8;padding:.5rem .75rem}.muted{color:#555;font-size:.9rem}</style>
${body}</html>`;

function consentPage(d: ConsentDescription, handle: string): string {
  const name = escape(d.clientName);
  const origin = d.clientDomain
    ? `Published by <strong>${escape(d.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  return page(
    `Allow ${d.clientName}?`,
    `<h1>Allow ${name} to use data.gov.in?</h1>
<p>${origin} Access will be sent to <strong>${escape(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>' : ""}
<p>It gets read-only access to data.gov.in datasets through this server. Next you'll sign in with Google. The first time, you'll also enter your data.gov.in API key; after that it's remembered.</p>
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<p><button name="decision" value="approve">Continue with Google</button><button name="decision" value="deny">Deny</button></p>
<p class="muted"><label><input type="checkbox" name="new_key" value="1" style="width:auto"> Enter a new data.gov.in API key this time, or remove the one saved for your account</label></p>
</form>`,
  );
}

function keyPage(email: string, state: string, opts: { error?: string; hint?: string; saving: boolean }): string {
  const { error, hint, saving } = opts;
  return page(
    "Your data.gov.in API key",
    `<h1>Enter your data.gov.in API key</h1>
<p>Signed in as <strong>${escape(email)}</strong>.</p>
${error ? `<p class="err">${escape(error)}</p>` : ""}
${hint ? `<p>A key ending in <strong>${escape(hint)}</strong> is saved for your account. Paste a new key to replace it.</p>` : ""}
<p>Your calls to data.gov.in use your own key. Find it in your account on <a href="https://data.gov.in" rel="noreferrer">data.gov.in</a>, after signing in there.</p>
<form method="post" action="/apikey" autocomplete="off">
<input type="hidden" name="state" value="${escape(state)}">
<p><label for="key">API key</label><br><input id="key" name="api_key" type="password" required minlength="20" maxlength="128" spellcheck="false" autocomplete="off"></p>
<p><button>Save and connect</button></p>
</form>
${
  saving
    ? `<p class="muted">The key is checked once with data.gov.in, then saved encrypted against your Google account, so you won't be asked for it again, on this or any other app or computer. It is only ever sent to api.data.gov.in. To replace or remove it later, reconnect this server in your MCP client and tick the box on the first page.</p>`
    : `<p class="muted">The key is checked once with data.gov.in, then stored encrypted with your connection. Only this connection's token can unlock it, and it is only ever sent to api.data.gov.in. To change it, reconnect this server in your MCP client.</p>`
}
${
  hint
    ? `<form method="post" action="/apikey"><input type="hidden" name="state" value="${escape(state)}">
<p class="muted">Or remove the saved key from this server. That also disconnects every MCP client connected with your account.</p>
<p><button name="action" value="forget">Remove my saved key and disconnect</button></p></form>`
    : ""
}`,
  );
}

const privacy = (saving: boolean) => `<h1>Privacy</h1>
<p>This server gives your MCP client read-only access to data.gov.in, India's open government data. Here is what it keeps about you.</p>
<ul>
<li><strong>Your Google account email and account id</strong>, to check that your domain or address is allowed and to tell connections apart. The server asks Google for nothing else, and keeps no Google tokens.</li>
${
  saving
    ? `<li><strong>Your data.gov.in API key</strong>, saved encrypted against your Google account id, so you enter it only once. It is sent only to api.data.gov.in, to run your requests. To remove it, reconnect this server in your MCP client, tick the box on the first page, and choose "Remove my saved key". That also closes your connections.</li>`
    : `<li><strong>Your data.gov.in API key</strong>, encrypted inside your connection's record. It can be unlocked only with your connection's own token, which the server doesn't store. The key is sent only to api.data.gov.in, to run your requests.</li>`
}
<li><strong>Logs</strong>: each sign-in and each tool call, with your email, the tool, timings, the number of records and whether the cache answered. Never your key, and never what you asked data.gov.in for.</li>
<li><strong>Cached results</strong>: public data.gov.in records are cached for up to an hour and shared between users, since they're the same for everyone. They carry no user details.</li>
</ul>
<p>Your connection lasts until you disconnect the server in your MCP client, until it goes unused for a year, or until the administrator revokes it. Ask the administrator of this server to remove your connection, your saved key or your logs.</p>`;

function errorPage(message: string, status = 400): Response {
  return html(page("Sign-in failed", `<h1>Sign-in failed</h1><p>${escape(message)}</p>`), new Headers(), status);
}

function redirect(headers: Headers, location: string): Response {
  headers.set("Location", location);
  return new Response(null, { status: 302, headers });
}

async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const randomToken = () => crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");

/** Whether this verified Google identity may sign in. */
export function isAllowed(env: AuthEnv, id: { email: string; hd?: string }): boolean {
  const email = id.email.toLowerCase();
  if (list(env.BLOCKED_EMAILS).includes(email)) return false;
  if (list(env.ALLOWED_EMAILS).includes(email)) return true;
  if (!id.hd) return false; // consumer accounts only through ALLOWED_EMAILS
  const domains = list(env.ALLOWED_GOOGLE_DOMAINS);
  return domains.includes("*") || domains.includes(id.hd.toLowerCase());
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const part = jwt.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Exchange Google's code and read the verified identity from the ID token. The token comes straight
 * from Google's token endpoint over TLS, which OpenID Connect Core 3.1.3.7 accepts in place of a
 * signature check; issuer, audience, expiry, nonce and email verification are still checked.
 */
async function googleIdentity(
  env: AuthEnv,
  fetchImpl: typeof fetch,
  code: string,
  verifier: string,
  nonce: string,
  redirectUri: string,
): Promise<Identity | null> {
  const res = await fetchImpl(GOOGLE_TOKEN, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: env.GOOGLE_CLIENT_ID!,
      client_secret: env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const idToken = ((await res.json()) as { id_token?: string }).id_token;
  const c = idToken ? decodeJwtPayload(idToken) : null;
  if (!c) return null;
  const now = Math.floor(Date.now() / 1000);
  const ok =
    GOOGLE_ISSUERS.has(String(c.iss)) &&
    c.aud === env.GOOGLE_CLIENT_ID &&
    typeof c.exp === "number" &&
    c.exp > now &&
    c.nonce === nonce &&
    c.email_verified === true &&
    typeof c.sub === "string" &&
    typeof c.email === "string";
  if (!ok) return null;
  return { sub: c.sub as string, email: (c.email as string).toLowerCase(), hd: typeof c.hd === "string" ? c.hd.toLowerCase() : undefined };
}

/** Finish the authorization with this key: the client gets its code and the grant carries the key. */
async function connect(oauth: OAuthHelpers, authRequest: AuthRequest, headers: Headers, id: Identity, key: string, how: "entered" | "saved"): Promise<Response> {
  const props: AuthProps = { email: id.email, ...(id.hd ? { hd: id.hd } : {}), dataGovKey: key };
  const { redirectTo } = await oauth.completeAuthorization({
    request: authRequest,
    userId: userIdFor(id.sub),
    metadata: { email: id.email, hd: id.hd ?? null },
    scope: authRequest.scope,
    props,
  });
  console.log(JSON.stringify({ event: "signin", email: id.email, key: how }));
  return redirect(headers, redirectTo);
}

/** Revoke every grant the user has (every connected MCP client). Returns how many were revoked. */
async function revokeAll(oauth: OAuthHelpers, userId: string): Promise<number> {
  let revoked = 0;
  let cursor: string | undefined;
  do {
    const listed = await oauth.listUserGrants(userId, { limit: 100, ...(cursor ? { cursor } : {}) });
    for (const grant of listed.items) {
      await oauth.revokeGrant(grant.id, userId);
      revoked++;
    }
    cursor = listed.cursor;
  } while (cursor);
  return revoked;
}

/** Handles /authorize, /callback, /apikey and /. `fetchImpl` reaches Google and data.gov.in (tests inject a stand-in). */
export async function handleAuthUi(
  request: Request,
  env: AuthEnv & Partial<SavedKeyEnv>,
  oauth: OAuthHelpers,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const callbackUrl = new URL("/callback", url.origin).href;
  try {
    // 1. Consent.
    if (url.pathname === "/authorize" && request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest); // first: a failed lookup leaves nothing in KV
      const consent = await oauth.beginConsent(authRequest);
      return html(consentPage(details, consent.handle), consent.headers);
    }

    if (url.pathname === "/authorize" && request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return errorPage("Google sign-in isn't configured on this server.", 500);
      const approved = await oauth.approveConsent(request, handle);

      // 2. Google.
      const verifier = randomToken();
      const nonce = randomToken();
      // The box on the consent page: show the key page even if a key is saved, to replace or remove it.
      const newKey = form.get("new_key") === "1";
      const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier, nonce, newKey }, headers: approved.headers });
      const domains = list(env.ALLOWED_GOOGLE_DOMAINS).filter((d) => d !== "*");
      const google = new URL(GOOGLE_AUTHORIZE);
      google.search = new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID,
        redirect_uri: callbackUrl,
        response_type: "code",
        scope: "openid email",
        state,
        nonce,
        code_challenge: await s256(verifier),
        code_challenge_method: "S256",
        prompt: "select_account",
        // A hint for Google's account picker only; the domain is checked on the verified claim below.
        ...(domains.length === 1 && !list(env.ALLOWED_EMAILS).length ? { hd: domains[0]! } : {}),
      }).toString();
      return redirect(headers, google.href);
    }

    if (url.pathname === "/callback" && request.method === "GET") {
      const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string; nonce: string; newKey?: boolean }>(request);
      const code = url.searchParams.get("code");
      if (url.searchParams.get("error") || !code) return redirect(headers, authorizationErrorRedirect(original, "access_denied"));
      const id = await googleIdentity(env, fetchImpl, code, data.verifier, data.nonce, callbackUrl);
      if (!id) return errorPage("Google sign-in couldn't be verified. Start again from your app.");
      if (!isAllowed(env, id)) {
        console.warn(JSON.stringify({ event: "signin_refused", hd: id.hd ?? null }));
        return redirect(headers, authorizationErrorRedirect(original, "access_denied", "This Google account isn't allowed on this server."));
      }
      // 3. API key. A key saved at an earlier sign-in is used as it is, without showing the key page,
      // unless data.gov.in now refuses it (it was revoked or regenerated) or the user ticked the box.
      const saved = await loadSavedKey(env, userIdFor(id.sub));
      let error: string | undefined;
      if (saved && !data.newKey) {
        if ((await checkApiKey(saved, fetchImpl)) !== "refused") return connect(oauth, original, headers, id, saved, "saved");
        console.warn(JSON.stringify({ event: "saved_key_refused", email: id.email }));
        error = "data.gov.in no longer accepts the key saved for your account. Enter your current key.";
      }
      // A fresh browser-bound, single-use transaction carries the identity to the form.
      const form: KeyForm = { ...id, ...(saved ? { hint: keyHint(saved) } : {}) };
      const next = await oauth.beginUpstream(original, { data: form, headers });
      return html(keyPage(id.email, next.state, { error, hint: form.hint, saving: savedKeysEnabled(env) }), next.headers);
    }

    if (url.pathname === "/apikey" && request.method === "POST") {
      const form = await request.formData();
      const state = String(form.get("state") ?? "");
      // finishUpstream reads `state` from the URL: hand it a copy that carries the form's state and the
      // browser's cookies, so the handle never appears in a logged URL.
      const resumeUrl = new URL("/apikey", url.origin);
      resumeUrl.searchParams.set("state", state);
      const resumed = await oauth.finishUpstream<KeyForm>(new Request(resumeUrl, { headers: request.headers }));
      const { hint, ...id } = resumed.data;

      if (form.get("action") === "forget") {
        // Remove the saved key and close every connection that carries it. The client's pending
        // sign-in is left unfinished: there is no key to finish it with.
        const userId = userIdFor(id.sub);
        await deleteSavedKey(env, userId);
        const closed = await revokeAll(oauth, userId);
        console.log(JSON.stringify({ event: "saved_key_removed", email: id.email, connections_closed: closed }));
        return html(
          page(
            "Key removed",
            `<h1>Your key is removed</h1>
<p>The data.gov.in key saved for <strong>${escape(id.email)}</strong> is deleted from this server, and ${closed === 1 ? "1 connection" : `${closed} connections`} to it are closed.</p>
<p>You can close this tab. To use this server again, connect it in your MCP client and enter a key.</p>`,
          ),
          resumed.headers,
        );
      }

      const key = String(form.get("api_key") ?? "").trim();

      let problem: string | undefined;
      if (!/^[A-Za-z0-9]{20,128}$/.test(key)) problem = "That doesn't look like a data.gov.in API key. Paste the key exactly as data.gov.in shows it.";
      else if ((await checkApiKey(key, fetchImpl)) === "refused") problem = "data.gov.in refused that key. Check it in your data.gov.in account and paste it again.";
      if (problem) {
        const retry = await oauth.beginUpstream(resumed.request, { data: resumed.data, headers: resumed.headers });
        return html(keyPage(id.email, retry.state, { error: problem, hint, saving: savedKeysEnabled(env) }), retry.headers, 400);
      }

      // Saved first, so every later sign-in (another app, another computer) skips this page. If saving
      // fails, this connection still works: the grant carries the key too.
      await saveKey(env, userIdFor(id.sub), id.email, key);
      return connect(oauth, resumed.request, resumed.headers, id, key, "entered");
    }
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return errorPage(error.description ?? "This sign-in request isn't valid. Start again from your app.");
    if (error instanceof CimdFetchError) return errorPage("This app could not be verified: its client metadata could not be fetched.");
    throw error;
  }

  if (url.pathname === "/" && request.method === "GET") {
    return html(page("data.gov.in MCP server", `<h1>data.gov.in MCP server</h1>
<p>Add this server to your MCP client (such as Claude or Codex) with the URL <code>${escape(url.origin)}/mcp</code>. You sign in with Google and enter your data.gov.in API key once, in the browser. After that, the connection stays signed in.</p>
<p><a href="/privacy">Privacy</a></p>`));
  }
  if (url.pathname === "/privacy" && request.method === "GET") return html(page("Privacy", privacy(savedKeysEnabled(env))));
  return new Response("Not found\n", { status: 404 });
}

export type { AuthRequest };
