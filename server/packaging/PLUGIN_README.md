# data.gov.in plugin

India's Open Government Data (`api.data.gov.in`) for Claude Code.

- **MCP server `data-gov-in`** with three read-only tools: `resource_meta` (a dataset's fields, publisher and last update), `resource_data` (records, with filters, a field list, sorting and paging) and `resource_summary` (counts, medians and other statistics by group, such as prices by state).
- **Skill `data-gov-in:indian-economic-data`**: the workflow and known dataset IDs (mandi prices, CPI-C).

## Install

In a Claude Code session:

```text
/plugin marketplace add /path/to/marketplace
/plugin install data-gov-in@data-gov-in-local
```

Claude Code asks for your data.gov.in API key when the plugin is enabled. The key is masked as you type it, kept in the system keychain (not in `settings.json`), and passed to the server as `DATA_GOV_API_KEY`. To change it later, run `/plugin configure data-gov-in`.

Needs Node 20 or later on your `PATH`. The server talks only to `api.data.gov.in`.
