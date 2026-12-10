import { SkillCatalog, memorySkillFiles } from "@modelcontextprotocol/server/ext/skills";
// Bundled as text (esbuild --loader:.md=text; wrangler "Text" rule), so no filesystem is needed at run time.
import skillMd from "../skills/indian-economic-data/SKILL.md";

let catalog: Promise<SkillCatalog> | undefined;

/** The skill catalog, loaded once per process or isolate. */
export function loadSkills(): Promise<SkillCatalog> {
  catalog ??= SkillCatalog.load(memorySkillFiles({ "indian-economic-data/SKILL.md": new TextEncoder().encode(skillMd) }), {
    strict: true,
    cacheHint: { ttlMs: 3_600_000, cacheScope: "public" },
  }).catch((e) => {
    catalog = undefined;
    throw e;
  });
  return catalog;
}
