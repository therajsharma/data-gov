// Builds the distributable forms of the server.
//
//   node scripts/package.mjs --url https://<worker host>     remote: the plugin points at the deployed Worker
//     dist/marketplace/                   a Claude Code plugin marketplace holding the plugin
//     dist/data-gov-in-plugin-<v>.zip     the plugin folder alone
//   Nothing runs locally: users sign in with Google and enter their data.gov.in key in the browser.
//
//   node scripts/package.mjs                                  local: stdio server (run `npm run build:stdio` first)
//     dist/marketplace/, dist/data-gov-in-plugin-<v>.zip, and dist/data-gov-in-<v>.mcpb (Claude Desktop)
//   Each host asks the user for the key at install.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const at = (...p) => join(root, ...p);
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: "inherit", ...opts });
const json = (p) => JSON.parse(readFileSync(at(p), "utf8"));
const write = (p, obj) => writeFileSync(p, JSON.stringify(obj, null, 2) + "\n");

const { version } = json("package.json");
const server = at("build", "index.mjs");
const skill = at("skills", "indian-economic-data");

const urlArg = process.argv.indexOf("--url");
const remote = urlArg > 0 ? process.argv[urlArg + 1] : undefined;
if (urlArg > 0) {
  const u = new URL(remote ?? "");
  if (u.protocol !== "https:" || u.search || u.hash) throw new Error("--url must be the Worker's https:// origin, like https://data-gov-in-mcp.example.workers.dev");
}
if (!remote && !existsSync(server)) throw new Error("build/index.mjs is missing: run npm run build:stdio first");

const dist = at("dist");
rmSync(dist, { recursive: true, force: true });

if (remote) {
  const origin = new URL(remote).origin;
  const market = join(dist, "marketplace");
  const plugin = join(market, "plugins", "data-gov-in");
  mkdirSync(join(market, ".claude-plugin"), { recursive: true });
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  // Its own marketplace name, so it can sit beside the local stdio plugin's data-gov-in-local.
  write(join(market, ".claude-plugin", "marketplace.json"), {
    ...json("packaging/marketplace.json"),
    name: "data-gov-in-hosted",
    description: "Marketplace for the data.gov.in plugin that uses the team's hosted server.",
  });
  const manifest = json("packaging/plugin-remote.json");
  manifest.version = version;
  manifest.mcpServers["data-gov-in"].url = `${origin}/mcp`;
  // The server compares this with its own version and asks the user to update an old plugin.
  manifest.mcpServers["data-gov-in"].headers["X-Data-Gov-In-Plugin"] = version;
  manifest.privacyPolicyUrl = `${origin}/privacy`;
  manifest.homepage = origin;
  write(join(plugin, ".claude-plugin", "plugin.json"), manifest);
  cpSync(skill, join(plugin, "skills", "indian-economic-data"), { recursive: true });
  writeFileSync(join(plugin, "README.md"), readFileSync(at("packaging", "PLUGIN_README_REMOTE.md"), "utf8").replaceAll("SERVER_URL", `${origin}/mcp`));
  const zip = join(dist, `data-gov-in-plugin-${version}.zip`);
  run("zip", ["-qrX", zip, "data-gov-in", "-x", "*.DS_Store"], { cwd: join(market, "plugins") });
  validate(plugin, market);
  console.log(`\nPackaged ${version} for ${origin}/mcp:\n  ${market}\n  ${zip}`);
  process.exit(0);
}

// Claude Code plugin, inside a local marketplace. The plugin ships the skill itself and
// starts the server with DATA_GOV_MCP_SKILLS=off, so the skill isn't listed twice.
const market = join(dist, "marketplace");
const plugin = join(market, "plugins", "data-gov-in");
mkdirSync(join(market, ".claude-plugin"), { recursive: true });
mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
write(join(market, ".claude-plugin", "marketplace.json"), json("packaging/marketplace.json"));
write(join(plugin, ".claude-plugin", "plugin.json"), { ...json("packaging/plugin.json"), version });
cpSync(server, join(plugin, "server", "index.mjs"));
cpSync(skill, join(plugin, "skills", "indian-economic-data"), { recursive: true });
cpSync(at("packaging", "PLUGIN_README.md"), join(plugin, "README.md"));

// Claude Desktop extension. Desktop has no plugin skills, so this server serves the skill over MCP.
const stage = join(dist, "mcpb");
mkdirSync(join(stage, "server"), { recursive: true });
write(join(stage, "manifest.json"), { ...json("packaging/mcpb-manifest.json"), version });
cpSync(server, join(stage, "server", "index.mjs"));
cpSync(skill, join(stage, "server", "skills", "indian-economic-data"), { recursive: true });

const mcpb = at("node_modules", ".bin", "mcpb");
const bundle = join(dist, `data-gov-in-${version}.mcpb`);
run(mcpb, ["validate", join(stage, "manifest.json")]);
run(mcpb, ["pack", stage, bundle]);

const zip = join(dist, `data-gov-in-plugin-${version}.zip`);
run("zip", ["-qrX", zip, "data-gov-in", "-x", "*.DS_Store"], { cwd: join(market, "plugins") });

validate(plugin, market);
console.log(`\nPackaged ${version}:\n  ${market}\n  ${zip}\n  ${bundle}`);

// Claude Code's own checks, when it is installed.
function validate(plugin, market) {
  try {
    run("claude", ["plugin", "validate", plugin, "--strict"]);
    run("claude", ["plugin", "validate", market]);
  } catch (e) {
    if (e.code === "ENOENT") console.log("(claude not on PATH: skipped claude plugin validate)");
    else throw e;
  }
}
