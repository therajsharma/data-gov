import { build } from "esbuild";
import { spawnSync } from "node:child_process";
await build({
  entryPoints: ["bench/bench.ts"], bundle: true, platform: "node", format: "esm", target: "node20",
  loader: { ".md": "text" }, outfile: ".test-build/bench.mjs", logLevel: "warning",
  banner: { js: "import{createRequire}from'module';const require=createRequire(import.meta.url);" },
});
process.exit(spawnSync(process.execPath, [".test-build/bench.mjs"], { stdio: "inherit" }).status ?? 1);
