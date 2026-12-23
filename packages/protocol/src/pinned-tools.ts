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

const MAX_MISE_BYTES = 1 << 20;

const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Mise's words for "not one pinned version". */
const isFloating = (version: string): boolean =>
  /^(?:latest|system)$/i.test(version);

const versionOf = (spec: unknown): string | undefined => {
  if (typeof spec === "string") return spec.trim();
  if (isTable(spec) && typeof spec.version === "string")
    return spec.version.trim();
  return undefined;
};

/** The pinned tools named by a mise TOML file's text, or why it cannot be read. */
export function parsePinnedTools(
  text: string,
  source?: string,
): ParsedPinnedTools {
  let document: unknown;
  try {
    document = Bun.TOML.parse(text);
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `it is not TOML (${said.slice(0, 200)})` };
  }
  if (document === undefined || document === null)
    return { ok: true, tools: [] };
  if (!isTable(document)) return { ok: false, reason: "it is not a table" };
  const table = document.tools;
  if (table === undefined || table === null) return { ok: true, tools: [] };
  if (!isTable(table)) return { ok: false, reason: '"tools" is not a table' };
  const tools: PinnedTool[] = [];
  for (const [key, spec] of Object.entries(table)) {
    const name = key.trim();
    if (name === "" || spec === false) continue;
    const version = versionOf(spec);
    if (version === undefined || version === "" || isFloating(version))
      continue;
    tools.push({
      name,
      version,
      ...(source === undefined ? {} : { source }),
    });
  }
  return { ok: true, tools };
}

/** The pinned tools of the mise files at `dir`'s top; a later file overrides an earlier one's tool. */
export function readPinnedTools(dir: string): ReadPinnedTools {
  const merged = new Map<string, PinnedTool>();
  for (const name of MISE_FILES) {
    const path = join(dir, name);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(path, { throwIfNoEntry: false });
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `${name} cannot be read (${said})` };
    }
    if (stat === undefined) continue;
    if (!stat.isFile())
      return { ok: false, reason: `${name} is not a regular file` };
    if (stat.size > MAX_MISE_BYTES)
      return {
        ok: false,
        reason: `${name} is larger than ${MAX_MISE_BYTES} bytes`,
      };
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `${name} cannot be read (${said})` };
    }
    const parsed = parsePinnedTools(text, name);
    if (!parsed.ok) return { ok: false, reason: `${name}: ${parsed.reason}` };
    for (const tool of parsed.tools) merged.set(tool.name, tool);
  }
  return { ok: true, tools: [...merged.values()] };
}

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

/** Names an install directory may have for a tool spelled `name` in mise's configuration. */
function candidateNames(name: string): string[] {
  const afterBackend = name.includes(":")
    ? name.slice(name.indexOf(":") + 1)
    : name;
  const leaf = (value: string): string =>
    value.slice(value.lastIndexOf("/") + 1);
  const slashDash = (value: string): string => value.replaceAll("/", "-");
  const normalize = (value: string): string =>
    value.replace(/[^A-Za-z0-9._:@+-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  const safe = (value: string): boolean => {
    if (
      value === "" ||
      value.length > 200 ||
      value.includes("\0") ||
      value.startsWith("/") ||
      value.endsWith("/")
    )
      return false;
    const parts = value.split("/");
    return (
      parts.length <= 4 &&
      parts.every(
        (part) =>
          part !== "" &&
          part !== "." &&
          part !== ".." &&
          /^[A-Za-z0-9._:@+-]+$/.test(part),
      )
    );
  };
  return [
    ...new Set([
      name,
      afterBackend,
      leaf(name),
      leaf(afterBackend),
      slashDash(name),
      slashDash(afterBackend),
      normalize(name),
      normalize(afterBackend),
      normalize(leaf(name)),
    ]),
  ].filter(safe);
}

const isDirectory = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** Mise may keep a leading `v`, or name a patch release when the pin is partial. */
function matchVersion(
  installed: readonly string[],
  pinned: string,
): string | undefined {
  const normalize = (version: string): string =>
    version.trim().replace(/^v(?=\d)/i, "");
  const want = normalize(pinned);
  const exact = installed.find((version) => normalize(version) === want);
  if (exact !== undefined) return exact;
  if (!/^\d+(?:\.\d+)?$/.test(want)) return undefined;
  const partial = installed.filter((version) =>
    normalize(version).startsWith(`${want}.`),
  );
  return partial.length === 1 ? partial[0] : undefined;
}

/** The host installation of `tool` below `installsRoot`, when one matches. */
function findInstall(
  installsRoot: string,
  entries: readonly string[],
  tool: PinnedTool,
): string | undefined {
  const lower = new Map(entries.map((entry) => [entry.toLowerCase(), entry]));
  const candidates = candidateNames(tool.name);
  let dirName: string | undefined;
  for (const candidate of candidates) {
    dirName = entries.includes(candidate)
      ? candidate
      : lower.get(candidate.toLowerCase());
    if (dirName !== undefined) break;
    if (candidate.includes("/") && isDirectory(join(installsRoot, candidate))) {
      dirName = candidate;
      break;
    }
  }
  if (dirName === undefined) return undefined;
  const toolDir = join(installsRoot, dirName);
  let root: string;
  let toolReal: string;
  try {
    root = realpathSync(installsRoot);
    toolReal = realpathSync(toolDir);
  } catch (error) {
    void error;
    return undefined;
  }
  if (toolReal !== root && !toolReal.startsWith(`${root}${sep}`))
    return undefined;
  let versions: string[];
  try {
    versions = readdirSync(toolReal);
  } catch (error) {
    void error;
    return undefined;
  }
  const version = matchVersion(
    versions.filter((entry) => isDirectory(join(toolReal, entry))),
    tool.version,
  );
  if (version === undefined) return undefined;
  try {
    const install = realpathSync(join(toolReal, version));
    if (install !== root && !install.startsWith(`${root}${sep}`))
      return undefined;
    return install;
  } catch (error) {
    void error;
    return undefined;
  }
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
