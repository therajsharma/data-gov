# Changelog

Server (Cloudflare Worker) and Claude Code plugin share one version. A plugin release always follows a
server deploy of the same version.

## 3.6.0

- Opt in to combined Kerala and Keralam historical mandi queries with `resolve_aliases`. The server keeps exact matching by default, warns on overlapping spellings and preserves all observations.
- Report matched spellings and counts. Calculate combined statistics from raw values under one shared budget.
- Add field units and provenance, distinguish verified periods from catalogue dates, and fill known search hits from the registry.
- Cap intraday mandi and air-quality caches at 15 minutes. Refresh historical guidance, empty-result suggestions and sampling notes.

## 3.5.0

- List all verified IDs and dataset guidance with `list_known_datasets`, including on clients without MCP resources.
- Suggest the stored mandi spelling Keralam on empty Kerala queries. Keep exact matching and dataset-specific field names.
- Separate catalogue and resource dates, reporting periods and publisher hierarchy in citations and discovery results.
- Explain partial coverage and how to request more records. Document inclusive quartiles and rounding in summaries.

## 3.4.0

- Include known dataset guidance in metadata, even for clients without skill discovery.
- Add citations to metadata, pages and summaries, and report coverage, exclusions and omitted groups.
- Clarify client sign-in and recovery messages. Keep the Claude plugin headers and bundled skill unchanged.

## 3.3.0

- New tool `search_datasets`: find data.gov.in datasets by a few words and get their resource IDs,
  publisher, coverage period and last update. Uses data.gov.in's own catalogue search, needs no API key
  and costs no quota. Results with every word come first; datasets this server knows well come first,
  with a note on their quirks. If the search is down, the known datasets that match still answer.
- `resource_meta` now includes one sample record, so the spelling, units and date format that filters
  must match are visible before the first query.
- The datasets this server knows well are listed as an MCP resource (`data-gov-in://datasets/known`).
- The plugin sends its version (`X-Data-Gov-In-Plugin`). When a plugin is a minor version or more behind
  the server, the first results of a session carry a notice asking the user to update it.
- New public `/healthz` (version, and with `?deep=1` whether the Worker reaches api.data.gov.in and the
  dataset search, and where it runs), used by the release workflow and the monitor.
- Skill: the workflow starts with `search_datasets`; five more known datasets (national accounts, air
  quality, crop production, rainfall, pincodes).
- Config: `preview_urls` on (each uploaded version is testable before it takes traffic), and the
  `CF_VERSION_METADATA` binding.

## 3.2.1

- Placement moved to the GCP Delhi region (`gcp:asia-south2`); the hostname hint never moved the Worker.
- Skill: Kerala is stored as "Keralam".

## 3.2.0

- Sign in once: the data.gov.in key is saved encrypted against the Google account, and connections last
  a year from their last use.

## 3.1.1

- Exact-match filters through the `.keyword` sub-field, close-value hints when nothing matches, retries
  that rotate the parameter order.

## 3.1.0

- `resource_summary`, compact rows, a 20,000-token result cap, and retries of Cloudflare 52x errors.
