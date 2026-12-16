// Regenerate only the dataset-specific sections. Keep the hand-written workflow and notes intact.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const skill = new URL("../skills/indian-economic-data/SKILL.md", import.meta.url);
const { datasets, mandi, currentWarnings, historyWarnings } = JSON.parse(readFileSync(new URL("../src/guidance.json", import.meta.url), "utf8"));
const current = readFileSync(skill, "utf8");
const start = current.indexOf("## Known resource IDs\n");
const end = current.indexOf("## Notes\n", start);
if (start < 0 || end < 0) throw new Error("Missing skill section headings");
const section = [
  "## Known resource IDs", "",
  "| Topic | Resource ID | Notes |", "| --- | --- | --- |",
  ...Object.entries(datasets).map(([id, d]) => `| ${d.topic} | \`${id}\` | ${d.notes} |`),
  "", "## Mandi price data", "",
  ...[...mandi, ...currentWarnings, ...historyWarnings].map((line) => `- ${line}`), "", "",
].join("\n");
const generated = current.slice(0, start) + section + current.slice(end);
if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(skill, generated);
export const guidanceInSync = current === generated;
