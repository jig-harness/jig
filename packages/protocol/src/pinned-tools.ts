// Scope: the tools a repository pins in a mise configuration file (`mise.toml`
// or `.mise.toml`) and the matching installations the host already has under
// mise. Only the `[tools]` table is read: no setting, environment, hook or
// command of the file runs, and nothing is installed. A caller mounts the
// installations resolved here read-only and refuses a pinned tool the host
// does not have.
import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";

/** The files mise reads at a repository's top, in the order they are merged. */
export const MISE_FILES = [".mise.toml", "mise.toml"] as const;

/** An environment of the host that runs the preparation or the agent. */
export type HostEnvironment = Readonly<Record<string, string | undefined>>;

/** One tool a repository pins, at the version its mise file names. */
export interface PinnedTool {
  readonly name: string;
  readonly version: string;
  /** The file that names it, when known. */
  readonly source?: string | undefined;
}

/** A pinned tool found on the host, ready to mount read-only into a sandbox. */
export interface PinnedToolInstall {
  readonly tool: PinnedTool;
  /** Its installation on the host, mounted read-only at the path the sandbox uses. */
  readonly installDir: string;
  /** Where the sandbox shows it. */
  readonly at: string;
  /** Directories of the sandbox's PATH that hold its programs, in order. */
  readonly pathDirs: readonly string[];
}

export interface PinnedToolsResolution {
  readonly provided: readonly PinnedToolInstall[];
  readonly missing: readonly PinnedTool[];
}

export type ParsedPinnedTools =
  | { readonly ok: true; readonly tools: readonly PinnedTool[] }
  | { readonly ok: false; readonly reason: string };

export type ReadPinnedTools =
  | { readonly ok: true; readonly tools: readonly PinnedTool[] }
  | { readonly ok: false; readonly reason: string };

/** The largest mise file read. */
export const MAX_MISE_BYTES = 1 << 20;

const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Mise's words for "not one pinned version". */
const isFloating = (version: string): boolean =>
  /^(?:latest|system)$/i.test(version);

/**
 * The version a tool's entry pins: a string, a table's `version`, or the first
 * of a list, which mise puts first on `PATH`. `null` is a form not read here.
 */
const versionOf = (spec: unknown): string | null => {
  if (typeof spec === "string") return spec.trim();
  if (isTable(spec) && typeof spec.version === "string")
    return spec.version.trim();
  if (Array.isArray(spec) && spec.length > 0) return versionOf(spec[0]);
  return null;
};

type Pin =
  | { readonly tool: PinnedTool }
  | { readonly skip: true }
  | { readonly reason: string };

function pinOf(key: string, spec: unknown, source: string | undefined): Pin {
  const name = key.trim();
  if (name === "" || spec === false) return { skip: true };
  const version = versionOf(spec);
  if (version === null)
    return {
      reason: `the version of "${name}" in "tools" is in a form that cannot be read`,
    };
  if (version === "" || isFloating(version)) return { skip: true };
  return {
    tool: { name, version, ...(source === undefined ? {} : { source }) },
  };
}

/** The `[tools]` table of a mise TOML file's text, or why it cannot be read. */
function toolsTable(
  text: string,
): { readonly table: Record<string, unknown> } | { readonly reason: string } {
  let document: unknown;
  try {
    document = Bun.TOML.parse(text);
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    return { reason: `it is not TOML (${said.slice(0, 200)})` };
  }
  if (document === undefined || document === null) return { table: {} };
  if (!isTable(document)) return { reason: "it is not a table" };
  const table = document.tools;
  if (table === undefined || table === null) return { table: {} };
  return isTable(table) ? { table } : { reason: '"tools" is not a table' };
}

/** The pinned tools named by a mise TOML file's text, or why it cannot be read. */
export function parsePinnedTools(
  text: string,
  source?: string,
): ParsedPinnedTools {
  const read = toolsTable(text);
  if ("reason" in read) return { ok: false, reason: read.reason };
  const tools: PinnedTool[] = [];
  for (const [key, spec] of Object.entries(read.table)) {
    const pin = pinOf(key, spec, source);
    if ("reason" in pin) return { ok: false, reason: pin.reason };
    if ("tool" in pin) tools.push(pin.tool);
  }
  return { ok: true, tools };
}

const saidOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A mise file's text, `undefined` when absent, or why it cannot be read. */
export type MiseFileRead =
  | { readonly text?: string }
  | { readonly reason: string };

/** The text of the mise file `name` at `dir`. */
function readMiseFile(dir: string, name: string): MiseFileRead {
  const path = join(dir, name);
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return {};
    if (!stat.isFile()) return { reason: `${name} is not a regular file` };
    if (stat.size > MAX_MISE_BYTES)
      return { reason: `${name} is larger than ${MAX_MISE_BYTES} bytes` };
    return { text: readFileSync(path, "utf8") };
  } catch (error) {
    return { reason: `${name} cannot be read (${saidOf(error)})` };
  }
}

/** The pinned tools of the mise files that `read` returns; a later file overrides an earlier one's tool. */
export function readPinnedToolsWith(
  read: (name: (typeof MISE_FILES)[number]) => MiseFileRead,
): ReadPinnedTools {
  const merged = new Map<string, PinnedTool>();
  for (const name of MISE_FILES) {
    const file = read(name);
    if ("reason" in file) return { ok: false, reason: file.reason };
    if (file.text === undefined) continue;
    const parsed = parsePinnedTools(file.text, name);
    if (!parsed.ok) return { ok: false, reason: `${name}: ${parsed.reason}` };
    for (const tool of parsed.tools) merged.set(tool.name, tool);
  }
  return { ok: true, tools: [...merged.values()] };
}

/** The pinned tools of the mise files at `dir`'s top. */
export const readPinnedTools = (dir: string): ReadPinnedTools =>
  readPinnedToolsWith((name) => readMiseFile(dir, name));

/** Where mise keeps the installations of the host's user, from its environment. */
export function miseInstallsDir(env: HostEnvironment): string {
  const named = (key: string): string | undefined => {
    const value = env[key]?.trim();
    return value !== undefined && value !== "" ? value : undefined;
  };
  const installs = named("MISE_INSTALLS_DIR");
  if (installs !== undefined && isAbsolute(installs)) return join(installs);
  const data = named("MISE_DATA_DIR");
  if (data !== undefined && isAbsolute(data)) return join(data, "installs");
  const xdg = named("XDG_DATA_HOME");
  if (xdg !== undefined && isAbsolute(xdg))
    return join(xdg, "mise", "installs");
  const home = named("HOME") ?? homedir();
  return join(home, ".local", "share", "mise", "installs");
}

/** `value` without the dashes and dots that start or end it. */
function trimDashesAndDots(value: string): string {
  const edge = (char: string | undefined): boolean =>
    char === "-" || char === ".";
  let start = 0;
  let end = value.length;
  while (start < end && edge(value[start])) start += 1;
  while (end > start && edge(value[end - 1])) end -= 1;
  return value.slice(start, end);
}

const SAFE_PART = /^[A-Za-z0-9._:@+-]+$/;

/** Whether `value` names a directory below the installations, at most four levels deep. */
function isSafeName(value: string): boolean {
  if (value === "" || value.length > 200) return false;
  const parts = value.split("/");
  return (
    parts.length <= 4 &&
    parts.every((part) => part !== "." && part !== ".." && SAFE_PART.test(part))
  );
}

/**
 * Names an install directory may have for a tool spelled `name` in mise's
 * configuration. Mise keeps a backend-prefixed tool such as `npm:prettier` or
 * `github:owner/repo` under its kebab-cased full name, `npm-prettier` or
 * `github-owner-repo`.
 */
function candidateNames(name: string): string[] {
  const afterBackend = name.includes(":")
    ? name.slice(name.indexOf(":") + 1)
    : name;
  const leaf = (value: string): string =>
    value.slice(value.lastIndexOf("/") + 1);
  const slashDash = (value: string): string => value.replaceAll("/", "-");
  const kebab = (value: string): string =>
    slashDash(value).replaceAll(":", "-");
  const normalize = (value: string): string =>
    trimDashesAndDots(value.replace(/[^A-Za-z0-9._:@+-]+/g, "-"));
  return [
    ...new Set([
      name,
      kebab(name),
      afterBackend,
      leaf(name),
      leaf(afterBackend),
      slashDash(name),
      slashDash(afterBackend),
      normalize(name),
      normalize(afterBackend),
      normalize(leaf(name)),
    ]),
  ].filter(isSafeName);
}

const isDirectory = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

const withoutV = (version: string): string =>
  version.trim().replace(/^v(?=\d)/i, "");

/** Orders release names by their dot-separated numbers, the newest last. */
function compareReleases(left: string, right: string): number {
  const a = withoutV(left).split(".");
  const b = withoutV(right).split(".");
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff =
      (Number.parseInt(a[i] ?? "", 10) || 0) -
      (Number.parseInt(b[i] ?? "", 10) || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The installed version a pin names: the same version, give or take a leading
 * `v`, or for a partial pin such as `22` or `22.4` the newest installed release
 * it covers, as mise itself picks.
 */
function matchVersion(
  installed: readonly string[],
  pinned: string,
): string | undefined {
  const want = withoutV(pinned);
  const exact = installed.find((version) => withoutV(version) === want);
  if (exact !== undefined) return exact;
  if (!/^\d+(?:\.\d+)?$/.test(want)) return undefined;
  return installed
    .filter((version) => withoutV(version).startsWith(`${want}.`))
    .sort(compareReleases)
    .at(-1);
}

/** The directory below `installsRoot` that holds `tool`'s versions. */
function toolDirName(
  installsRoot: string,
  entries: readonly string[],
  tool: PinnedTool,
): string | undefined {
  const lower = new Map(entries.map((entry) => [entry.toLowerCase(), entry]));
  for (const candidate of candidateNames(tool.name)) {
    const listed = entries.includes(candidate)
      ? candidate
      : lower.get(candidate.toLowerCase());
    if (listed !== undefined) return listed;
    if (candidate.includes("/") && isDirectory(join(installsRoot, candidate)))
      return candidate;
  }
  return undefined;
}

const realpathOf = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch (error) {
    void error;
    return undefined;
  }
};

/** The real path of `path` when it lies within `root`. */
function realWithin(root: string, path: string): string | undefined {
  const real = realpathOf(path);
  return real !== undefined &&
    (real === root || real.startsWith(`${root}${sep}`))
    ? real
    : undefined;
}

const directoriesIn = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((entry) => isDirectory(join(dir, entry)));
  } catch (error) {
    void error;
    return [];
  }
};

/** The host installation of `tool` below `installsRoot`, when one matches. */
function findInstall(
  installsRoot: string,
  entries: readonly string[],
  tool: PinnedTool,
): string | undefined {
  const dirName = toolDirName(installsRoot, entries, tool);
  if (dirName === undefined) return undefined;
  const root = realpathOf(installsRoot);
  if (root === undefined) return undefined;
  const toolReal = realWithin(root, join(installsRoot, dirName));
  if (toolReal === undefined) return undefined;
  const version = matchVersion(directoriesIn(toolReal), tool.version);
  return version === undefined
    ? undefined
    : realWithin(root, join(toolReal, version));
}

/** The host directories that hold an installation's programs. */
function programDirs(installDir: string): string[] {
  const dirs = ["bin", "sbin"]
    .map((name) => join(installDir, name))
    .filter(isDirectory);
  return dirs.length > 0 ? [...dirs, installDir] : [installDir];
}

/** The pinned tools the host has installed under mise, and those it lacks. */
export function resolvePinnedTools(
  tools: readonly PinnedTool[],
  env: HostEnvironment,
): PinnedToolsResolution {
  const installsRoot = miseInstallsDir(env);
  let entries: string[] | undefined;
  try {
    entries = readdirSync(installsRoot);
  } catch {
    entries = undefined;
  }
  const provided: PinnedToolInstall[] = [];
  const missing: PinnedTool[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    const installDir =
      entries === undefined
        ? undefined
        : findInstall(installsRoot, entries, tool);
    if (installDir === undefined) {
      missing.push(tool);
      continue;
    }
    if (seen.has(installDir)) continue;
    seen.add(installDir);
    provided.push({
      tool,
      installDir,
      at: installDir,
      pathDirs: programDirs(installDir),
    });
  }
  return { provided, missing };
}

/** How a reason or a log names the pinned tools that could not be provided. */
export const describePinnedTools = (tools: readonly PinnedTool[]): string =>
  tools
    .map(
      ({ name, version, source }) =>
        `${name} ${version}${source === undefined ? "" : ` (${source})`}`,
    )
    .join(", ");
