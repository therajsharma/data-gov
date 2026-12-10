// Runs the Node core tests, then the workerd tests (wrangler dev, locally; nothing is deployed).
//   npm test            both
//   npm test -- node    core tests only
import { build } from "esbuild";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const only = process.argv[2];
const out = ".test-build";
rmSync(out, { recursive: true, force: true });

if (only !== "workerd") {
  await build({
    entryPoints: ["test/core.test.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    loader: { ".md": "text" },
    outfile: `${out}/core.test.mjs`,
    banner: { js: "import{createRequire}from'module';const require=createRequire(import.meta.url);" },
    logLevel: "warning",
  });
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=spec", `${out}/core.test.mjs`], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

if (only !== "node") {
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" };
  // Fresh local state each run: the Cache API, KV and rate-limit counters persist otherwise.
  const state = mkdtempSync(join(tmpdir(), "dgi-wrangler-"));
  // Each wrangler writes to its own log file, not a pipe: the test run below is synchronous, and a
  // full pipe would stall wrangler (and with it the local KV and rate-limit services).
  const configs = [
    ["test", "wrangler.test.jsonc", 8799, 9231],
    ["real", "wrangler.jsonc", 8798, 9232],
    ["auth", "wrangler.auth-test.jsonc", 8797, 9233],
  ];
  const logFile = (name) => join(state, `${name}.log`);
  for (const [, , port] of configs) {
    const busy = await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false);
    if (busy) throw new Error(`port ${port} is already in use: stop the old wrangler dev first`);
  }
  const servers = configs.map(([name, config, port, inspector]) => {
    const fd = openSync(logFile(name), "a");
    // The deployed config names the production URL; the local server must use its own origin.
    const vars = name === "real" ? ["--var", `PUBLIC_URL:http://127.0.0.1:${port}`] : [];
    return spawn("npx", ["wrangler", "dev", "-c", config, "--port", String(port), "--inspector-port", String(inspector), "--ip", "127.0.0.1", "--log-level", "warn", "--persist-to", join(state, name), ...vars], { env, stdio: ["ignore", fd, fd], detached: true });
  });
  const logs = () => configs.map(([name]) => `--- ${name} ---\n` + readFileSync(logFile(name), "utf8").slice(-3000)).join("\n");
  // Ready = three answers in a row from the Worker itself, then a short settle: wrangler dev can
  // answer once and then reload the runtime while it starts up.
  const ready = async (port) => {
    let ok = 0;
    for (let i = 0; i < 160 && ok < 3; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        ok = res.status < 500 ? ok + 1 : 0;
      } catch {
        ok = 0;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (ok < 3) throw new Error(`wrangler dev on ${port} didn't start:\n${logs()}`);
    await new Promise((r) => setTimeout(r, 1000));
  };
  let status = 1;
  try {
    await Promise.all([ready(8799), ready(8798), ready(8797)]);
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "--test-concurrency=1", "test/workerd.test.mjs", "test/auth-flow.test.mjs"], { stdio: "inherit" });
    status = r.status ?? 1;
  } finally {
    // npx -> wrangler -> workerd: signal the whole process group, or workerd outlives the run and
    // holds the port, and the next run silently tests a stale server.
    for (const s of servers) {
      try {
        process.kill(-s.pid, "SIGTERM");
      } catch {}
    }
    if (status !== 0) console.log("--- wrangler output ---\n" + logs());
    rmSync(state, { recursive: true, force: true });
  }
  process.exit(status);
}
