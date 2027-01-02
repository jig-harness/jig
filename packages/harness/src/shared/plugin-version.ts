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

let declared: string | null = null;

/** Names the plugin version this program was built with, when no manifest is beside its code. */
export function declarePluginVersion(version: string): void {
  declared = version;
}

let installedRoot: () => string | null = () => null;

/** Says how to find the installed plugin's folder: a release writes its version in there. */
export function findInstalledPlugin(root: () => string | null): void {
  installedRoot = root;
}

/**
 * The version of the plugin this code belongs to: the installed copy's, else
 * the declared one, else its checkout manifest's version, or `null` when there
 * is no manifest.
 */
export function pluginVersion(): string | null {
  const installed = installedRoot();
  return (
    (installed === null ? null : manifestVersion(installed)) ??
    declared ??
    manifestVersion(join(import.meta.dir, "../../../../plugin"))
  );
}
