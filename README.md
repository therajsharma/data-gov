# data.gov.in for Claude

A Claude plugin that gives Claude read-only access to India's Open Government Data (`api.data.gov.in`), through a hosted server. Nothing runs on your computer.

Its five tools list verified datasets, search the catalogue, describe a dataset, fetch its records and summarize them (counts, medians and other statistics by group, such as prices by state), and a skill, `indian-economic-data`, that knows the main economic datasets such as today's mandi prices, mandi price history since 2002, and CPI.

## Before you start

- **A Google Workspace account on an allowed domain.** Accounts on other domains are refused at sign-in. Ask the admin if yours should be added.
- **Your own data.gov.in API key.** Sign in at [data.gov.in](https://data.gov.in) and copy the key from your account page. Every request you make uses your key.

## Install in Claude Code

This covers the terminal, the Desktop app's Code tab and the VS Code extension. They share one install on your computer.

In your terminal:

```bash
export CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1
claude plugin install data-gov-in --marketplace therajsharma/data-gov
```

Or inside a Claude Code session:

```text
/plugin marketplace add therajsharma/data-gov
/plugin install data-gov-in@data-gov-in-hosted
```

In the Desktop app's Code tab, you can also click **+** next to the prompt box, choose **Add plugins**, and pick **data-gov-in** once the marketplace is added.

## Sign in, once

1. Start a new Claude Code session.
2. Type `/mcp`, pick **data-gov-in**, and choose **Authenticate**. Your browser opens.
3. Click **Continue with Google** and sign in with your work account.
4. Paste your data.gov.in API key and click **Save and connect**. The key is checked once with data.gov.in, then saved encrypted against your Google account, so you won't be asked for it again.
5. Back in Claude, ask something like "What's the latest CPI inflation for India?"

The connection refreshes itself, and lasts until you leave it unused for a year. If you ever need to sign in again (a new computer, another Claude app, or after removing the server), it takes one Google click: your saved key is reused. To use a different key or remove yours, clear the authentication for data-gov-in in `/mcp`, sign in again, and tick **Enter a new data.gov.in API key this time** on the first page.

## claude.ai and the Desktop app's Chat tab

Add the server as a custom connector: **Settings > Connectors > Add custom connector**, with the URL

```
https://data-gov-in-mcp.cf-domain.workers.dev/mcp
```

Then connect it and sign in the same way. In claude.ai the server also sends the skill. The Desktop app's Chat tab doesn't take skills from connectors yet, so there you get the tools only.

## Updates

New versions arrive when you run `claude plugin update data-gov-in@data-gov-in-hosted`. To get them automatically, run `/plugin`, go to **Marketplaces**, select **data-gov-in-hosted**, and turn on auto-update.

## If something goes wrong

- **Google says "Access blocked" or that the app "has not completed the Google verification process"**: the sign-in app is still in testing, and only accounts the admin added as testers can use it. Ask the admin to add yours.
- **"This Google account isn't allowed on this server" (access_denied) after Google sign-in**: your account's domain isn't on the allowed list. Ask the admin.
- **"data.gov.in refused that key"**: copy the key again from your data.gov.in account page.
- **The install fails while cloning**: set `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` as above and try again. It makes Claude Code fetch over HTTPS when you have no GitHub SSH key.
- **data-gov-in shows "Needs authentication"**: run `/mcp` and authenticate, as in "Sign in, once".
- **A tool call fails with HTTP 521 or 523**: the server couldn't reach data.gov.in for a moment. It already retries by itself, so wait a minute and ask again.

## Privacy

The server keeps your Google email and account id, and your data.gov.in key, encrypted and saved against your Google account. It logs your email with each tool call, but never your key or what you asked for. Details: <https://data-gov-in-mcp.cf-domain.workers.dev/privacy>

## Remove it

```bash
claude plugin uninstall data-gov-in@data-gov-in-hosted
claude plugin marketplace remove data-gov-in-hosted
```
