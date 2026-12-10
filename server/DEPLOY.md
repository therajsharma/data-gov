# Deploying to Cloudflare Workers

Run these on the Mac, in this folder. Nothing here has been run yet.

## How sign-in works for users

1. A user installs the plugin (or adds the URL as a custom connector in claude.ai) and connects.
2. The browser opens the server's consent page, then Google sign-in.
3. The server lets them in if their Workspace domain is in `ALLOWED_GOOGLE_DOMAINS` (or the list is `*`), or their address is in `ALLOWED_EMAILS`. Anyone else is sent back with "access denied".
4. The first time, they paste their own data.gov.in API key. The server checks it once with data.gov.in and saves it encrypted against their Google account (and in the connection).
5. From then on every call uses their key. Nothing is installed or configured on their computer.

## How long people stay signed in

- A connection lasts until it goes unused for a year. Claude refreshes its token whenever it uses the server (access tokens last an hour), and each refresh restarts the year. Before 3.2.0 this was 30 days; connections made then move to a year at their next refresh.
- Apps that registered themselves with the server (dynamic client registration) stay registered for two years from their last use, so a registration never lapses before its connections. The library default, 90 days, would have ended an idle user's connection first.
- Nothing depends on Google after sign-in. Google is asked once who the user is, and its tokens are discarded, so Google's own token lifetimes (including the 7-day limit for apps in Testing) don't apply.
- If a connection does end (the user removes and re-adds the server, signs out of Claude, moves to a new computer, or a year passes), signing in again takes one Google click: the saved key is reused and the key page is skipped. The key page comes back only if data.gov.in now refuses the saved key.
- To replace or remove a saved key, a user reconnects and ticks "Enter a new data.gov.in API key this time, or remove the one saved for your account" on the first page. Removing deletes the key and closes all of that user's connections.

The allowlist and `BLOCKED_EMAILS` are checked on every request, so removing a domain, or blocking an address, cuts those users off at once, however long their connection would otherwise last.

## Cost

- **Workers Free**: 100,000 requests a day and 10 ms of CPU per request. Measured CPU per MCP request is about 1 ms (p99 under 7 ms), but the first request in a fresh isolate can take about 20 ms, so Free may occasionally refuse one.
- **Workers Paid**: $5 a month for the account, with 10 million requests and 30 million CPU-ms included, and no 10 ms cap. Recommended once other people use it.
- **KV** (OAuth storage): Free gives 100,000 reads and 1,000 writes a day. Each MCP request reads one token. Writes happen at sign-in (a handful) and when a client refreshes its token, about two an hour per active user. So Free covers roughly 500 active user-hours a day. Paid includes 10 million reads and 1 million writes a month.
- **Google sign-in**: no charge.
- **Cache API**: no separate charge. **Rate Limiting binding**: no price listed on its docs page.
- **Workers Logs**: new observability pricing since 1 December 2026, with allowances shared across the account. Lower `head_sampling_rate` in `wrangler.jsonc` if volume grows.

## Steps

1. Install and sign in to Cloudflare:

   ```bash
   npm ci
   npx wrangler login
   ```

2. Deploy once to learn the URL. Wrangler creates the `OAUTH_KV` namespace on this first deploy. Sign-in won't work yet.

   ```bash
   npx wrangler deploy
   ```

   It prints `https://data-gov-in-mcp.<your-subdomain>.workers.dev`. Put that origin in `PUBLIC_URL` in `wrangler.jsonc`.

3. Create the Google OAuth client in the Google Cloud console (<https://console.cloud.google.com/auth/overview>), in your Google Cloud project. Google offers no API for this:
   - **Audience**: *External* if more than one Workspace domain or any Gmail address may sign in. *Internal* only works when every user is in your own Workspace organization.
   - **Data access**: add only the `openid` and `.../auth/userinfo.email` scopes. Google treats these as non-sensitive. Per Google's audience help page, apps that ask only for name, email and profile show users no warning, and their sign-ins don't expire after 7 days, even in Testing. Publish the app (*In production*) all the same, and follow what the console asks for.
   - **Clients** > Create client > *Web application*. Authorized redirect URI: the Worker's URL followed by `/callback`, for example `https://data-gov-in-mcp.<your-subdomain>.workers.dev/callback`.
   - Keep the page open: Google shows the client secret only once, at creation. Paste the ID and secret straight into step 5.
   - Users see the project's app name (Branding page) on Google's sign-in screen, so check it reads as this server.

4. Choose who may sign in, in `wrangler.jsonc` under `vars`:

   ```jsonc
   "ALLOWED_GOOGLE_DOMAINS": "yourcompany.com,partner.org",   // or "*" for any Workspace domain
   "ALLOWED_EMAILS": "someone@gmail.com",                     // individuals, whatever their domain
   ```

   With exactly one domain and no addresses, Google's account picker is limited to that domain.

5. Set the secrets. Each command prompts for the value, so nothing lands in shell history. There is no data.gov.in secret: each user brings their own key.

   ```bash
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   openssl rand -base64 32 | npx wrangler secret put DATAGOV_KEY_SECRET
   ```

   `DATAGOV_KEY_SECRET` encrypts the keys saved against users' Google accounts. Without it, keys aren't saved and every new sign-in asks for the key. If it is ever changed or lost (for example, the Worker is recreated), saved keys can't be read and each user pastes their key once more; nothing else breaks. Keep a copy in a password manager if you want to avoid that.

6. Deploy again with `PUBLIC_URL` and the allowlist set:

   ```bash
   npx wrangler deploy
   ```

7. Check it:

   ```bash
   curl -s https://<worker>/.well-known/oauth-protected-resource/mcp
   curl -si -X POST https://<worker>/mcp | head -5    # expect 401 with a Bearer challenge
   ```

   Then open `https://<worker>/privacy`, which tells users what the server keeps. It should say the key is "saved encrypted against your Google account"; if it doesn't, `DATAGOV_KEY_SECRET` is missing or shorter than 32 characters.

8. Build the plugin that points at the Worker, and share it:

   ```bash
   npm run package -- --url https://<worker>
   ```

   This writes `dist/marketplace/` and `dist/data-gov-in-plugin-3.0.0.zip`. Put the marketplace folder in a Git repo your users can read, and they run `/plugin marketplace add <repo>` then `/plugin install data-gov-in@data-gov-in-hosted`. In claude.ai or the Desktop app, users add `https://<worker>/mcp` as a custom connector instead (or a Team/Enterprise owner adds it once for everyone).

9. Connect once yourself to try it: in Claude Code run `/mcp`, pick `data-gov-in`, authenticate, sign in with Google and paste your key.

## Change who may sign in

Edit `ALLOWED_GOOGLE_DOMAINS`, `ALLOWED_EMAILS` or `BLOCKED_EMAILS` and run `npx wrangler deploy`. Additions work for the next sign-in; removals and blocks apply to the next request. Use `BLOCKED_EMAILS` for someone who has left an allowed domain: their Google account is only checked at sign-in, so without it a connection made before they left keeps working.

To delete one user's saved key (they can also do it themselves, see above):

```bash
npx wrangler kv key list --binding OAUTH_KV --remote --prefix user-key:   # metadata shows each email
npx wrangler kv key delete --binding OAUTH_KV --remote "user-key:google-<id>"
```

## Keep keys out of traces

`wrangler.jsonc` sets `observability.traces.enabled` to `false`. Leave it off. Workers trace spans for outbound fetches record `url.full` and `url.query`, and each user's data.gov.in key is in the query string. Logs carry the user's email per tool call, never the key.

## Reaching data.gov.in from Cloudflare

api.data.gov.in is hosted by NIC in India and is not behind Cloudflare. When the Worker ran next to its callers (Anthropic's servers, outside India), its requests often failed with Cloudflare's own HTTP 521 or 523. Two things deal with that:

- `wrangler.jsonc` sets `"placement": { "region": "gcp:asia-south2" }`, a region hint that runs the Worker near Delhi, where NIC hosts api.data.gov.in. The earlier hostname hint (`"placement": { "hostname": "api.data.gov.in" }`) didn't move it: on 2026-12-09 `run_colo` stayed IAD, likely because Cloudflare's HTTP HEAD probes of api.data.gov.in fail. Placement hints are in beta. Responses carry a `cf-placement` header, but it only describes that one request, so check `run_colo` in the `upstream` log lines to see where calls from Anthropic's servers ran.
- `src/upstream.ts` retries 520-527 and 530 (and 502-504) twice, 0.5 s then 1 s apart, within the 28 s deadline.

Workers Logs have one `tool_call` line per call (with `status` and `attempts` on failures) and an `upstream` line for each data.gov.in request that needed a retry or failed, with the Cloudflare location that took the request (`colo`) and the one the Worker ran in (`run_colo`). If 52x errors persist, filter the logs on `event = upstream`. The next step would be a small relay in India.

## Release: Cloudflare deploys, GitHub publishes the plugin (from 3.3.0)

The server's source lives in `server/` of the plugin's repository, `therajsharma/data-gov`.

- **Cloudflare Workers Builds** deploys the Worker from `main` whenever a push changes `server/`. It is set up in the Cloudflare dashboard, under Workers & Pages > data-gov-in-mcp > Settings > Builds, with root directory `server`, build command `npm ci && npm run typecheck`, deploy command `npx wrangler deploy`, and build watch path `server/*`. Cloudflare keeps its own build token, so GitHub holds no Cloudflare credential.
- **CI** (`.github/workflows/ci.yml`) runs the typecheck, every test, `scripts/check-release.mjs` and a plugin build on every pull request. Merge only when it passes: merging a change under `server/` deploys it.
- **Release** (`.github/workflows/release.yml`) runs on the same pushes to `main`. It waits until production's `/healthz` reports the version in `server/package.json`, then smoke-tests production with `scripts/smoke.mjs`. If that version has no tag yet, it rebuilds `plugins/data-gov-in` from it, commits it to main (what users' Claude Code updates from), tags `vX.Y.Z` and creates a GitHub release. So the plugin is never published before its server is live and checked. If the check fails, it publishes nothing and opens an issue labelled `release`.

To release a new version: in a pull request, run `npm version x.y.z --no-git-tag-version` in `server/` and add a `## x.y.z` section to `CHANGELOG.md`. Merge it once CI passes.

If main is ever protected, let GitHub Actions push to it (the plugin commit), or the Release workflow fails after a good deploy.

The Monitor workflow runs `scripts/smoke.mjs --deep` every 30 minutes and opens an issue labelled `monitor` when the server fails twice in a row, closing it when it recovers. It runs only while the repository variable `MONITOR` is `on` (Settings > Secrets and variables > Actions > Variables), so it can be paused, and stays off until a server with `/healthz` (3.3.0 or later) is live.

`GET /healthz` reports the running version; `GET /healthz?deep=1` also says whether the Worker reaches api.data.gov.in and the dataset search, and where it runs. Both are public and need no key.

## Roll back

In the Cloudflare dashboard, Workers & Pages > data-gov-in-mcp > Deployments: choose the previous version, then Rollback. Or run `npx wrangler rollback` from a machine signed in to Cloudflare. A rollback lasts until the next push that changes `server/`. `npx wrangler delete` removes the Worker. The local stdio server and its plugin (`npm run package` without `--url`) are unaffected either way.
