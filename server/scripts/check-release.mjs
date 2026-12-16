#!/usr/bin/env node
// Checks that a release is consistent before anything is uploaded:
//   - package.json and package-lock.json carry the same version
//   - CHANGELOG.md has a section for it
//   - with --tag v1.2.3, the tag matches the version
//   - the remote plugin manifest still sends the skills and plugin-version headers
// Prints the version and the changelog section (for the GitHub release notes) to files given with
// --notes-out, so the workflow doesn't parse Markdown itself.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { guidanceInSync } from "./skill-guidance.mjs";

const { values: o } = parseArgs({ options: { tag: { type: "string" }, "notes-out": { type: "string" } } });
const json = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));
const problems = [];
if (!guidanceInSync) problems.push("Skill guidance is stale. Run node scripts/skill-guidance.mjs");

const { version } = json("package.json");
const lock = json("package-lock.json");
if (lock.version !== version || lock.packages?.[""]?.version !== version) problems.push(`package-lock.json is ${lock.version}, package.json is ${version}: run npm install`);
if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push(`version ${version} is not x.y.z`);
if (o.tag && o.tag !== `v${version}`) problems.push(`tag ${o.tag} doesn't match version ${version}`);

const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
const heading = new RegExp(`^## ${version.replaceAll(".", "\\.")}\\b.*$`, "m");
const m = heading.exec(changelog);
let notes = "";
if (!m) problems.push(`CHANGELOG.md has no "## ${version}" section`);
else {
  const rest = changelog.slice(m.index + m[0].length);
  notes = rest.slice(0, rest.search(/^## /m) === -1 ? undefined : rest.search(/^## /m)).trim();
  if (!notes) problems.push(`CHANGELOG.md's ${version} section is empty`);
}

const headers = json("packaging/plugin-remote.json").mcpServers?.["data-gov-in"]?.headers ?? {};
if (headers["X-Data-Gov-In-Skills"] !== "off") problems.push("plugin-remote.json no longer sends X-Data-Gov-In-Skills: off (the skill would be listed twice)");
if (!("X-Data-Gov-In-Plugin" in headers)) problems.push("plugin-remote.json no longer sends X-Data-Gov-In-Plugin (old-plugin notices would stop)");

if (problems.length) {
  for (const p of problems) console.error(`release check: ${p}`);
  process.exit(1);
}
if (o["notes-out"]) writeFileSync(o["notes-out"], `${notes}\n`);
console.log(version);
