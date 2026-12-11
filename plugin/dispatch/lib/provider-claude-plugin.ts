/**
 * Provision Jig's installed Claude Code plugin (`jig@jig`) inside a claimed
 * provider-account profile (`CLAUDE_CONFIG_DIR`) so `/jig:*` slash commands,
 * agents, hooks and consumer `claude plugin list --json` discovery work
 * without exposing the host's `~/.claude` directory or overwriting
 * operator-authored files.
 */
import type { Dirent } from "node:fs";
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
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentIso } from "../../shared/time.ts";
import { acquireProfileLock } from "./provider-profile-lock.ts";
import {
  isOwnedAccountDirectory,
  readProfileText,
  resolveSafeProfilePath,
  writeProviderPinFiles,
} from "./provider-transcripts.ts";

export const MANAGED_PLUGIN_STATE = ".jig-provider-plugin.json";

const LOCK_REL = ".jig-provider-plugin.lock";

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

interface ManagedSnapshot {
  pluginVersion: string;
  installPath: string;
  marketplaceLocation: string;
  marketplaceContent: string;
}

interface ManagedPluginState extends ManagedSnapshot {
  version: 1;
  installedAt: string;
  lastUpdated: string;
  previous?: ManagedSnapshot[];
}

type PluginOutcome<T> = Outcome<T, "plugin">;

function fail(reason: string, cause?: unknown): PluginOutcome<never> {
  return failed("plugin", reason, cause);
}

function resolvePluginSource(
  source?: ClaudePluginSource,
): PluginOutcome<{ pluginRoot: string; version: string }> {
  const pluginRoot = resolve(source?.pluginRoot ?? INSTALLED_PLUGIN_ROOT);
  const skillsStat = attempt(
    "plugin",
    `installed plugin directory ${pluginRoot} could not be checked`,
    () => statSync(join(pluginRoot, "skills"), { throwIfNoEntry: false }),
  );
  if (!skillsStat.ok) return skillsStat;
  if (skillsStat.value?.isDirectory() !== true)
    return fail(
      `installed plugin directory ${pluginRoot} has no skills/ directory`,
    );
  if (source?.version !== undefined && source.version.trim() !== "")
    return ok({ pluginRoot, version: source.version });
  const raw = attempt(
    "plugin",
    `installed plugin manifest under ${pluginRoot} could not be read`,
    () =>
      readFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8"),
  );
  if (!raw.ok) return raw;
  const parsed = attempt(
    "plugin",
    `installed plugin manifest under ${pluginRoot} is not valid JSON`,
    () => JSON.parse(raw.value) as unknown,
  );
  if (!parsed.ok) return parsed;
  if (
    !isMapping(parsed.value) ||
    typeof parsed.value.version !== "string" ||
    parsed.value.version.trim() === ""
  )
    return fail(
      `installed plugin manifest under ${pluginRoot} has no valid version`,
    );
  return ok({ pluginRoot, version: parsed.value.version });
}

function readExistingText(
  root: string,
  rel: string,
): PluginOutcome<string | null> {
  const read = readProfileText(root, rel);
  return read.ok
    ? ok(read.value)
    : fail(read.failure.reason, read.failure.cause);
}

interface ExistingObject {
  object: Record<string, unknown> | null;
  /** The exact text read, which a later replacement must still find there. */
  text: string | null;
}

function readExistingObject(
  root: string,
  rel: string,
): PluginOutcome<ExistingObject> {
  const text = readExistingText(root, rel);
  if (!text.ok) return text;
  if (text.value === null) return ok({ object: null, text: null });
  const raw = text.value;
  const parsed = attempt(
    "plugin",
    `${rel} in the claimed profile is not valid JSON`,
    () => JSON.parse(raw) as unknown,
  );
  if (!parsed.ok) return parsed;
  return isMapping(parsed.value)
    ? ok({ object: parsed.value, text: raw })
    : fail(`${rel} in the claimed profile is not a JSON object`);
}

function parseSnapshot(value: unknown): ManagedSnapshot | null {
  if (
    !isMapping(value) ||
    typeof value.pluginVersion !== "string" ||
    typeof value.installPath !== "string" ||
    typeof value.marketplaceLocation !== "string" ||
    typeof value.marketplaceContent !== "string"
  )
    return null;
  return {
    pluginVersion: value.pluginVersion,
    installPath: value.installPath,
    marketplaceLocation: value.marketplaceLocation,
    marketplaceContent: value.marketplaceContent,
  };
}

function parsePreviousSnapshots(value: unknown): ManagedSnapshot[] | null {
  const rawList = Array.isArray(value) ? value : [value];
  const parsed: ManagedSnapshot[] = [];
  for (const item of rawList) {
    const snap = parseSnapshot(item);
    if (snap === null) return null;
    parsed.push(snap);
  }
  return parsed;
}

interface ManagedStateRead {
  state: ManagedPluginState | null;
  /** The exact text read, which the next state write must still find there. */
  text: string | null;
}

function readManagedState(root: string): PluginOutcome<ManagedStateRead> {
  const read = readExistingObject(root, MANAGED_PLUGIN_STATE);
  if (!read.ok) return read;
  if (read.value.object === null) return ok({ state: null, text: null });
  const v = read.value.object;
  const current = parseSnapshot(v);
  if (
    v.version !== 1 ||
    current === null ||
    typeof v.installedAt !== "string" ||
    typeof v.lastUpdated !== "string"
  )
    return fail(`${MANAGED_PLUGIN_STATE} in the claimed profile is malformed`);
  if (v.previous !== undefined) {
    const previous = parsePreviousSnapshots(v.previous);
    if (previous === null)
      return fail(
        `${MANAGED_PLUGIN_STATE} in the claimed profile has a malformed previous snapshot`,
      );
    return ok({
      state: {
        version: 1,
        ...current,
        installedAt: v.installedAt,
        lastUpdated: v.lastUpdated,
        previous,
      },
      text: read.value.text,
    });
  }
  return ok({
    state: {
      version: 1,
      ...current,
      installedAt: v.installedAt,
      lastUpdated: v.lastUpdated,
    },
    text: read.value.text,
  });
}

function managedSnapshots(
  managed: ManagedPluginState | null,
): readonly ManagedSnapshot[] {
  if (managed === null) return [];
  return managed.previous === undefined
    ? [managed]
    : [managed, ...managed.previous];
}

/** A file the plan replaces, and the exact text it planned from (`null`: the file did not exist). */
interface PlannedWrite {
  content: string;
  expected: string | null;
}

function planSettings(root: string): PluginOutcome<PlannedWrite | null> {
  const existing = readExistingObject(root, SETTINGS_REL);
  if (!existing.ok) return existing;
  if (existing.value.object === null)
    return ok({
      content: `${JSON.stringify({ enabledPlugins: { [PLUGIN_ID]: true } }, null, 2)}\n`,
      expected: null,
    });
  const enabled = existing.value.object.enabledPlugins;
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
  snapshots: readonly ManagedSnapshot[],
  version: string,
): PluginOutcome<PlannedWrite | null> {
  const content = marketplaceJson(version);
  const existing = readExistingText(root, MARKETPLACE_MANIFEST_REL);
  if (!existing.ok) return existing;
  if (existing.value === null) return ok({ content, expected: null });
  const matchesManaged = snapshots.some(
    (s) => existing.value === s.marketplaceContent,
  );
  if (!matchesManaged)
    return fail(
      `${MARKETPLACE_MANIFEST_REL} in the claimed profile is not Jig's own marketplace manifest; move or remove it, since Jig does not replace it`,
    );
  return existing.value === content
    ? ok(null)
    : ok({ content, expected: existing.value });
}

function isManagedMarketplaceEntry(
  entry: unknown,
  snapshots: readonly ManagedSnapshot[],
): boolean {
  if (!isMapping(entry) || !isMapping(entry.source)) return false;
  const source = entry.source;
  return snapshots.some(
    (s) =>
      entry.installLocation === s.marketplaceLocation &&
      source.source === "git" &&
      source.url === MARKETPLACE_URL &&
      source.ref === MARKETPLACE_REF &&
      entry.autoUpdate === false,
  );
}

function planKnownMarketplaces(
  root: string,
  snapshots: readonly ManagedSnapshot[],
  marketplaceLocation: string,
  lastUpdated: string,
  unchanged: boolean,
): PluginOutcome<PlannedWrite | null> {
  const existing = readExistingObject(root, KNOWN_MARKETPLACES_REL);
  if (!existing.ok) return existing;
  const base = existing.value.object ?? {};
  const hasJig = Object.hasOwn(base, MARKETPLACE_NAME);
  if (hasJig) {
    if (!isManagedMarketplaceEntry(base[MARKETPLACE_NAME], snapshots))
      return fail(
        `${KNOWN_MARKETPLACES_REL} in the claimed profile already declares ${MARKETPLACE_NAME} outside Jig's managed profile; move or remove it, since Jig does not replace it`,
      );
    const currentEntry = base[MARKETPLACE_NAME];
    if (
      unchanged &&
      isMapping(currentEntry) &&
      currentEntry.installLocation === marketplaceLocation
    )
      return ok(null);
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
  return ok({
    content: `${JSON.stringify(next, null, 2)}\n`,
    expected: existing.value.text,
  });
}

interface ManagedInstall {
  installPath: string;
  version: string;
}

function namesManagedInstall(
  entry: Record<string, unknown>,
  installs: readonly ManagedInstall[],
): boolean {
  return installs.some(
    (i) => entry.installPath === i.installPath && entry.version === i.version,
  );
}

/**
 * Whether every `jig@jig` entry is Jig's: the one user-scoped entry Jig
 * writes, and any project-scoped entries Claude Code adds when a session in a
 * repository whose settings enable `jig@jig` runs on the profile, each naming
 * an install Jig made.
 */
function isManagedInstalledEntries(
  entries: unknown,
  installs: readonly ManagedInstall[],
): entries is Record<string, unknown>[] {
  if (!Array.isArray(entries)) return false;
  let users = 0;
  for (const entry of entries) {
    if (!isMapping(entry) || !namesManagedInstall(entry, installs))
      return false;
    if (entry.scope === "user") users++;
    else if (
      entry.scope !== "project" ||
      typeof entry.projectPath !== "string" ||
      entry.projectPath === ""
    )
      return false;
  }
  return users === 1;
}

function planInstalledPlugins(
  root: string,
  snapshots: readonly ManagedSnapshot[],
  pluginRoot: string,
  version: string,
  installedAt: string,
  lastUpdated: string,
  unchanged: boolean,
): PluginOutcome<PlannedWrite | null> {
  const existing = readExistingObject(root, INSTALLED_PLUGINS_REL);
  if (!existing.ok) return existing;
  if (
    existing.value.object !== null &&
    (existing.value.object.version !== 2 ||
      !isMapping(existing.value.object.plugins))
  )
    return fail(
      `${INSTALLED_PLUGINS_REL} in the claimed profile has an unsupported format`,
    );
  const plugins =
    existing.value.object === null
      ? {}
      : (existing.value.object.plugins as Record<string, unknown>);
  const current: ManagedInstall = { installPath: pluginRoot, version };
  const userEntry = {
    scope: "user",
    installPath: pluginRoot,
    version,
    installedAt,
    lastUpdated,
  };
  let entries: Record<string, unknown>[] = [userEntry];
  if (Object.hasOwn(plugins, PLUGIN_ID)) {
    const installs: ManagedInstall[] = snapshots.map((s) => ({
      installPath: s.installPath,
      version: s.pluginVersion,
    }));
    const managed = plugins[PLUGIN_ID];
    if (!isManagedInstalledEntries(managed, installs))
      return fail(
        `${INSTALLED_PLUGINS_REL} in the claimed profile already declares ${PLUGIN_ID} outside Jig's managed profile; move or remove it, since Jig does not replace it`,
      );
    if (unchanged && managed.every((e) => namesManagedInstall(e, [current])))
      return ok(null);
    // Claude Code's project entries follow Jig's install, so none is left
    // naming a cached version the upgrade prunes.
    entries = managed.map((e) =>
      e.scope === "user"
        ? userEntry
        : namesManagedInstall(e, [current])
          ? e
          : { ...e, installPath: pluginRoot, version, lastUpdated },
    );
  }
  const next = {
    ...(existing.value.object ?? {}),
    version: 2,
    plugins: { ...plugins, [PLUGIN_ID]: entries },
  };
  return ok({
    content: `${JSON.stringify(next, null, 2)}\n`,
    expected: existing.value.text,
  });
}

function readCacheEntries(cacheDir: string): PluginOutcome<Dirent[] | null> {
  const stat = attempt(
    "plugin",
    `${PLUGIN_CACHE_REL} in the claimed profile could not be inspected`,
    () => lstatSync(cacheDir, { throwIfNoEntry: false }),
  );
  if (!stat.ok) return stat;
  if (stat.value === undefined) return ok(null);
  if (!stat.value.isDirectory())
    return fail(
      `${PLUGIN_CACHE_REL} in the claimed profile is not a directory`,
    );
  return attempt(
    "plugin",
    `${PLUGIN_CACHE_REL} in the claimed profile could not be listed`,
    () => readdirSync(cacheDir, { withFileTypes: true }),
  );
}

function planStalePluginCache(
  root: string,
  currentVersion: string,
  ownedVersions: ReadonlySet<string>,
): PluginOutcome<string[]> {
  const cacheDir = resolveSafeProfilePath(root, PLUGIN_CACHE_REL);
  if (!cacheDir.ok)
    return fail(cacheDir.failure.reason, cacheDir.failure.cause);
  const entries = readCacheEntries(cacheDir.value);
  if (!entries.ok) return entries;
  if (entries.value === null) return ok([]);
  const stalePaths: string[] = [];
  for (const entry of entries.value) {
    if (entry.name === currentVersion) continue;
    if (entry.isSymbolicLink())
      return fail(
        `${PLUGIN_CACHE_REL}/${entry.name} in the claimed profile is a symbolic link`,
      );
    // Only a version Jig itself registered is Jig's to prune; an entry no
    // managed snapshot names is the operator's and is left as it is.
    if (!entry.isDirectory() || !ownedVersions.has(entry.name)) continue;
    const stale = resolveSafeProfilePath(
      root,
      `${PLUGIN_CACHE_REL}/${entry.name}`,
    );
    if (!stale.ok) return fail(stale.failure.reason, stale.failure.cause);
    stalePaths.push(stale.value);
  }
  return ok(stalePaths);
}

function removeStalePluginCache(paths: readonly string[]): PluginOutcome<void> {
  for (const stale of paths) {
    const removed = attempt(
      "plugin",
      "obsolete cached plugin versions could not be removed from the claimed profile",
      () => rmSync(stale, { recursive: true, force: true }),
    );
    if (!removed.ok) return removed;
  }
  return ok(undefined);
}

interface PlannedProfile {
  writes: Record<string, PlannedWrite>;
  staleCache: string[];
  commitState: ManagedPluginState;
  prepareState: ManagedPluginState | null;
  /** The managed-state text the plan read, which every state write must still find. */
  prepareExpected: string | null;
}

function snapshotOf(state: ManagedSnapshot): ManagedSnapshot {
  return {
    pluginVersion: state.pluginVersion,
    installPath: state.installPath,
    marketplaceLocation: state.marketplaceLocation,
    marketplaceContent: state.marketplaceContent,
  };
}

function isStateUnchanged(
  managed: ManagedPluginState | null,
  version: string,
  pluginRoot: string,
  marketplaceLocation: string,
): boolean {
  return (
    managed !== null &&
    managed.previous === undefined &&
    managed.pluginVersion === version &&
    managed.installPath === pluginRoot &&
    managed.marketplaceLocation === marketplaceLocation
  );
}

function snapshotKey(s: ManagedSnapshot): string {
  return `${s.pluginVersion}\0${s.installPath}\0${s.marketplaceLocation}\0${s.marketplaceContent}`;
}

function buildStateTransition(
  managed: ManagedPluginState | null,
  commitState: ManagedPluginState,
  unchanged: boolean,
  hasWrites: boolean,
): ManagedPluginState | null {
  if (managed !== null && unchanged && !hasWrites) return null;
  if (managed === null) return commitState;
  const seen = new Set<string>([snapshotKey(commitState)]);
  const previous: ManagedSnapshot[] = [];
  for (const snap of managedSnapshots(managed)) {
    const key = snapshotKey(snap);
    if (seen.has(key)) continue;
    seen.add(key);
    previous.push(snapshotOf(snap));
  }
  return previous.length === 0 ? commitState : { ...commitState, previous };
}

function collectPlannedWrites(
  settings: PlannedWrite | null,
  manifest: PlannedWrite | null,
  known: PlannedWrite | null,
  installed: PlannedWrite | null,
): Record<string, PlannedWrite> {
  const writes: Record<string, PlannedWrite> = {};
  if (settings !== null) writes[SETTINGS_REL] = settings;
  if (manifest !== null) writes[MARKETPLACE_MANIFEST_REL] = manifest;
  if (known !== null) writes[KNOWN_MARKETPLACES_REL] = known;
  if (installed !== null) writes[INSTALLED_PLUGINS_REL] = installed;
  return writes;
}

function planProfile(
  root: string,
  managed: ManagedPluginState | null,
  managedText: string | null,
  pluginRoot: string,
  version: string,
  marketplaceLocation: string,
): PluginOutcome<PlannedProfile> {
  const snapshots = managedSnapshots(managed);
  const unchanged = isStateUnchanged(
    managed,
    version,
    pluginRoot,
    marketplaceLocation,
  );
  const now = currentIso();
  const installedAt = managed?.installedAt ?? now;
  const lastUpdated = unchanged && managed !== null ? managed.lastUpdated : now;

  const settings = planSettings(root);
  if (!settings.ok) return settings;
  const manifest = planMarketplaceManifest(root, snapshots, version);
  if (!manifest.ok) return manifest;
  const known = planKnownMarketplaces(
    root,
    snapshots,
    marketplaceLocation,
    lastUpdated,
    unchanged,
  );
  if (!known.ok) return known;
  const installed = planInstalledPlugins(
    root,
    snapshots,
    pluginRoot,
    version,
    installedAt,
    lastUpdated,
    unchanged,
  );
  if (!installed.ok) return installed;
  const ownedVersions = new Set<string>(snapshots.map((s) => s.pluginVersion));
  ownedVersions.add(version);
  const staleCache = planStalePluginCache(root, version, ownedVersions);
  if (!staleCache.ok) return staleCache;

  const writes = collectPlannedWrites(
    settings.value,
    manifest.value,
    known.value,
    installed.value,
  );
  const commitState: ManagedPluginState = {
    version: 1,
    pluginVersion: version,
    installPath: pluginRoot,
    marketplaceLocation,
    marketplaceContent: marketplaceJson(version),
    installedAt,
    lastUpdated,
  };
  const prepareState = buildStateTransition(
    managed,
    commitState,
    unchanged,
    Object.keys(writes).length > 0,
  );
  return ok({
    writes,
    staleCache: staleCache.value,
    commitState,
    prepareState,
    prepareExpected: managedText,
  });
}

/** `stale`: a file the plan replaces changed after planning, so nothing more of it is applied. */
type PlanApplied = "written" | "stale";

function writeChecked(
  configDir: string,
  files: Readonly<Record<string, string>>,
  expected?: Readonly<Record<string, string | null>>,
): PluginOutcome<PlanApplied> {
  const written = writeProviderPinFiles(configDir, files, false, expected);
  if (written.ok) return ok("written");
  if (written.failure.code === "pin-write-conflict") return ok("stale");
  return fail(written.failure.reason, written.failure.cause);
}

function stateText(state: ManagedPluginState): string {
  return `${JSON.stringify(state, null, 2)}\n`;
}

function applyState(
  configDir: string,
  state: ManagedPluginState,
  expected: string | null,
): PluginOutcome<PlanApplied> {
  return writeChecked(
    configDir,
    { [MANAGED_PLUGIN_STATE]: stateText(state) },
    { [MANAGED_PLUGIN_STATE]: expected },
  );
}

function applyWrites(
  configDir: string,
  writes: Readonly<Record<string, PlannedWrite>>,
): PluginOutcome<PlanApplied> {
  const contents: Record<string, string> = {};
  const expected: Record<string, string | null> = {};
  for (const [rel, write] of Object.entries(writes)) {
    contents[rel] = write.content;
    expected[rel] = write.expected;
  }
  return writeChecked(configDir, contents, expected);
}

/** Whether applying stopped: a failure, or a plan gone stale under a concurrent writer. */
function stopped(result: PluginOutcome<PlanApplied>): boolean {
  return !result.ok || result.value === "stale";
}

function applyPlan(
  configDir: string,
  plan: PlannedProfile,
): PluginOutcome<PlanApplied> {
  // Record managed state before mutating Claude Code's files so a mid-write
  // crash recovers cleanly on the next launch rather than bricking the profile.
  if (plan.prepareState !== null) {
    const prepared = applyState(
      configDir,
      plan.prepareState,
      plan.prepareExpected,
    );
    if (stopped(prepared)) return prepared;
  }
  if (Object.keys(plan.writes).length > 0) {
    const written = applyWrites(configDir, plan.writes);
    if (stopped(written)) return written;
  }
  if (plan.prepareState?.previous !== undefined) {
    const committed = applyState(
      configDir,
      plan.commitState,
      stateText(plan.prepareState),
    );
    if (stopped(committed)) return committed;
  }
  const removed = removeStalePluginCache(plan.staleCache);
  return removed.ok ? ok("written") : removed;
}

/**
 * Apply one plan, replanning while a shared Claude Code file changes underneath
 * it, up to `PLAN_ATTEMPTS` times.
 */
const PLAN_ATTEMPTS = 3;

function provisionPlanned(
  root: string,
  pluginRoot: string,
  version: string,
  marketplaceLocation: string,
): PluginOutcome<PlanApplied> {
  let last: PluginOutcome<PlanApplied> = ok("stale");
  for (let attempt = 0; attempt < PLAN_ATTEMPTS; attempt++) {
    const managed = readManagedState(root);
    if (!managed.ok) return managed;
    const planned = planProfile(
      root,
      managed.value.state,
      managed.value.text,
      pluginRoot,
      version,
      marketplaceLocation,
    );
    if (!planned.ok) return planned;
    last = applyPlan(root, planned.value);
    if (!last.ok || last.value === "written") return last;
  }
  return fail(
    "a shared Claude Code file in the claimed profile kept changing while Jig provisioned its plugin; the changed file was left as it is, so retry when no other session is updating the profile",
  );
}

/**
 * Provision or refresh the running Jig plugin (`jig@jig`) inside a claimed
 * Claude Code provider profile (`configDir`). Serialized per profile; validates
 * every file and cache directory before writing so unmanaged operator files are
 * never overwritten, keeps a version's cache directory only when Jig registered
 * it, replans when a shared file changes underneath it, and fails closed.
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
  const marketplaceLocation = resolveSafeProfilePath(root, MARKETPLACE_DIR_REL);
  if (!marketplaceLocation.ok)
    return fail(
      marketplaceLocation.failure.reason,
      marketplaceLocation.failure.cause,
    );

  const lock = acquireProfileLock(root, LOCK_REL);
  if (!lock.ok) return lock;
  try {
    const applied = provisionPlanned(
      root,
      pluginRoot,
      version,
      marketplaceLocation.value,
    );
    return applied.ok ? ok(undefined) : applied;
  } finally {
    lock.value();
  }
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
