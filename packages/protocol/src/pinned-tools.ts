// Scope: the tools a repository pins in a mise configuration file (`mise.toml`
// or `.mise.toml`) and the matching installations the host already has under
// mise. Only the `[tools]` table is read: no setting, environment, hook or
// command of the file runs, and nothing is installed. A caller mounts the
// installations resolved here read-only and refuses a pinned tool the host
// does not have.
import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";

/** The files mise reads at a repository's top, highest precedence first. */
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

type Parsed<T> =
  | { readonly ok: true; readonly tools: T }
  | { readonly ok: false; readonly reason: string };

export type ParsedPinnedTools = Parsed<readonly PinnedTool[]>;
export type ReadPinnedTools = ParsedPinnedTools;

/** The largest mise file read. */
export const MAX_MISE_BYTES = 1 << 20;

const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Mise's words for "not one pinned version". */
const isFloating = (version: string): boolean =>
  /^(?:latest|system)$/i.test(version);

/** An individual pin is a string or a table with a version. */
function versionOf(spec: unknown): string | null {
  if (typeof spec === "string") return spec.trim();
  if (isTable(spec) && typeof spec.version === "string")
    return spec.version.trim();
  return null;
}

/** All pinned versions of a tool, in the order mise puts them on PATH. */
function versionsOf(spec: unknown): string[] | null {
  if (spec === false) return [];
  const specs = Array.isArray(spec) ? spec : [spec];
  if (specs.length === 0) return null;
  const versions: string[] = [];
  for (const entry of specs) {
    const version = versionOf(entry);
    if (version === null) return null;
    if (version !== "" && !isFloating(version)) versions.push(version);
  }
  return versions;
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

/** Keep every version of a tool together when merging configuration files. */
function parseToolEntries(
  text: string,
  source?: string,
): Parsed<Map<string, PinnedTool[]>> {
  const read = toolsTable(text);
  if ("reason" in read) return { ok: false, reason: read.reason };
  const tools = new Map<string, PinnedTool[]>();
  for (const [key, spec] of Object.entries(read.table)) {
    const name = key.trim();
    if (name === "") continue;
    const versions = versionsOf(spec);
    if (versions === null)
      return {
        ok: false,
        reason: `the version of "${name}" in "tools" is in a form that cannot be read`,
      };
    tools.set(
      name,
      versions.map((version) => ({
        name,
        version,
        ...(source === undefined ? {} : { source }),
      })),
    );
  }
  return { ok: true, tools };
}

/** The pinned tools named by a mise TOML file's text, or why it cannot be read. */
export function parsePinnedTools(
  text: string,
  source?: string,
): ParsedPinnedTools {
  const parsed = parseToolEntries(text, source);
  return parsed.ok
    ? { ok: true, tools: [...parsed.tools.values()].flat() }
    : parsed;
}

const saidOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A mise file's text, `undefined` when absent, or why it cannot be read. */
export type MiseFileRead =
  { readonly text?: string } | { readonly reason: string };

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

/** The pinned tools of the mise files that `read` returns; the first file naming a tool wins. */
export function readPinnedToolsWith(
  read: (name: (typeof MISE_FILES)[number]) => MiseFileRead,
): ReadPinnedTools {
  const merged = new Map<string, PinnedTool[]>();
  for (const name of MISE_FILES) {
    const file = read(name);
    if ("reason" in file) return { ok: false, reason: file.reason };
    if (file.text === undefined) continue;
    const parsed = parseToolEntries(file.text, name);
    if (!parsed.ok) return { ok: false, reason: `${name}: ${parsed.reason}` };
    for (const [tool, pins] of parsed.tools) {
      if (!merged.has(tool)) merged.set(tool, pins);
    }
  }
  return { ok: true, tools: [...merged.values()].flat() };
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

function isDirectory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch (error) {
    void error;
    return false;
  }
}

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

/** Mise uses the full backend identity, such as github-owner-repo. */
function toolDirName(installsRoot: string, name: string): string | undefined {
  if (!isSafeName(name)) return undefined;
  const canonical = name.replaceAll(":", "-").replaceAll("/", "-");
  if (isDirectory(join(installsRoot, canonical))) return canonical;
  if (canonical !== name && isDirectory(join(installsRoot, name))) return name;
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

/**
 * The installation behind a version link of mise's identity layout: a hashed
 * directory beside the tool's own, such as `biome-bfzw53pd`. Its receipt must
 * name it, and the tool's own link for the receipt's version must lead to it,
 * so a link to another tool's directory or out of the installations is refused.
 */
function identityInstall(
  root: string,
  toolReal: string,
  entry: string,
): string | undefined {
  const real = realpathOf(entry);
  if (real === undefined || dirname(real) !== root) return undefined;
  try {
    const receipt: unknown = Bun.TOML.parse(
      readFileSync(join(real, ".mise-install.toml"), "utf8"),
    );
    if (!isTable(receipt) || !isTable(receipt.identity)) return undefined;
    const { version } = receipt.identity;
    return typeof version === "string" &&
      isSafeName(version) &&
      join(root, String(receipt.dir)) === real &&
      realpathOf(join(toolReal, version)) === real
      ? real
      : undefined;
  } catch (error) {
    void error;
    return undefined;
  }
}

/** The host installation of `tool` below `installsRoot`, when one matches. */
function findInstall(
  installsRoot: string,
  tool: PinnedTool,
): string | undefined {
  const dirName = toolDirName(installsRoot, tool.name);
  if (dirName === undefined) return undefined;
  const root = realpathOf(installsRoot);
  if (root === undefined) return undefined;
  const toolReal = realWithin(root, join(installsRoot, dirName));
  if (toolReal === undefined) return undefined;
  const version = matchVersion(directoriesIn(toolReal), tool.version);
  if (version === undefined) return undefined;
  const entry = join(toolReal, version);
  return realWithin(toolReal, entry) ?? identityInstall(root, toolReal, entry);
}

/** A program must be executable and travel with the read-only installation. */
function hasProgram(installDir: string, dir: string): boolean {
  try {
    return readdirSync(dir).some((name) => {
      const program = realWithin(installDir, join(dir, name));
      if (program === undefined) return false;
      try {
        if (!statSync(program).isFile()) return false;
        accessSync(program, constants.X_OK);
        return true;
      } catch (error) {
        void error;
        return false;
      }
    });
  } catch (error) {
    void error;
    return false;
  }
}

/**
 * The PATH directories of an installation that actually provides a program:
 * mise's own selection and the usual places, or else the directories that a
 * release archive unpacked to, such as `shellcheck-v0.12.0` or `gh_2.1.0/bin`.
 */
function programDirs(installDir: string): string[] | undefined {
  const within = (dir: string): boolean =>
    realWithin(installDir, dir) !== undefined && isDirectory(dir);
  const provides = (dir: string): boolean => hasProgram(installDir, dir);
  const usual = [".mise-bins", "bin", "sbin"]
    .map((name) => join(installDir, name))
    .filter(within);
  usual.push(installDir);
  if (usual.some(provides)) return usual;
  const unpacked = directoriesIn(installDir)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap((name) => [join(installDir, name, "bin"), join(installDir, name)])
    .filter((dir) => within(dir) && provides(dir));
  return unpacked.length === 0 ? undefined : unpacked;
}

/** The pinned tools the host has installed under mise, and those it lacks. */
export function resolvePinnedTools(
  tools: readonly PinnedTool[],
  env: HostEnvironment,
): PinnedToolsResolution {
  const installsRoot = miseInstallsDir(env);
  const provided: PinnedToolInstall[] = [];
  const missing: PinnedTool[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    const installDir = findInstall(installsRoot, tool);
    const pathDirs =
      installDir === undefined ? undefined : programDirs(installDir);
    if (installDir === undefined || pathDirs === undefined) {
      missing.push(tool);
      continue;
    }
    if (seen.has(installDir)) continue;
    seen.add(installDir);
    provided.push({
      tool,
      installDir,
      at: installDir,
      pathDirs,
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
