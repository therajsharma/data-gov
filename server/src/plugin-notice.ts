/**
 * Telling Claude Code users when their data-gov-in plugin is behind the server.
 *
 * The plugin ships the skill, so an old plugin teaches Claude an old workflow (for example, no
 * search_datasets). Auto-update is off by default for third-party marketplaces, so many users never
 * update. The server knows its own version and the plugin's (from a header), and adds a notice to
 * the first results of a session for the model to pass on.
 */
import { VERSION } from "./version.js";

/** Request header a client sends to leave the skill out (the plugin, which ships it). */
export const SKILLS_HEADER = "X-Data-Gov-In-Skills";
/** Request header the Claude Code plugin sends with its own version (from 3.3.0). */
export const PLUGIN_HEADER = "X-Data-Gov-In-Plugin";

const majorMinor = (v: string): [number, number] | undefined => {
  const m = /^(\d+)\.(\d+)(\.|$)/.exec(v);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
};

/** The plugin version a request came from: its header, "<3.3.0" for older plugins, or undefined if not the plugin. */
export function pluginVersion(headers: Headers): string | undefined {
  const sent = headers.get(PLUGIN_HEADER)?.trim().slice(0, 20);
  if (sent) return sent;
  return headers.get(SKILLS_HEADER)?.toLowerCase() === "off" ? "<3.3.0" : undefined;
}

/**
 * A line asking the user to update the Claude Code plugin, when the plugin is a minor version or
 * more behind this server (its skill then misses new tools and fixes). Patch releases don't nag.
 * Plugins before 3.3.0 send no version, only the skills header, so that marks them as old.
 */
export function pluginNotice(headers: Headers, serverVersion: string = VERSION): string | undefined {
  const sent = pluginVersion(headers);
  if (!sent) return undefined;
  const server = majorMinor(serverVersion);
  const plugin = sent === "<3.3.0" ? ([3, 2] as [number, number]) : majorMinor(sent);
  if (!server || !plugin) return undefined;
  const behind = plugin[0] < server[0] || (plugin[0] === server[0] && plugin[1] < server[1]);
  if (!behind) return undefined;
  const which = sent === "<3.3.0" ? "older than 3.3.0" : `version ${sent}`;
  return (
    `The data-gov-in Claude Code plugin here is ${which} and the server is ${serverVersion}, so its skill may not know ` +
    "the newest tools. Tell the user once: run `claude plugin update data-gov-in@data-gov-in-hosted` (or open /plugin, " +
    "Marketplaces, to turn on auto-update), then /reload-plugins."
  );
}
