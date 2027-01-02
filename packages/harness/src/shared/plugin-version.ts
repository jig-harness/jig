/**
 * The version of the plugin a script runs from, for the commands that print
 * which version they ran as.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMapping } from "../../../../plugin/shared/config-layers.ts";

/** The version a plugin's manifest under `root` names, or `null` when neither manifest is there. */
export function manifestVersion(root: string): string | null {
  for (const manifest of [".claude-plugin", ".codex-plugin"]) {
    const path = join(root, manifest, "plugin.json");
    if (!existsSync(path)) continue;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const version = isMapping(parsed) ? parsed.version : undefined;
    if (typeof version === "string") return version;
  }
  return null;
}

let declared: (() => string) | null = null;

/** Says how to find the plugin version, when no manifest is beside this code. */
export function declarePluginVersion(version: () => string): void {
  declared = version;
}

/**
 * The version of the plugin this code belongs to: the declared one, else its
 * checkout manifest's version, or `null` when there is no manifest.
 */
export function pluginVersion(): string | null {
  return (
    declared?.() ?? manifestVersion(join(import.meta.dir, "../../../../plugin"))
  );
}
