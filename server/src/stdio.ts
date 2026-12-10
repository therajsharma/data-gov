/**
 * Local entry: stdio, for Claude Code, Claude Desktop and the plugin / .mcpb packages.
 *
 * DATA_GOV_API_KEY        required
 * DATA_GOV_MCP_SKILLS=off don't serve the skill (the plugin ships it itself)
 * Errors and logs go to stderr only; stdout carries the protocol.
 */
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { DataGovIn } from "./datagov.js";
import { buildServer } from "./server.js";
import { loadSkills } from "./skills.js";
import { createUpstream } from "./upstream.js";

const skillsOff = /^(0|off|false|no)$/i.test((process.env.DATA_GOV_MCP_SKILLS ?? "").trim());

async function main() {
  const data = new DataGovIn(createUpstream({ apiKey: process.env.DATA_GOV_API_KEY ?? "" }));
  const skills = skillsOff ? undefined : await loadSkills();
  serveStdio(() => buildServer(data, { skills }));
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
