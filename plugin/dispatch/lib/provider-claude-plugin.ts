/**
 * Provision Jig's installed Claude Code plugin (`jig@jig`) inside a claimed
 * provider-account profile (`CLAUDE_CONFIG_DIR`) so `/jig:*` slash commands,
 * agents, hooks and consumer `claude plugin list --json` discovery work
 * without exposing the host's `~/.claude` directory or overwriting
 * operator-authored files.
 */
import {
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { ProviderPluginMode } from "../../shared/agent-harness/port.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentIso } from "../../shared/time.ts";
import {
  isOwnedAccountDirectory,
  materializeProviderPinFiles,
  safePinTarget,
  safeProfilePath,
} from "./provider-transcripts.ts";

export const MANAGED_PLUGIN_STATE = ".jig-provider-plugin.json";

const PLUGIN_ID = "jig@jig";
const MARKETPLACE_NAME = "jig";
const MARKETPLACE_URL = "https://github.com/jig-harness/jig.git";
const MARKETPLACE_REF = "latest";
const INSTALLED_PLUGIN_ROOT = resolve(import.meta.dir, "../..");

const SETTINGS_REL = "settings.json";
const INSTALLED_PLUGINS_REL = "plugins/installed_plugins.json";
const KNOWN_MARKETPLACES_REL = "plugins/known_marketplaces.json";
const MARKETPLACE_DIR_REL = "plugins/marketplaces/jig";
const MARKETPLACE_MANIFEST_REL =
  "plugins/marketplaces/jig/.claude-plugin/marketplace.json";
const PLUGIN_CACHE_REL = "plugins/cache/jig/jig";

export interface ClaudePluginSource {
  pluginRoot: string;
  version?: string;
}

interface ManagedPluginState {
  version: 1;
  pluginVersion: string;
  installPath: string;
  marketplaceLocation: string;
  marketplaceContent: string;
  installedAt: string;
  lastUpdated: string;
}

type PluginOutcome<T> = Outcome<T, "plugin">;

function fail(reason: string): PluginOutcome<never> {
  return failed("plugin", reason);
}

function resolvePluginSource(
  source?: ClaudePluginSource,
): PluginOutcome<{ pluginRoot: string; version: string }> {
  const pluginRoot = resolve(source?.pluginRoot ?? INSTALLED_PLUGIN_ROOT);
  try {
    if (
      statSync(join(pluginRoot, "skills"), {
        throwIfNoEntry: false,
      })?.isDirectory() !== true
    )
      return fail(
        `installed plugin directory ${pluginRoot} has no skills/ directory`,
      );
    if (source?.version !== undefined && source.version !== "")
      return ok({ pluginRoot, version: source.version });
    const raw = readFileSync(
      join(pluginRoot, ".claude-plugin", "plugin.json"),
      "utf8",
    );
    const parsed: unknown = JSON.parse(raw);
    if (
      !isMapping(parsed) ||
      typeof parsed.version !== "string" ||
      parsed.version.trim() === ""
    )
      return fail(
        `installed plugin manifest under ${pluginRoot} has no valid version`,
      );
    return ok({ pluginRoot, version: parsed.version });
  } catch (error) {
    swallow(error, "installed Jig plugin metadata could not be read");
    return fail("installed Jig plugin metadata could not be read");
  }
}

function readExistingText(
  root: string,
  rel: string,
): PluginOutcome<string | null> {
  const target = safePinTarget(root, rel);
  if (target === null)
    return fail(`${rel} in the claimed profile is not a regular file path`);
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined) return ok(null);
  if (!stat.isFile())
    return fail(`${rel} in the claimed profile is not a regular file`);
  try {
    return ok(readFileSync(target, "utf8"));
  } catch (error) {
    swallow(error, `${rel} in the claimed profile could not be read`);
    return fail(`${rel} in the claimed profile could not be read`);
  }
}

function readExistingObject(
  root: string,
  rel: string,
): PluginOutcome<Record<string, unknown> | null> {
  const text = readExistingText(root, rel);
  if (!text.ok) return text;
  if (text.value === null) return ok(null);
  try {
    const parsed: unknown = JSON.parse(text.value);
    return isMapping(parsed)
      ? ok(parsed)
      : fail(`${rel} in the claimed profile is not a JSON object`);
  } catch (error) {
    swallow(error, `${rel} in the claimed profile is not valid JSON`);
    return fail(`${rel} in the claimed profile is not valid JSON`);
  }
}

function readManagedState(
  root: string,
): PluginOutcome<ManagedPluginState | null> {
  const read = readExistingObject(root, MANAGED_PLUGIN_STATE);
  if (!read.ok) return read;
  if (read.value === null) return ok(null);
  const v = read.value;
  if (
    v.version !== 1 ||
    typeof v.pluginVersion !== "string" ||
    typeof v.installPath !== "string" ||
    typeof v.marketplaceLocation !== "string" ||
    typeof v.marketplaceContent !== "string" ||
    typeof v.installedAt !== "string" ||
    typeof v.lastUpdated !== "string"
  )
    return fail(`${MANAGED_PLUGIN_STATE} in the claimed profile is malformed`);
  return ok({
    version: 1,
    pluginVersion: v.pluginVersion,
    installPath: v.installPath,
    marketplaceLocation: v.marketplaceLocation,
    marketplaceContent: v.marketplaceContent,
    installedAt: v.installedAt,
    lastUpdated: v.lastUpdated,
  });
}

function planSettings(root: string): PluginOutcome<string | null> {
  const existing = readExistingObject(root, SETTINGS_REL);
  if (!existing.ok) return existing;
  if (existing.value === null)
    return ok(
      `${JSON.stringify({ enabledPlugins: { [PLUGIN_ID]: true } }, null, 2)}\n`,
    );
  const enabled = existing.value.enabledPlugins;
  if (enabled !== undefined && !isMapping(enabled))
    return fail(
      `${SETTINGS_REL} in the claimed profile has a non-object enabledPlugins field`,
    );
  if (isMapping(enabled) && enabled[PLUGIN_ID] === true) return ok(null);
  return fail(
    `${SETTINGS_REL} in the claimed profile is not Jig's own configuration and does not enable ${PLUGIN_ID}; enable it under enabledPlugins or move the file`,
  );
}

function marketplaceJson(version: string): string {
  return `${JSON.stringify(
    {
      name: MARKETPLACE_NAME,
      owner: { name: "Jig" },
      plugins: [{ name: MARKETPLACE_NAME, source: "./", version }],
    },
    null,
    2,
  )}\n`;
}

function planMarketplaceManifest(
  root: string,
  managed: ManagedPluginState | null,
  version: string,
): PluginOutcome<{ content: string; write: boolean }> {
  const content = marketplaceJson(version);
  const existing = readExistingText(root, MARKETPLACE_MANIFEST_REL);
  if (!existing.ok) return existing;
  if (existing.value === null) return ok({ content, write: true });
  if (existing.value === content) return ok({ content, write: false });
  if (managed !== null && existing.value === managed.marketplaceContent)
    return ok({ content, write: true });
  return fail(
    `${MARKETPLACE_MANIFEST_REL} in the claimed profile is not Jig's own marketplace manifest; move or remove it, since Jig does not replace it`,
  );
}

function isManagedMarketplaceEntry(
  entry: unknown,
  managed: ManagedPluginState | null,
): boolean {
  if (managed === null || !isMapping(entry)) return false;
  return (
    entry.installLocation === managed.marketplaceLocation &&
    isMapping(entry.source) &&
    entry.source.source === "git" &&
    entry.source.url === MARKETPLACE_URL
  );
}

function planKnownMarketplaces(
  root: string,
  managed: ManagedPluginState | null,
  marketplaceLocation: string,
  lastUpdated: string,
  unchanged: boolean,
): PluginOutcome<string | null> {
  const existing = readExistingObject(root, KNOWN_MARKETPLACES_REL);
  if (!existing.ok) return existing;
  const base = existing.value ?? {};
  const hasJig = Object.hasOwn(base, MARKETPLACE_NAME);
  if (hasJig) {
    if (!isManagedMarketplaceEntry(base[MARKETPLACE_NAME], managed))
      return fail(
        `${KNOWN_MARKETPLACES_REL} in the claimed profile already declares ${MARKETPLACE_NAME} outside Jig's managed profile; move or remove it, since Jig does not replace it`,
      );
    if (unchanged) return ok(null);
  }
  const next = {
    ...base,
    [MARKETPLACE_NAME]: {
      source: {
        source: "git",
        url: MARKETPLACE_URL,
        ref: MARKETPLACE_REF,
      },
      installLocation: marketplaceLocation,
      lastUpdated,
      autoUpdate: false,
    },
  };
  return ok(`${JSON.stringify(next, null, 2)}\n`);
}

function isManagedInstalledEntries(
  entries: unknown,
  managed: ManagedPluginState | null,
): boolean {
  if (managed === null || !Array.isArray(entries) || entries.length !== 1)
    return false;
  const first = entries[0];
  return (
    isMapping(first) &&
    first.scope === "user" &&
    first.installPath === managed.installPath &&
    first.version === managed.pluginVersion
  );
}

function planInstalledPlugins(
  root: string,
  managed: ManagedPluginState | null,
  pluginRoot: string,
  version: string,
  installedAt: string,
  lastUpdated: string,
  unchanged: boolean,
): PluginOutcome<string | null> {
  const existing = readExistingObject(root, INSTALLED_PLUGINS_REL);
  if (!existing.ok) return existing;
  if (
    existing.value !== null &&
    (existing.value.version !== 2 || !isMapping(existing.value.plugins))
  )
    return fail(
      `${INSTALLED_PLUGINS_REL} in the claimed profile has an unsupported format`,
    );
  const plugins =
    existing.value === null
      ? {}
      : (existing.value.plugins as Record<string, unknown>);
  const hasJig = Object.hasOwn(plugins, PLUGIN_ID);
  if (hasJig) {
    if (!isManagedInstalledEntries(plugins[PLUGIN_ID], managed))
      return fail(
        `${INSTALLED_PLUGINS_REL} in the claimed profile already declares ${PLUGIN_ID} outside Jig's managed profile; move or remove it, since Jig does not replace it`,
      );
    if (unchanged) return ok(null);
  }
  const next = {
    version: 2,
    plugins: {
      ...plugins,
      [PLUGIN_ID]: [
        {
          scope: "user",
          installPath: pluginRoot,
          version,
          installedAt,
          lastUpdated,
        },
      ],
    },
  };
  return ok(`${JSON.stringify(next, null, 2)}\n`);
}

function pruneStalePluginCache(
  root: string,
  currentVersion: string,
): PluginOutcome<void> {
  const cacheDir = safeProfilePath(root, PLUGIN_CACHE_REL);
  if (cacheDir === null)
    return fail(`${PLUGIN_CACHE_REL} in the claimed profile is not safe`);
  const stat = lstatSync(cacheDir, { throwIfNoEntry: false });
  if (stat === undefined) return ok(undefined);
  if (!stat.isDirectory())
    return fail(
      `${PLUGIN_CACHE_REL} in the claimed profile is not a directory`,
    );
  try {
    for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
      if (entry.name === currentVersion) continue;
      if (entry.isSymbolicLink())
        return fail(
          `${PLUGIN_CACHE_REL}/${entry.name} in the claimed profile is a symbolic link`,
        );
      if (!entry.isDirectory()) continue;
      const stale = safeProfilePath(root, `${PLUGIN_CACHE_REL}/${entry.name}`);
      if (stale === null)
        return fail(
          `${PLUGIN_CACHE_REL}/${entry.name} in the claimed profile escapes the profile`,
        );
      rmSync(stale, { recursive: true, force: true });
    }
    return ok(undefined);
  } catch (error) {
    swallow(
      error,
      "obsolete cached plugin versions could not be removed from the claimed profile",
    );
    return fail(
      "obsolete cached plugin versions could not be removed from the claimed profile",
    );
  }
}

interface PlannedProfile {
  writes: Record<string, string>;
}

function planProfileWrites(
  root: string,
  managed: ManagedPluginState | null,
  pluginRoot: string,
  version: string,
  marketplaceLocation: string,
): PluginOutcome<PlannedProfile> {
  const unchanged =
    managed !== null &&
    managed.pluginVersion === version &&
    managed.installPath === pluginRoot &&
    managed.marketplaceLocation === marketplaceLocation;
  const now = currentIso();
  const installedAt = managed?.installedAt ?? now;
  const lastUpdated = unchanged ? managed.lastUpdated : now;

  const settings = planSettings(root);
  if (!settings.ok) return settings;
  const manifest = planMarketplaceManifest(root, managed, version);
  if (!manifest.ok) return manifest;
  const known = planKnownMarketplaces(
    root,
    managed,
    marketplaceLocation,
    lastUpdated,
    unchanged,
  );
  if (!known.ok) return known;
  const installed = planInstalledPlugins(
    root,
    managed,
    pluginRoot,
    version,
    installedAt,
    lastUpdated,
    unchanged,
  );
  if (!installed.ok) return installed;

  const writes: Record<string, string> = {};
  if (settings.value !== null) writes[SETTINGS_REL] = settings.value;
  if (manifest.value.write)
    writes[MARKETPLACE_MANIFEST_REL] = manifest.value.content;
  if (known.value !== null) writes[KNOWN_MARKETPLACES_REL] = known.value;
  if (installed.value !== null) writes[INSTALLED_PLUGINS_REL] = installed.value;
  if (managed === null || !unchanged) {
    const nextState: ManagedPluginState = {
      version: 1,
      pluginVersion: version,
      installPath: pluginRoot,
      marketplaceLocation,
      marketplaceContent: manifest.value.content,
      installedAt,
      lastUpdated,
    };
    writes[MANAGED_PLUGIN_STATE] = `${JSON.stringify(nextState, null, 2)}\n`;
  }
  return ok({ writes });
}

/**
 * Provision or refresh the running Jig plugin (`jig@jig`) inside a claimed
 * Claude Code provider profile (`configDir`). Validates every file before
 * writing so unmanaged operator files are never overwritten and any failure
 * leaves the profile untouched and fails closed.
 */
export function provisionClaudeProviderPlugin(
  configDir: string,
  source?: ClaudePluginSource,
): PluginOutcome<void> {
  if (!isOwnedAccountDirectory(configDir))
    return fail("the provider profile directory is not Jig-owned");
  const resolvedSource = resolvePluginSource(source);
  if (!resolvedSource.ok) return resolvedSource;
  const { pluginRoot, version } = resolvedSource.value;
  const root = resolve(configDir);
  const marketplaceLocation = safeProfilePath(root, MARKETPLACE_DIR_REL);
  if (marketplaceLocation === null)
    return fail(
      `${MARKETPLACE_DIR_REL} in the claimed profile escapes the profile or crosses a symlink`,
    );

  const managed = readManagedState(root);
  if (!managed.ok) return managed;
  const planned = planProfileWrites(
    root,
    managed.value,
    pluginRoot,
    version,
    marketplaceLocation,
  );
  if (!planned.ok) return planned;

  if (
    Object.keys(planned.value.writes).length > 0 &&
    !materializeProviderPinFiles(configDir, planned.value.writes)
  )
    return fail(
      "Jig plugin registration could not be written to the claimed profile",
    );

  return pruneStalePluginCache(root, version);
}

/** Provision Jig's plugin into a claimed provider profile according to the harness's declared mode. */
export function provisionProviderPlugin(
  configDir: string,
  mode: ProviderPluginMode,
  source?: ClaudePluginSource,
): PluginOutcome<void> {
  switch (mode) {
    case "claude-plugin":
      return provisionClaudeProviderPlugin(configDir, source);
  }
}
