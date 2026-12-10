/**
 * Each user's data.gov.in key, saved against their Google account so that signing in again (a new
 * computer, a second Claude app, a connection that lapsed) needs only a Google click, not the key.
 *
 * Stored in the OAuth KV namespace under `user-key:google-<sub>` (Google's stable account id, not the
 * email), encrypted with AES-256-GCM under a key derived from the Worker secret DATAGOV_KEY_SECRET.
 * The record's own KV name is bound in as associated data, so a record copied to another user's name
 * doesn't decrypt. KV metadata holds only the email and the date, so an administrator can find a
 * user's record with `wrangler kv key list --prefix user-key:` without decrypting anything.
 *
 * Without the secret, or if it changes, nothing is saved or read: users enter their key at each new
 * sign-in, as before. Nothing here throws: a failure costs the user a key prompt, never a sign-in.
 */

export interface SavedKeyEnv {
  OAUTH_KV: KVNamespace;
  /** Worker secret, at least 32 characters, e.g. `openssl rand -base64 32`. */
  DATAGOV_KEY_SECRET?: string;
}

export interface SavedKeyMeta {
  email: string;
  saved: string;
}

const PREFIX = "user-key:";
const SALT = new TextEncoder().encode("data-gov-in-mcp saved data.gov.in keys v1");
const derived = new Map<string, Promise<CryptoKey>>();

const b64u = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** The KV name of a user's saved key. `userId` is the grant's user id, `google-<sub>`. */
export const savedKeyName = (userId: string) => PREFIX + userId;

export function savedKeysEnabled(env: Partial<SavedKeyEnv>): env is SavedKeyEnv & { DATAGOV_KEY_SECRET: string } {
  return Boolean(env.OAUTH_KV && env.DATAGOV_KEY_SECRET && env.DATAGOV_KEY_SECRET.length >= 32);
}

function aesKey(secret: string): Promise<CryptoKey> {
  let key = derived.get(secret);
  if (!key) {
    key = crypto.subtle
      .importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"])
      .then((material) =>
        crypto.subtle.deriveKey(
          { name: "HKDF", hash: "SHA-256", salt: SALT, info: new TextEncoder().encode("aes-256-gcm") },
          material,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt"],
        ),
      );
    derived.set(secret, key);
  }
  return key;
}

const log = (event: string, extra: Record<string, unknown> = {}) => console.warn(JSON.stringify({ event, ...extra }));

/** The user's saved key, or undefined if there is none, it can't be read, or saving is off. */
export async function loadSavedKey(env: Partial<SavedKeyEnv>, userId: string): Promise<string | undefined> {
  if (!savedKeysEnabled(env)) return undefined;
  const name = savedKeyName(userId);
  try {
    const record = await env.OAUTH_KV.get<{ v: number; iv: string; ct: string }>(name, "json");
    if (!record || record.v !== 1) return undefined;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64u(record.iv), additionalData: new TextEncoder().encode(name) },
      await aesKey(env.DATAGOV_KEY_SECRET),
      unb64u(record.ct),
    );
    return new TextDecoder().decode(plain);
  } catch (e) {
    // A changed secret or a damaged record: the user is asked for their key again, which rewrites it.
    log("saved_key_unreadable", { message: String(e).slice(0, 200) });
    return undefined;
  }
}

/** Save (or replace) the user's key. Returns whether it was saved. */
export async function saveKey(env: Partial<SavedKeyEnv>, userId: string, email: string, apiKey: string): Promise<boolean> {
  if (!savedKeysEnabled(env)) return false;
  const name = savedKeyName(userId);
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(name) },
        await aesKey(env.DATAGOV_KEY_SECRET),
        new TextEncoder().encode(apiKey),
      ),
    );
    const metadata: SavedKeyMeta = { email, saved: new Date().toISOString().slice(0, 10) };
    // No expiration: the key stays until the user replaces or removes it, or an administrator deletes it.
    await env.OAUTH_KV.put(name, JSON.stringify({ v: 1, iv: b64u(iv), ct: b64u(ct) }), { metadata });
    return true;
  } catch (e) {
    log("saved_key_write_failed", { message: String(e).slice(0, 200) });
    return false;
  }
}

export async function deleteSavedKey(env: Partial<SavedKeyEnv>, userId: string): Promise<void> {
  if (env.OAUTH_KV) await env.OAUTH_KV.delete(savedKeyName(userId));
}

/** The last four characters, to show which key is saved without showing the key. */
export const keyHint = (apiKey: string) => apiKey.slice(-4);
