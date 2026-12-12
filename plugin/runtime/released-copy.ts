/**
 * Whether the plugin copy a scheduled job would run is a released one.
 *
 * A job runs code from the installed plugin copy, so before it does, the
 * launcher (`launcher.ts`) computes the copy's git tree id, the hash git gives
 * a folder's exact contents, and compares it with what the `jig` marketplace
 * clone the agent tool keeps holds: the `plugin` tree of the clone's current
 * commit (what the tool installs from: a release channel commit, the tag a
 * pin names, or `main` for a machine that follows development), or the
 * `plugin` tree of a commit that records the copy's version in its
 * `Jig-Version` trailer (a full clone whose channel has moved past the
 * installed version, and no rollback has withdrawn it). A copy that is neither
 * is refused with a stable code.
 *
 * It is copied beside the launcher and runs there alone: `node:` modules
 * only, no relative import. The launcher passes in the one thing it needs
 * from the process supervisor, a bounded way to run a command.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";

/** A step of the check that could not be done; it ends as the refusal `unverifiable`. */
class ReleaseCheckError extends Error {
  override name = "ReleaseCheckError";
}

/** Why a copy does not run; the codes are stable. */
export type RefusalCode =
  | "modified-copy"
  | "no-release-record"
  | "loaded-in-place"
  | "unverifiable";

/** A refusal: the code, and a reason for a person. */
export type Refusal = { code: RefusalCode; reason: string };
const refuse = (code: RefusalCode, reason: string): Refusal => ({
  code,
  reason,
});

/** The installed copy as the launcher found it, in the fields the check reads. */
export interface CopyToCheck {
  /** The copy's `jig.ts`, links resolved. */
  entry: string;
  /** The agent tool that named it. */
  tool: string;
  /** The program of that tool. */
  program: string;
  /** The version the tool reports installed, when it names one. */
  version?: string;
  /** The tool loads the plugin from a local folder, not from a release. */
  inPlace: boolean;
  /** Optional local marketplace reader supplied by the launcher to avoid a tool-CLI spawn. */
  localMarketplace?: () => { root: string; git: boolean } | null;
}

/** What a finished command printed. */
export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs one command with its output captured: a call past `timeoutMs` or
 * `maxBytes` is killed and throws. The launcher's own supervised runner.
 */
export type Run = (
  command: string[],
  timeoutMs: number,
  maxBytes: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) => Promise<Ran>;

/** The names Claude Code keeps at the top of a copy, which no release holds. */
const BOOKKEEPING = [".in_use", ".orphaned_at"].map((name) =>
  Buffer.from(name),
);

/** Git's id of an object: the hash of its kind, length and bytes. */
const gitObjectId = (kind: "blob" | "tree", body: Buffer): Buffer =>
  createHash("sha1").update(`${kind} ${body.length}\0`).update(body).digest();

/** The path of `name` in `directory`, as bytes: a name need not be text. */
const below = (directory: Buffer, name: Buffer): Buffer =>
  Buffer.concat([directory, Buffer.from(sep), name]);

/** The most one check reads, far past what a release holds: a copy that is larger is refused. */
const MAX_ENTRIES = 20_000;
const MAX_BYTES = 256 * 1024 * 1024;

/** What is left of the entries and file bytes one check may read. */
interface Budget {
  entries: number;
  bytes: number;
}

/** Takes one entry of `bytes` from the budget, before anything of it is read. */
function spend(budget: Budget, bytes: number): void {
  budget.entries -= 1;
  budget.bytes -= bytes;
  if (budget.entries < 0 || budget.bytes < 0)
    throw new ReleaseCheckError(
      `the copy holds more than ${MAX_ENTRIES} entries or ${MAX_BYTES} bytes, more than a release`,
    );
}

/** An entry's mode and object id as git records it (the owner's execute bit only); a kind git cannot record gets one no release holds. */
function entryOf(
  path: Buffer,
  budget: Budget,
): { mode: string; id: Buffer | null } {
  const info = lstatSync(path);
  spend(budget, info.isFile() ? info.size : 0);
  const blob = (bytes: Buffer) => gitObjectId("blob", bytes);
  if (info.isDirectory()) return { mode: "40000", id: treeId(path, budget) };
  if (info.isSymbolicLink())
    return {
      mode: "120000",
      id: blob(readlinkSync(path, { encoding: "buffer" })),
    };
  if (info.isFile())
    return {
      mode: info.mode & 0o100 ? "100755" : "100644",
      id: blob(readFileSync(path)),
    };
  return { mode: "0", id: blob(path) };
}

/** The id of `directory`'s tree as git writes it; null for one with no entry, which git cannot record. */
function treeId(
  directory: Buffer,
  budget: Budget,
  skip: readonly Buffer[] = [],
): Buffer | null {
  const lines: { key: Buffer; line: Buffer }[] = [];
  for (const name of readdirSync(directory, { encoding: "buffer" })) {
    if (skip.some((skipped) => skipped.equals(name))) continue;
    const { mode, id } = entryOf(below(directory, name), budget);
    if (id === null) continue;
    // Git sorts a directory as if its name ended in a slash.
    lines.push({
      key: mode === "40000" ? Buffer.concat([name, Buffer.from("/")]) : name,
      line: Buffer.concat([
        Buffer.from(`${mode} `),
        name,
        Buffer.from("\0"),
        id,
      ]),
    });
  }
  if (lines.length === 0) return null;
  lines.sort((a, b) => Buffer.compare(a.key, b.key));
  return gitObjectId("tree", Buffer.concat(lines.map((entry) => entry.line)));
}

/**
 * The git tree id of a plugin copy, as `git write-tree` gives the same files,
 * without the names Claude Code keeps at the top of a copy, which no release holds.
 */
export function copyTreeId(directory: string): string {
  return (
    treeId(
      Buffer.from(directory),
      { entries: MAX_ENTRIES, bytes: MAX_BYTES },
      BOOKKEEPING,
    ) ?? gitObjectId("tree", Buffer.alloc(0))
  ).toString("hex");
}

/** The `jig` marketplace in an agent tool's own list (Claude Code's array, Codex's `marketplaces`): its folder and whether it comes from a Git source; null when it has none. */
function jigMarketplace(list: unknown): { root: string; git: boolean } | null {
  const entries = Array.isArray(list)
    ? list
    : (list as { marketplaces?: unknown })?.marketplaces;
  const entry = Array.isArray(entries)
    ? entries.find((marketplace) => marketplace?.name === "jig")
    : null;
  const root = entry?.installLocation ?? entry?.root;
  if (typeof root !== "string" || !root) return null;
  const git =
    entry.source === "git" ||
    entry.source === "github" ||
    entry.marketplaceSource?.sourceType === "git";
  return { root, git };
}

/** Where an install's plugin lives; in place when Claude Code loads it from a local folder. */
export type LocalInstall = {
  directory: string;
  inPlace: boolean;
  version?: string;
};

const LOCAL_PLUGIN_ID = "jig@jig";
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

/** Standalone plain-object check: `released-copy.ts` is copied beside `launcher.ts` with `node:` imports only. */
function mappingOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Records why a local manifest read fell back to the agent CLI when `JIG_DEBUG` is set. */
function debugFallback(error: unknown, why: string): null {
  if (process.env.JIG_DEBUG) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`jig launcher: ${why} (${detail}); falling back to CLI`);
  }
  return null;
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return (
    (process.platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) ||
    homedir()
  );
}

function claudePluginsDir(env: NodeJS.ProcessEnv): string {
  return (
    env.CLAUDE_CODE_PLUGIN_CACHE_DIR ||
    join(env.CLAUDE_CONFIG_DIR || join(homeOf(env), ".claude"), "plugins")
  );
}

function codexHomeOf(
  codexHome: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  return codexHome || env.CODEX_HOME || join(homeOf(env), ".codex");
}

/** Reads a regular file up to `MAX_MANIFEST_BYTES`; non-regular files (e.g. FIFOs) return null instead of blocking. */
function readBoundedFile(path: string): string | null {
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return debugFallback(error, `cannot read ${path}`);
  }
}

function readBoundedJson(path: string): Record<string, unknown> | null {
  const text = readBoundedFile(path);
  if (text === null) return null;
  try {
    return mappingOf(JSON.parse(text));
  } catch (error) {
    return debugFallback(error, `${path} is not valid JSON`);
  }
}

function readCodexToml(home: string): Record<string, unknown> | null {
  const path = join(home, "config.toml");
  const text = readBoundedFile(path);
  if (text === null || typeof Bun === "undefined") return null;
  try {
    return mappingOf(Bun.TOML.parse(text));
  } catch (error) {
    return debugFallback(error, `${path} is not valid TOML`);
  }
}

/** Reads Claude Code's `known_marketplaces.json` directly; null when absent, malformed or missing `jig`. */
export function readClaudeLocalMarketplace(
  env: NodeJS.ProcessEnv = process.env,
): { root: string; git: boolean } | null {
  const data = readBoundedJson(
    join(claudePluginsDir(env), "known_marketplaces.json"),
  );
  const entry = mappingOf(data?.jig);
  if (entry === null) return null;
  const root = entry.installLocation;
  const source = mappingOf(entry.source)?.source;
  if (typeof root !== "string" || !root || typeof source !== "string")
    return null;
  return { root, git: source === "git" || source === "github" };
}

/**
 * Reads Claude Code's user-scope `jig@jig` install directly from
 * `installed_plugins.json` (version 2). Requires `known_marketplaces.json` to
 * confirm a Git marketplace unless `readFromFolder` is recorded directly, so
 * a local-folder marketplace falls back to `claude plugin list --json`.
 */
export function readClaudeLocalInstall(
  env: NodeJS.ProcessEnv = process.env,
): LocalInstall | null {
  const data = readBoundedJson(
    join(claudePluginsDir(env), "installed_plugins.json"),
  );
  const plugins = data?.version === 2 ? mappingOf(data.plugins) : null;
  if (plugins === null) return null;
  const entries = plugins[LOCAL_PLUGIN_ID];
  if (!Array.isArray(entries)) return null;
  const entry = mappingOf(
    entries.find((item) => mappingOf(item)?.scope === "user"),
  );
  if (entry === null) return null;
  const version =
    typeof entry.version === "string" && entry.version
      ? { version: entry.version }
      : {};
  if (typeof entry.readFromFolder === "string" && entry.readFromFolder !== "")
    return { directory: entry.readFromFolder, inPlace: true, ...version };
  if (typeof entry.installPath !== "string" || entry.installPath === "")
    return null;
  const marketplace = readClaudeLocalMarketplace(env);
  if (marketplace === null || !marketplace.git) return null;
  return { directory: entry.installPath, inPlace: false, ...version };
}

/** Reads Codex's `jig` marketplace from `config.toml` and its cached clone; null falls back to the Codex CLI. */
export function readCodexLocalMarketplace(
  codexHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): { root: string; git: boolean } | null {
  const home = codexHomeOf(codexHome, env);
  const config = readCodexToml(home);
  const entry = mappingOf(mappingOf(config?.marketplaces)?.jig);
  if (entry === null || typeof entry.source_type !== "string") return null;
  if (entry.source_type === "git") {
    const candidate = join(home, ".tmp", "marketplaces", "jig");
    try {
      return isClone(candidate) ? { root: candidate, git: true } : null;
    } catch (error) {
      return debugFallback(error, `cannot inspect ${candidate}`);
    }
  }
  return typeof entry.source === "string" && entry.source !== ""
    ? { root: entry.source, git: false }
    : null;
}

/**
 * Reads Codex's `jig@jig` cache directory directly when `config.toml`
 * registers both the plugin and a Git `jig` marketplace and the cache holds
 * exactly one version folder; multiple or missing versions return null so
 * callers ask `codex plugin list --json`.
 */
export function readCodexLocalInstall(
  codexHome?: string,
  env: NodeJS.ProcessEnv = process.env,
): LocalInstall | null {
  const home = codexHomeOf(codexHome, env);
  const config = readCodexToml(home);
  const plugins = mappingOf(config?.plugins);
  const plugin = plugins === null ? null : mappingOf(plugins[LOCAL_PLUGIN_ID]);
  if (plugin === null || plugin.enabled !== true) return null;
  const jigMarket = mappingOf(mappingOf(config?.marketplaces)?.jig);
  if (jigMarket === null || jigMarket.source_type !== "git") return null;
  const cacheDir = join(home, "plugins", "cache", "jig", "jig");
  let versions: string[];
  try {
    versions = readdirSync(cacheDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
  } catch (error) {
    return debugFallback(error, `cannot list ${cacheDir}`);
  }
  if (versions.length !== 1) return null;
  const version = versions[0] as string;
  const directory = join(cacheDir, version);
  if (!existsSync(join(directory, "jig.ts"))) return null;
  return { directory, inPlace: false, version };
}

/** The newest commits whose trailers are read for a recorded version. */
const LOG_LIMIT = 5000;
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/**
 * The environment git runs in: the caller's own with every `GIT_*` variable
 * dropped (a repository, an index, a configuration, a hook of the caller's
 * must not steer the read), no system or user configuration, no replacement
 * objects and no prompt.
 */
function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!name.toUpperCase().startsWith("GIT_")) env[name] = value;
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_NO_REPLACE_OBJECTS: "1",
    // A partial clone must not fetch a missing object: the read stays local.
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** Runs git on the clone's own object store only: its `.git` is named, so no repository around it is found. */
type Git = (...args: string[]) => Promise<Ran>;

function gitOn(root: string, run: Run, signal?: AbortSignal): Git {
  const env = gitEnvironment();
  return (...args) =>
    run(
      [
        "git",
        "-c",
        "log.showSignature=false",
        "--no-optional-locks",
        "--no-replace-objects",
        `--git-dir=${join(root, ".git")}`,
        ...args,
      ],
      30_000,
      4 * 1024 * 1024,
      env,
      signal,
    );
}

/**
 * The `plugin` tree id of `revision`; null when it has no `plugin` folder.
 * `git ls-tree` prints nothing for a missing path and fails for anything it
 * cannot read, so a clone git cannot read is never taken for one with no
 * record.
 */
async function pluginTree(git: Git, revision: string): Promise<string | null> {
  const out = await git("ls-tree", revision, "--", "plugin");
  if (out.code !== 0)
    throw new ReleaseCheckError(
      `git ls-tree ${revision} plugin exited ${out.code}: ${out.stderr.trim()}`,
    );
  return /^040000 tree ([0-9a-f]+)\tplugin$/m.exec(out.stdout)?.[1] ?? null;
}

/** The commit the clone is at, resolved once so every read is of the same one. */
async function headCommit(git: Git): Promise<string> {
  const out = await git("rev-parse", "--verify", "HEAD^{commit}");
  if (out.code !== 0)
    throw new ReleaseCheckError(
      `git rev-parse HEAD exited ${out.code}: ${out.stderr.trim()}`,
    );
  return out.stdout.trim();
}

/**
 * The commits among the newest of `head`'s history whose `Jig-Version` trailer
 * names `version`, and whether a rollback's `Jig-Withdrawn` trailer took that
 * version off the channel.
 */
async function releaseRecord(
  git: Git,
  head: string,
  version: string,
): Promise<{ commits: string[]; withdrawn: boolean }> {
  const trailer = (key: string) =>
    `%(trailers:key=${key},valueonly,separator=%x2C)`;
  const log = await git(
    "log",
    `--max-count=${LOG_LIMIT}`,
    `--format=%H%x09${trailer("Jig-Version")}%x09${trailer("Jig-Withdrawn")}`,
    head,
  );
  if (log.code !== 0)
    throw new ReleaseCheckError(
      `git log exited ${log.code}: ${log.stderr.trim()}`,
    );
  const names = (values = "") =>
    values.split(",").some((value) => value.trim() === version);
  const lines = log.stdout.split("\n").map((line) => line.split("\t"));
  return {
    commits: lines
      .filter(([, versions]) => names(versions))
      .map(([commit]) => commit as string),
    withdrawn: lines.some(([, , withdrawn]) => names(withdrawn)),
  };
}

/** The version `head` holds in its plugin manifest; null when it has no manifest. */
async function currentVersion(git: Git, head: string): Promise<string | null> {
  const blob = `${head}:plugin/.claude-plugin/plugin.json`;
  const out = await git("cat-file", "blob", blob);
  if (out.code !== 0) {
    // Only a manifest the commit does not hold is an answer; any other failure is git's.
    if (/does not exist in/.test(out.stderr)) return null;
    throw new ReleaseCheckError(
      `git cat-file ${blob} exited ${out.code}: ${out.stderr.trim()}`,
    );
  }
  const version = JSON.parse(out.stdout)?.version;
  return typeof version === "string" ? version : null;
}

const FIX =
  "run jig upgrade, which updates the marketplace and the plugin together";

/** What fixes a copy whose files differ: an update keeps a copy of the same version. */
const reinstall = (directory: string, tool: string): string =>
  `delete ${directory} and reinstall the plugin through ${tool} (uninstall, then install)`;

/** Whether `root` is a git clone; a `.git` that cannot be read is an error, not an absence. */
function isClone(root: string): boolean {
  try {
    lstatSync(join(root, ".git", "HEAD"));
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** The folder of the `jig` marketplace clone the tool that named the copy keeps, or why it has none. */
async function marketplaceClone(
  copy: CopyToCheck,
  version: string,
  run: Run,
  signal?: AbortSignal,
): Promise<string | Refusal> {
  let marketplace = copy.localMarketplace?.() ?? null;
  if (marketplace === null) {
    const { code, stdout, stderr } = await run(
      [copy.program, "plugin", "marketplace", "list", "--json"],
      30_000,
      4 * 1024 * 1024,
      undefined,
      signal,
    );
    if (code !== 0)
      throw new ReleaseCheckError(
        `${copy.program} plugin marketplace list exited ${code}: ${stderr.trim()}`,
      );
    marketplace = jigMarketplace(JSON.parse(stdout));
  }
  const missing = (why: string) =>
    refuse("no-release-record", `${why} for version ${version}; ${FIX}`);
  if (marketplace === null)
    return missing(`${copy.tool} has no jig marketplace to record a release`);
  const { root } = marketplace;
  if (!marketplace.git)
    return refuse(
      "no-release-record",
      `the jig marketplace ${root} is a local folder, not a Git source, so it records no release for version ${version}; register the marketplace from its Git address (plugin/README.md, Release channels)`,
    );
  if (!isClone(root))
    return missing(
      `the jig marketplace ${root} is not a git clone, so it has no release record`,
    );
  return root;
}

/** The refusal for a copy whose tree no commit of the clone at `root` holds. */
async function mismatch(
  git: Git,
  root: string,
  facts: { directory: string; version: string; id: string },
  held: { commit: string; head: string | null; recorded: string[] },
  copy: CopyToCheck,
): Promise<Refusal> {
  const { directory, version, id } = facts;
  const { commit, head, recorded } = held;
  if (head === null && recorded.length === 0)
    return refuse(
      "no-release-record",
      `the jig marketplace ${root} has no plugin folder in its current commit and none of its newest ${LOG_LIMIT} commits record version ${version}; ${FIX}`,
    );
  const now =
    recorded.length === 0 ? await currentVersion(git, commit) : version;
  if (now !== version)
    return refuse(
      "no-release-record",
      `the jig marketplace ${root} holds version ${now ?? "unknown"} now, and none of its newest ${LOG_LIMIT} commits record version ${version}; ${FIX}`,
    );
  const compared = [
    ...(head === null ? [] : [`${head} (its current commit)`]),
    ...recorded.map((tree) => `${tree} (a commit recording ${version})`),
  ];
  return refuse(
    "modified-copy",
    `${directory} is not the release ${version}: its tree is ${id}, and the marketplace holds ${compared.join(", ")}; ${reinstall(directory, copy.tool)}`,
  );
}

/** The `version` in the copy's manifest, read only from a regular file: a pipe in its place would never answer. */
function manifestVersion(directory: string): string {
  const manifest = join(directory, ".claude-plugin", "plugin.json");
  const info = lstatSync(manifest);
  if (!info.isFile() || info.size > 1024 * 1024)
    throw new ReleaseCheckError(`${manifest} is not a regular manifest file`);
  const version = JSON.parse(readFileSync(manifest, "utf8"))?.version;
  if (typeof version !== "string" || !version)
    throw new ReleaseCheckError(`${manifest} names no version`);
  return version;
}

async function checkRelease(
  copy: CopyToCheck,
  directory: string,
  run: Run,
  signal?: AbortSignal,
): Promise<Refusal | null> {
  const version = manifestVersion(directory);
  if (copy.version !== undefined && copy.version !== version)
    return refuse(
      "modified-copy",
      `${directory} names version ${version}, and ${copy.tool} reports ${copy.version} installed; ${reinstall(directory, copy.tool)}`,
    );
  const root = await marketplaceClone(copy, version, run, signal);
  if (typeof root !== "string") return root;
  const git = gitOn(root, run, signal);
  const commit = await headCommit(git);
  const head = await pluginTree(git, commit);
  // Hashed after the slower reads, so as little time as possible passes between this and the run.
  const id = copyTreeId(directory);
  if (head === id) return null;
  const { commits, withdrawn } = await releaseRecord(git, commit, version);
  if (withdrawn)
    return refuse(
      "no-release-record",
      `a rollback withdrew version ${version} from the jig marketplace ${root}; ${FIX}`,
    );
  const recorded: string[] = [];
  for (const recording of commits) {
    const tree = await pluginTree(git, recording);
    if (tree === id) return null;
    if (tree !== null && !recorded.includes(tree)) recorded.push(tree);
  }
  return mismatch(
    git,
    root,
    { directory, version, id },
    { commit, head, recorded },
    copy,
  );
}

/**
 * Why the installed copy is not a release, or null when it is: its tree id is
 * the `plugin` tree of the marketplace clone's current commit, or of a commit
 * of the clone that records the copy's version, in the `jig` marketplace the
 * tool that named the copy keeps. A failure to find that out is its own
 * reason, never a pass; only a stop signal (the aborted `signal`) is thrown.
 */
export async function verifyReleased(
  copy: CopyToCheck,
  run: Run,
  signal?: AbortSignal,
): Promise<Refusal | null> {
  const directory = dirname(copy.entry);
  if (copy.inPlace)
    return refuse(
      "loaded-in-place",
      `${copy.tool} loads the plugin in place from ${directory}, not from a release; install it from the jig marketplace channel`,
    );
  try {
    return await checkRelease(copy, directory, run, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    return refuse(
      "unverifiable",
      `cannot check ${directory} against a release: ${(error as Error).message}`,
    );
  }
}
