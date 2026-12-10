#!/usr/bin/env node
// Reads what wrangler reported, for the release workflow, and prints GitHub step outputs (key=value lines).
//
//   wrangler-output.mjs upload  <WRANGLER_OUTPUT_FILE_PATH file> [<stdout log>]
//       version_id, preview_url (the version's own URL), alias_url (the --preview-alias URL, if any)
//   wrangler-output.mjs current <`wrangler deployments status --json` output>
//       previous_version_id: the version serving the most traffic now (the one to roll back to)
//
// The output file is wrangler's ND-JSON record of what it did. If its shape changes, the upload is
// read from the command's printed log instead, so a release fails loudly rather than deploying blind.
import { readFileSync } from "node:fs";

const [mode, file, log] = process.argv.slice(2);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const out = (k, v) => console.log(`${k}=${v ?? ""}`);
const fail = (msg) => {
  console.error(`wrangler-output: ${msg}`);
  process.exit(1);
};

if (mode === "upload") {
  const entries = readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().startsWith("{"))
    .map((l) => JSON.parse(l));
  const up = entries.reverse().find((e) => e.type === "version-upload") ?? {};
  let { version_id: id, preview_url: preview, preview_alias_url: alias } = up;
  if ((!id || !preview) && log) {
    const text = readFileSync(log, "utf8");
    id ??= /Worker Version ID:\s*(\S+)/i.exec(text)?.[1];
    preview ??= /Version Preview URL:\s*(\S+)/i.exec(text)?.[1];
    alias ??= /Version Preview Alias URL:\s*(\S+)/i.exec(text)?.[1];
  }
  if (!id || !UUID.test(id)) fail("no version id in wrangler's output");
  if (!preview?.startsWith("https://")) fail('no preview URL: is "preview_urls": true in wrangler.jsonc?');
  out("version_id", id);
  out("preview_url", preview);
  out("alias_url", alias);
} else if (mode === "current") {
  const status = JSON.parse(readFileSync(file, "utf8"));
  const deployment = Array.isArray(status) ? status[0] : (status.deployment ?? status);
  const versions = deployment?.versions ?? [];
  const top = [...versions].sort((a, b) => (b.percentage ?? 0) - (a.percentage ?? 0))[0];
  const id = top?.version_id ?? top?.id;
  if (!id || !UUID.test(id)) fail("couldn't find the current version in `wrangler deployments status --json`");
  out("previous_version_id", id);
} else {
  fail("usage: wrangler-output.mjs upload <ndjson> [<log>] | current <json>");
}
