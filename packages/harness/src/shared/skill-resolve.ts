/**
 * Whether a skill name a repository's configuration gives resolves to a
 * skill installed where an agent would find it: the repository's own
 * project skills, the user's skills, this plugin's skills, and, for a name
 * `<plugin>:<skill>`, that enabled plugin install Claude Code records for the repository.
 *
 * A name is written as an agent invokes it: `migration-safety`,
 * `/migration-safety`, `jig:review` or `/jig:review`. A configured skill
 * that resolves to nothing is named, never dropped in silence: an agent told
 * to use it would find nothing to run.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";

/** This plugin's name, the prefix its skills are invoked by. */
export const PLUGIN_NAME = "jig";

/** A skill name's characters: no path separator, no `..`. */
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Where skills are looked for. */
export interface SkillSearch {
  /** The folder a session starts in, mostly the repository root, whose `.claude/skills` and `.agents/skills` hold its project skills. */
  root: string;
  /** Claude Code's configuration directory (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
  claudeDir: string;
  /** Where Claude Code records its plugins, when not in `claudeDir`. */
  pluginsDir?: string;
  /** Claude Code's user settings file, when not `settings.json` in `claudeDir`. */
  userSettings?: string;
  /** Claude Code's own configuration file, whose `env` block it applies too. */
  globalConfig?: string;
  /** Codex's home (`CODEX_HOME`, else `~/.codex`). */
  codexDir: string;
  /** The user's home, whose `.agents/skills` holds skills either tool reads. */
  home: string;
  /** This plugin's `skills/` directory, or `null` where it is not known. */
  pluginSkills: string | null;
  /** Where managed settings are read from; the platform's directory when unset. */
  managedDir?: string;
  /** The platform whose settings locations apply; this process's when unset. */
  platform?: NodeJS.Platform;
}

/** Whether Claude Code reads this value of an environment variable as on. */
export const envOn = (value: unknown): boolean =>
  /^\s*(1|true|yes|on)\s*$/i.test(String(value));

/** The search for `root`, from the environment and this plugin's own place, unless a program outside the plugin says where that is. */
export function skillSearch(
  root: string,
  env: Record<string, string | undefined> = process.env,
  pluginSkills: string | null = join(
    import.meta.dir,
    "../../../../plugin/skills",
  ),
): SkillSearch {
  const home = env.HOME ?? homedir();
  const claudeDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  // In this mode Claude Code has a settings file and a plugins folder of their own.
  const cowork = envOn(env.CLAUDE_CODE_USE_COWORK_PLUGINS);
  const pluginsDir =
    env.CLAUDE_CODE_PLUGIN_CACHE_DIR ||
    (cowork ? join(claudeDir, "cowork_plugins") : undefined);
  return {
    root,
    claudeDir,
    ...(cowork
      ? { userSettings: join(claudeDir, "cowork_settings.json") }
      : {}),
    globalConfig: join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"),
    ...(pluginsDir ? { pluginsDir } : {}),
    codexDir: env.CODEX_HOME || join(home, ".codex"),
    home,
    pluginSkills,
  };
}

/** `name` split into its plugin (or `null`) and skill, or `null` when it is no skill name. */
export function parseSkillName(
  name: string,
): { plugin: string | null; skill: string } | null {
  const bare = name.trim().replace(/^\//, "");
  const parts = bare.split(":");
  if (parts.length > 2) return null;
  const skill = parts.at(-1) ?? "";
  const plugin = parts.length === 2 ? (parts[0] ?? "") : null;
  if (!SKILL_NAME.test(skill)) return null;
  if (plugin !== null && !SKILL_NAME.test(plugin)) return null;
  return { plugin, skill };
}

const skillFile = (dir: string | null, skill: string): string | null => {
  if (dir === null) return null;
  const file = join(dir, skill, "SKILL.md");
  return existsSync(file) ? file : null;
};

const entries = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch (e) {
    swallow(e, `${dir} cannot be listed, so it holds no installed skill`);
    return [];
  }
};

/** A JSON object file's content, or why there is none: `absent` (no such file) or `invalid`. */
type JsonRead =
  | { status: "ok"; value: Record<string, unknown> }
  | { status: "absent" }
  | { status: "invalid" };

function readJson(path: string): JsonRead {
  let text: string;
  try {
    const bytes = readFileSync(path);
    const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
    text = bytes.toString(utf16 ? "utf16le" : "utf8");
  } catch (e) {
    swallow(e, `${path} cannot be read, so it records nothing`);
    return { status: existsSync(path) ? "invalid" : "absent" };
  }
  try {
    // Claude Code reads a file that begins with a byte order mark, in UTF-8 or UTF-16LE.
    const v: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? { status: "ok", value: v as Record<string, unknown> }
      : { status: "invalid" };
  } catch (e) {
    swallow(e, `${path} is not JSON, so it records nothing`);
    return { status: "invalid" };
  }
}

/** The object the JSON file at `path` holds, or `null` when it holds none. */
export function readRecord(path: string): Record<string, unknown> | null {
  const read = readJson(path);
  return read.status === "ok" ? read.value : null;
}

/**
 * The main checkout of the repository `start` is in: Claude Code keeps
 * `settings.local.json` there, not in a linked worktree or a subfolder. `start`
 * itself outside a repository, and in one whose root is the user's `home`.
 */
function mainCheckout(start: string, home: string): string {
  let at = resolve(start);
  while (!existsSync(join(at, ".git"))) {
    if (dirname(at) === at) return start;
    at = dirname(at);
  }
  const main = linkedFrom(at);
  return main === resolve(home) ? start : main;
}

/** The main checkout of the linked worktree `root`, or `root` itself when it is none or the link cannot be read. */
function linkedFrom(root: string): string {
  const dotGit = join(root, ".git");
  let text: string;
  try {
    text = readFileSync(dotGit, "utf8");
  } catch (e) {
    swallow(e, `${dotGit} is no worktree link, so ${root} is its own checkout`);
    return root;
  }
  const line = text.split(/\r?\n/).find((l) => l.startsWith("gitdir:"));
  const gitdir = line?.slice("gitdir:".length).trim();
  if (!gitdir) return root;
  // A linked worktree's gitdir is `<main>/.git/worktrees/<name>`: take the
  // pair from the end, since `<name>` may itself be `worktrees`.
  const parts = resolve(root, gitdir).split(sep);
  if (parts.at(-2) !== "worktrees" || parts.at(-3) !== ".git") return root;
  return parts.slice(0, -3).join(sep) || root;
}

/** Where an organization's managed settings are read from, per platform. */
function managedSettingsDir(search: SkillSearch): string {
  if (search.managedDir !== undefined) return search.managedDir;
  const platform = search.platform ?? process.platform;
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode";
  return "/etc/claude-code";
}

/**
 * Managed enablement of `id`: `managed-settings.json`, then the files of
 * `managed-settings.d` in alphabetical order, the last that names it winning.
 */
function managedEnablement(
  search: SkillSearch,
  id: string,
): boolean | undefined {
  const dir = managedSettingsDir(search);
  const on = (file: string) => enablement(readRecord(file), id);
  const dropIns = entries(join(dir, "managed-settings.d"))
    .filter((f) => !f.startsWith(".") && f.endsWith(".json"))
    .sort((a, b) => a.localeCompare(b))
    .map((f) => join(dir, "managed-settings.d", f));
  let result: boolean | undefined;
  for (const file of [join(dir, "managed-settings.json"), ...dropIns])
    result = on(file) ?? result;
  return result;
}

/** `enabledPlugins[id]` in `settings`, or `undefined` when they say nothing. */
function enablement(
  settings: Record<string, unknown> | null,
  id: string,
): boolean | undefined {
  const enabled = settings?.enabledPlugins;
  if (typeof enabled !== "object" || enabled === null) return undefined;
  const setting = (enabled as Record<string, unknown>)[id];
  return typeof setting === "boolean" ? setting : undefined;
}

/** Where `settings.local.json` lives: the main checkout, except on Windows, which keeps it in the worktree. */
const localSettingsRoot = (search: SkillSearch): string =>
  (search.platform ?? process.platform) === "win32"
    ? search.root
    : mainCheckout(search.root, search.home);

/** One file Claude Code reads settings from, and what it holds. */
export interface SettingsLayer {
  file: string;
  /** Whose it is: the host's, the repository's shared file, or one person's file inside the repository. */
  from: "host" | "checkout" | "local";
  settings: Record<string, unknown> | null;
}

/**
 * The files below the managed settings and `--settings` that a Claude Code
 * session started in `search.root` is known to read settings from, a later one
 * winning. Claude Code may read others: a setting missing here is unknown, not
 * unset. Two rules are not visible in the list: the shared file is that of the
 * start folder alone, and of its own configuration file Claude Code takes only
 * the `env` block.
 */
export function settingsLayers(search: SkillSearch): SettingsLayer[] {
  const inside = (root: string, name: string) => join(root, ".claude", name);
  const layer = (from: SettingsLayer["from"], file: string): SettingsLayer => ({
    file,
    from,
    settings: readRecord(file),
  });
  // Claude Code prefers the older name of its configuration file where it exists.
  const own = [
    ...(search.globalConfig === undefined ? [] : [search.globalConfig]),
    join(search.claudeDir, ".config.json"),
  ].map((file) => ({
    ...layer("host", file),
    settings: { env: readRecord(file)?.env },
  }));
  return [
    ...own,
    layer(
      "host",
      search.userSettings ?? join(search.claudeDir, "settings.json"),
    ),
    layer("checkout", inside(search.root, "settings.json")),
    layer("local", inside(search.root, "settings.local.json")),
    layer("local", inside(localSettingsRoot(search), "settings.local.json")),
  ];
}

/**
 * Whether plugin `id` is turned off for `search.root`. Managed settings
 * decide first; otherwise the last of `layers` that names it. An unreadable
 * layer counts as turning nothing off.
 */
function disabled(
  search: SkillSearch,
  id: string,
  layers: readonly SettingsLayer[],
): boolean {
  const managed = managedEnablement(search, id);
  if (managed !== undefined) return !managed;
  let off = false;
  for (const { settings } of layers) {
    const setting = enablement(settings, id);
    if (setting !== undefined) off = !setting;
  }
  return off;
}

/** Whether `rel`, a relative path, stays inside its origin. */
const inside = (rel: string): boolean =>
  rel === "" ||
  (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));

/** Claude Code's plugins directory: its install record and its cache. */
const pluginsDir = (search: SkillSearch): string =>
  search.pluginsDir ?? join(search.claudeDir, "plugins");

/** One install of a plugin, as Claude Code records it. */
interface Install {
  scope?: unknown;
  installPath: string;
}

/**
 * Whether an install record applies to `search.root`: user-wide (`user`, or no
 * scope) or `managed`, or scoped (`project`, `local`) to a directory holding
 * it or its main checkout. Any other
 * scope, or a scoped install without a project path, applies nowhere.
 */
function appliesHere(install: unknown, search: SkillSearch): boolean {
  const i = install as { scope?: unknown; projectPath?: unknown } | null;
  if (i === null || typeof i !== "object") return false;
  if (i.scope === undefined || i.scope === "user" || i.scope === "managed")
    return true;
  if (i.scope !== "project" && i.scope !== "local") return false;
  if (typeof i.projectPath !== "string" || i.projectPath === "") return false;
  const project = resolve(i.projectPath);
  // A project install is shared with every worktree of its repository.
  return [search.root, mainCheckout(search.root, search.home)].some((r) =>
    inside(relative(project, resolve(r))),
  );
}

/**
 * The enabled installs of `plugin` that apply to
 * `search.root`, from Claude Code's own record
 * (`plugins/installed_plugins.json`), or `null` when that record is absent:
 * only then is the cache scanned. A record that cannot be read or is not the
 * expected shape answers nothing.
 */
function pluginInstalls(
  search: SkillSearch,
  plugin: string,
  layers = settingsLayers(search),
): Install[] | null {
  const record = readJson(join(pluginsDir(search), "installed_plugins.json"));
  if (record.status === "absent") return null;
  if (record.status === "invalid") return [];
  const plugins = record.value.plugins;
  if (typeof plugins !== "object" || plugins === null) return [];
  return Object.entries(plugins)
    .filter(
      ([id]) => id.split("@")[0] === plugin && !disabled(search, id, layers),
    )
    .flatMap(([, installs]) =>
      (Array.isArray(installs) ? installs : []).filter(
        (i): i is Install =>
          appliesHere(i, search) && typeof i.installPath === "string",
      ),
    );
}

/**
 * The folder of the copy of `plugin` a Claude Code session in `search.root`
 * loads, or `null` when its record names none: the user's own install, where
 * one directory has another beside it. A copy that only a file inside the
 * repository turns off is named too, because the repository's content does
 * not decide which guard its own drive runs under.
 */
export function loadedPluginRoot(
  search: SkillSearch,
  plugin: string,
): string | null {
  const layers = settingsLayers(search);
  const installs =
    [layers, layers.filter(({ from }) => from === "host")]
      .map((from) => pluginInstalls(search, plugin, from) ?? [])
      .find((found) => found.length > 0) ?? [];
  const own = installs.find(
    ({ scope }) => scope !== "project" && scope !== "local",
  );
  return (own ?? installs[0])?.installPath ?? null;
}

/**
 * A skill of an installed Claude Code plugin. Where Claude Code's install
 * record exists, only an enabled install answers, so a stale cached version
 * or a disabled plugin does not; without the record, any
 * `<cache>/<marketplace>/<plugin>/<version>/skills/<skill>` does.
 */
function pluginCacheSkill(
  search: SkillSearch,
  plugin: string,
  skill: string,
): string | null {
  const installed = pluginInstalls(search, plugin);
  if (installed !== null) {
    for (const { installPath } of installed) {
      const found = skillFile(join(installPath, "skills"), skill);
      if (found !== null) return found;
    }
    return null;
  }
  const cache = join(pluginsDir(search), "cache");
  for (const marketplace of entries(cache))
    for (const version of entries(join(cache, marketplace, plugin))) {
      const found = skillFile(
        join(cache, marketplace, plugin, version, "skills"),
        skill,
      );
      if (found !== null) return found;
    }
  return null;
}

/** The `SKILL.md` the name resolves to, or `null` when nothing installed answers it. */
export function resolveSkill(name: string, search: SkillSearch): string | null {
  const parsed = parseSkillName(name);
  if (parsed === null) return null;
  const { plugin, skill } = parsed;
  if (plugin === PLUGIN_NAME) return skillFile(search.pluginSkills, skill);
  if (plugin !== null) return pluginCacheSkill(search, plugin, skill);
  for (const dir of [
    join(search.root, ".claude", "skills"),
    join(search.root, ".agents", "skills"),
    join(search.claudeDir, "skills"),
    join(search.home, ".agents", "skills"),
    join(search.codexDir, "skills"),
    search.pluginSkills,
  ]) {
    const found = skillFile(dir, skill);
    if (found !== null) return found;
  }
  return null;
}

/** The names among `names` that resolve to nothing, each once, in order. */
export function missingSkills(
  names: readonly string[],
  search: SkillSearch,
): string[] {
  return [...new Set(names)].filter((n) => resolveSkill(n, search) === null);
}
