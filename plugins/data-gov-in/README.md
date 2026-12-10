# data.gov.in plugin

India's Open Government Data (`api.data.gov.in`) for Claude Code, through your team's hosted server. Nothing runs on your computer, and there's no key to paste into a settings file.

- **MCP server `data-gov-in`** with four read-only tools: `search_datasets` (find datasets by topic and get their IDs), `resource_meta` (a dataset's fields, publisher, last update and a sample record), `resource_data` (records, with filters, a field list, sorting and paging) and `resource_summary` (counts, medians and other statistics by group, such as prices by state).
- **Skill `data-gov-in:indian-economic-data`**: the workflow, and the quirks of the datasets the server knows well (mandi prices today and since 2002, CPI-C, national accounts, air quality, crop production, rainfall, pincodes).

## Install

In a Claude Code session:

```text
/plugin marketplace add therajsharma/data-gov
/plugin install data-gov-in@data-gov-in-hosted
```

## Sign in, once

1. Run `/mcp`, pick `data-gov-in`, and choose to authenticate. Your browser opens.
2. Approve the connection, then sign in with Google. Use an account from a domain your admin allowed.
3. Paste your data.gov.in API key when asked. You find it in your account on data.gov.in. It's checked once with data.gov.in, then saved encrypted against your Google account, so you only paste it once.

Claude Code keeps the connection and refreshes it by itself; it lasts until it goes unused for a year. To use a different key or remove yours, clear the authentication for `data-gov-in` in `/mcp`, sign in again, and tick the box on the first page.

## Updates

Turn on auto-update once: run `/plugin`, open the **Marketplaces** tab, select `data-gov-in-hosted`, and choose **Enable auto-update**. Claude Code then updates the plugin in the background and asks you to run `/reload-plugins`.

To update by hand, run `claude plugin update data-gov-in@data-gov-in-hosted` in your shell, then `/reload-plugins` in an open session. If your copy falls a version behind the server, Claude tells you.

## Claude.ai and the Desktop app

Add the server as a custom connector with the URL `https://data-gov-in-mcp.cf-domain.workers.dev/mcp`. The same sign-in runs in the browser. There the server delivers the skill itself.
