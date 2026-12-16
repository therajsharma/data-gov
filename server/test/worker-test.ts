/**
 * TEST-ONLY Worker: the real /mcp code path on workerd, without OAuth, with a fake upstream.
 * Never deploy this. It's run by `wrangler dev -c wrangler.test.jsonc` from scripts/run-tests.mjs.
 */
import { serveMcp, type McpEnv } from "../src/worker-mcp.js";
import { createFakeUpstream } from "./fake-upstream.js";

const KEY = "test-key-0123456789";
const fake = createFakeUpstream(KEY);

export default {
  async fetch(request: Request, env: McpEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__stats") return Response.json(fake.stats);
    if (url.pathname === "/__edge") {
      // What the Cache API holds for a cache key (the same key URL scheme as EdgeCache).
      const key = url.searchParams.get("key") ?? "";
      const hit = await (await caches.open("data-gov-in")).match(`${url.origin}/__cache/${encodeURIComponent(key)}`);
      return hit ? new Response(await hit.text(), { headers: { "x-cache-control": hit.headers.get("Cache-Control") ?? "" } }) : new Response("", { status: 404 });
    }
    if (url.pathname === "/mcp") return serveMcp(request, env, ctx, { user: request.headers.get("X-Test-User") ?? "tester", apiKey: KEY, upstreamFetch: fake.fetch });
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<McpEnv>;
