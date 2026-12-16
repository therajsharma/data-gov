# data-gov-in MCP server (v3)

An MCP server for India's Open Government Data API, `api.data.gov.in`. One TypeScript core, two entries:

- **Cloudflare Worker** (`src/worker.ts`): a remote, stateless MCP server at `/mcp`, behind OAuth 2.1. Users sign in with Google (allowed Workspace domains and listed addresses), then enter their own data.gov.in API key once, in the browser. Codex, the Claude Code plugin, claude.ai, Desktop, mobile and Cowork all connect to it; nothing is set up on the user's computer.
- **stdio** (`src/stdio.ts`): the local server, as in v2, kept for offline use and as a fallback.

Built on the official MCP TypeScript SDK v2 (`@modelcontextprotocol/server` 2.4.0), spec 2026-07-28 with the stateless 2025-era fallback, and `@cloudflare/workers-oauth-provider` 1.4.0.

## What it serves

- **`list_known_datasets`** (read-only) takes `{}` and returns the bundled registry with guidance, without calling data.gov.in.
- **`search_datasets`** (read-only) finds datasets by topic and returns IDs, publishers and reporting periods when available.
- **`resource_meta`** (read-only): a dataset's title, publisher, last update, record count and field ids.
- **`resource_data`** (read-only): records, with exact-match filters, a field list, sorting and paging. By default the result is compact: `columns` once, then `rows`, one array per record (`format: "records"` gives one object per record). Results are kept under about 20,000 tokens (`MAX_RESULT_TOKENS`), below the 25,000 at which Claude's apps move a result to a file; past that they are trimmed and paged with `next_offset`. Text-field sorts fall back to the `.keyword` sub-field and the server remembers which fields need it.
- **`resource_summary`** (read-only): count, min, quartiles, median, max and mean of one number field, grouped by up to 3 fields, over every record matching the filters. The server pages through data.gov.in itself (up to 10,000 records, 10 pages, 3 at a time), so "median onion price by state today" is one small answer.
- **Skill `indian-economic-data`** over the MCP Skills extension. The plugin ships the skill itself and sends `X-Data-Gov-In-Skills: off`, so it isn't listed twice (`DATA_GOV_MCP_SKILLS=off` on stdio).

All five tools declare output schemas. Direct clients such as Codex can connect to the hosted `/mcp` URL with OAuth. They need no plugin headers. The server exposes `skill://indian-economic-data/SKILL.md` and `data-gov-in://datasets/known`. Clients that never read those resources still get dataset-specific `guidance` when they call `resource_meta` for a known ID.

Metadata, record pages and summaries include a `citation` with a credential-free API endpoint, resource ID, retrieval time and available title, publisher and update date. The endpoint requires a key to query. Retrieval time does not identify the reporting period.

For record pages and summaries, `coverage.complete` indicates whether this result covers all matching rows before numeric exclusions. It is null if the total is unknown. On a page, `records_read` counts rows returned after trimming. For summaries, check `excluded_values` and `groups_omitted` separately. Omitted groups still contribute to the overall statistics.

Search reports `catalog_updated_at` (legacy `updated`). Check `resource_updated_at` (legacy `updated_date`) and the known `reporting_period` in metadata before using a dataset. Citations preserve `publisher_hierarchy`. On an empty result, `suggestions` can propose a dataset-specific spelling without changing the filter.

For summaries, `coverage.reason` distinguishes `user_limit` (raise or omit `max_rows`), `server_limit` (partition above 10,000 rows) and `upstream_shortfall`. Record pages trimmed for size report `output_limit`. Quartiles use linear interpolation at zero-based position `(n - 1) * p` (Type 7, Excel QUARTILE.INC). Mean and quartiles are rounded to two decimal places. Min and max retain their input precision.

Edit dataset guidance in `src/guidance.json`, then run `node scripts/skill-guidance.mjs` from the server directory. This updates the dataset table and mandi advice in the shared skill. The release check detects drift. Keep search labels and matching rules in `src/catalog.ts`.

## Historical Kerala mandi queries

Both spellings can occur on the same day. An exact filter can be complete for its spelling and still miss markets. For combined observations, pass this to `resource_summary`:

```json
{
  "resource_id": "35985678-0d79-46b4-9ed6-6f13308a1d24",
  "filters": {"State": "Kerala", "Commodity": "Onion", "Arrival_Date": "01/04/2026"},
  "resolve_aliases": true,
  "value_field": "Modal_Price"
}
```

Either spelling works. Only this dataset and field currently have a verified alias set. The option defaults to false. Combined `resource_data` pages use one offset across Kerala then Keralam. Omit `sort` and include State in the requested fields to see the original spelling. State groups use Kerala. Every row is retained, including equal values. Check `filter_resolution.matching_records_by_value` and `coverage` before interpreting a result. The summary uses at most 10 data requests and 10,000 observations across both partitions. A partial summary reflects the first retrieved rows and may disproportionately represent one spelling. Never average subgroup medians.

Prefer verified `reporting_period` to raw `catalog_period` (legacy `period`). Search `registry_fields` identifies fallback metadata, including snapshot dates for historical series. Citations mark registry additions with `publisher_source`. Check `guidance.field_units` before calculations. Pollutant readings lack a confirmed scale. Do not infer a common unit from the dataset title.

## Speed and caching

| Tier | Where | Default lifetime |
| --- | --- | --- |
| Memory (LRU, 500 entries, 16 MB) | each Worker isolate or stdio process | meta 1 h, data 30 min |
| Cache API | each Cloudflare data center (Worker only) | same |
| data.gov.in | India | n/a |

Current mandi and live air quality use at most 900 seconds for metadata, records and summaries. Shorter configured lifetimes still apply. Identical calls in flight share one upstream request. Cache keys and values never contain an API key. The cache is shared between users, since data.gov.in data is public and the same for every key; a miss is fetched with the calling user's own key. TTLs are set with `CACHE_TTL_META_S` and `CACHE_TTL_DATA_S`. The tool list carries a one-hour public cache hint (2026-07-28 `ttlMs`/`cacheScope`).

## Security

- OAuth 2.1 with PKCE, Client ID Metadata Documents (CIMD) and, for older clients, Dynamic Client Registration. Tokens are bound to this server's `/mcp` resource.
- Sign-in is Google OpenID Connect (scopes `openid email`, PKCE, nonce, ID token checked for issuer, audience, expiry, nonce and a verified email). Who gets in: anyone whose Workspace domain (`hd`) is in `ALLOWED_GOOGLE_DOMAINS` (`*` for any Workspace domain), plus the addresses in `ALLOWED_EMAILS`, which may be consumer Gmail. Everyone else is sent back with `access_denied`.
- Each user's data.gov.in key is entered after their first sign-in and checked once against data.gov.in (refused keys are turned away; if data.gov.in can't be reached the key is accepted). It is saved against the user's Google account id in KV, encrypted with AES-256-GCM under `DATAGOV_KEY_SECRET` (src/saved-keys.ts), and also carried in the user's grant, which the OAuth library encrypts with a key derived from the user's own token. Later sign-ins reuse the saved key and skip the key page. There is no shared server key. To replace or remove the key, a user reconnects and ticks the box on the consent page.
- Connections last until unused for a year (`refreshTokenIdleTTL`), dynamically registered clients for two (`clientRegistrationTTL`). Every token refresh also brings the grant's key in step with the saved one (`tokenExchangeCallback`). See "How long people stay signed in" in DEPLOY.md.
- The key is a query parameter upstream, so it is never logged, never in an error, never in a cache key, and **Workers traces stay off** (`wrangler.jsonc`), because trace spans record outbound URLs. The key form posts the sign-in handle in the body, not the URL.
- Sign-in and key pages send a strict CSP, `X-Frame-Options: DENY`, `no-store` and `no-referrer`. `/privacy` says what the server keeps.
- Per-user rate limit on tool calls (120 a minute per Cloudflare location), request bodies capped at 64 KiB, inputs bounded, browser `Origin` checked.
- The only data host is `api.data.gov.in`; redirects are refused.

## Develop and test

```bash
npm ci
npm test              # Node core tests + workerd tests under `wrangler dev` (local, fake data.gov.in)
npm run bench         # per-request CPU of the HTTP path
DATA_GOV_API_KEY=... npm run test:live   # stdio build against the real data.gov.in
npm run build         # type-check, stdio bundle (build/index.mjs), Worker dry-run bundle
npm run package -- --url https://<worker>   # the remote plugin: points at the Worker, ships the skill
npm run package       # the local stdio plugin and .mcpb (after npm run build:stdio)
```

`npm test` starts three local `wrangler dev` instances: the test-only `/mcp` path with a fake data.gov.in (`wrangler.test.jsonc`), the real Worker (`wrangler.jsonc`), and the real Worker with fake Google and data.gov.in endpoints (`wrangler.auth-test.jsonc`), which runs the whole sign-in, key entry, token exchange and a tool call with the user's key. The two test configs are for tests only. Never deploy them.

## Deploy

See [DEPLOY.md](DEPLOY.md).

## Environment

| Name | Where | Meaning |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | secrets | The Google OAuth client used for sign-in. |
| `ALLOWED_GOOGLE_DOMAINS` | var | Workspace domains whose users may sign in, comma-separated, or `*` for any Workspace domain. |
| `ALLOWED_EMAILS` | var | Individual Google accounts allowed whatever their domain, comma-separated. |
| `BLOCKED_EMAILS` | var | Google accounts refused even when their domain is allowed, comma-separated. Checked on every request. |
| `DATAGOV_KEY_SECRET` | secret | At least 32 characters. Encrypts the data.gov.in keys saved against users' Google accounts. Without it keys aren't saved. |
| `PUBLIC_URL` | var | The canonical origin, once known. Defaults to the request's origin. |
| `ALLOWED_ORIGINS` | var | Extra browser origins for `/mcp`. claude.ai and claude.com are allowed by default. |
| `CACHE_TTL_META_S`, `CACHE_TTL_DATA_S` | var | Cache lifetimes in seconds. |
| `DATA_GOV_API_KEY` | stdio env | The local server's key. Not used by the Worker. |
| `DATA_GOV_MCP_SKILLS` | stdio env | `off` stops serving the skill (the plugin ships it). |
