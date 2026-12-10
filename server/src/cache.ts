/**
 * Read-through caching for data.gov.in results, runtime-agnostic.
 *
 * Two tiers:
 *   L1  MemoryCache   in this process or Worker isolate: sub-millisecond, bounded, lost on eviction.
 *   L2  any CacheStore (on Workers, the Cache API: per data center, free, survives isolates).
 *
 * Values are the already-trimmed results the tools return, never raw upstream bodies, and
 * keys are built from the dataset id and query only, so the API key can't reach a cache.
 */

export interface CacheStore {
  get(key: string): Promise<CachedValue | undefined>;
  put(key: string, value: CachedValue, ttlSeconds: number): Promise<void>;
}

export interface CachedValue {
  /** The result object. Treat it as immutable: every hit shares it. */
  data: Record<string, unknown>;
  /** When it was fetched from data.gov.in (ms since epoch). */
  fetchedAt: number;
}

interface Entry {
  value: CachedValue;
  expires: number;
  bytes: number;
}

/** A bounded LRU with per-entry expiry. Size is the JSON length of each value, an estimate. */
export class MemoryCache implements CacheStore {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;

  constructor(
    private readonly maxEntries = 500,
    private readonly maxBytes = 16 * 1024 * 1024,
    private readonly now: () => number = Date.now,
  ) {}

  async get(key: string): Promise<CachedValue | undefined> {
    return this.getSync(key);
  }

  getSync(key: string): CachedValue | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= this.now()) {
      this.delete(key, entry);
      return undefined;
    }
    // Move to the most-recently-used end.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  async put(key: string, value: CachedValue, ttlSeconds: number, bytes?: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    const size = bytes ?? JSON.stringify(value.data).length;
    if (size > this.maxBytes / 4) return; // one huge page shouldn't flush everything else
    const old = this.entries.get(key);
    if (old) this.delete(key, old);
    this.entries.set(key, { value, expires: this.now() + ttlSeconds * 1000, bytes: size });
    this.bytes += size;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value, this.entries.get(oldest.value)!);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  private delete(key: string, entry: Entry) {
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }
}

export type CacheStatus = "memory" | "edge" | "miss" | "shared";

/**
 * L1 + optional L2, plus request coalescing: concurrent misses for one key share a single
 * upstream call. A waiter never trusts a shared call blindly: on Workers a promise started by
 * another request can stall if that request is torn down, so each waiter gives up after
 * `coalesceWaitMs` and fetches for itself.
 */
export class TieredCache {
  private readonly inflight = new Map<string, Promise<CachedValue>>();

  constructor(
    readonly memory: MemoryCache,
    private readonly coalesceWaitMs = 25_000,
  ) {}

  async getOrLoad(
    key: string,
    ttlSeconds: number,
    load: () => Promise<Record<string, unknown>>,
    opts: { edge?: CacheStore; waitUntil?: (p: Promise<unknown>) => void } = {},
  ): Promise<{ value: CachedValue; status: CacheStatus }> {
    const hit = this.memory.getSync(key);
    if (hit) return { value: hit, status: "memory" };

    const pending = this.inflight.get(key);
    if (pending) {
      const shared = await within(pending, this.coalesceWaitMs);
      if (shared) return { value: shared, status: "shared" };
    }

    const run = (async (): Promise<{ value: CachedValue; status: CacheStatus }> => {
      if (opts.edge) {
        const fromEdge = await opts.edge.get(key).catch(() => undefined);
        if (fromEdge) {
          const remaining = Math.floor(ttlSeconds - (Date.now() - fromEdge.fetchedAt) / 1000);
          if (remaining > 0) {
            await this.memory.put(key, fromEdge, remaining);
            return { value: fromEdge, status: "edge" };
          }
        }
      }
      const value: CachedValue = { data: await load(), fetchedAt: Date.now() };
      const json = JSON.stringify(value);
      await this.memory.put(key, value, ttlSeconds, json.length);
      if (opts.edge) {
        const write = opts.edge.put(key, value, ttlSeconds).catch(() => undefined);
        if (opts.waitUntil) opts.waitUntil(write);
        else await write;
      }
      return { value, status: "miss" };
    })();

    const shared = run.then((r) => r.value);
    // Waiters handle their own failures; this copy must never surface as an unhandled rejection
    // (on Node that would end the process).
    const settled = shared.catch(() => undefined);
    this.inflight.set(key, shared);
    // Keep the originating request alive until the shared load settles, so waiters aren't stranded.
    opts.waitUntil?.(settled);
    try {
      return await run;
    } finally {
      if (this.inflight.get(key) === shared) this.inflight.delete(key);
    }
  }
}

/** The promise's value, or undefined if it rejects or takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => (timer = setTimeout(resolve, ms, undefined)));
  return Promise.race([promise.catch(() => undefined), timeout]).finally(() => timer !== undefined && clearTimeout(timer as never));
}

/** SHA-256 hex of a string, for compact cache keys. Uses Web Crypto, available on Node 20+ and Workers. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
