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
 * installed version). A copy that is neither is refused with a stable code.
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
} from "node:fs";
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
  /** The tool loads the plugin from a local folder, not from a release. */
  inPlace: boolean;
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

/** An entry's mode and object id as git records it (the owner's execute bit only); a kind git cannot record gets one no release holds. */
function entryOf(path: Buffer): { mode: string; id: Buffer | null } {
  const info = lstatSync(path);
  const blob = (bytes: Buffer) => gitObjectId("blob", bytes);
  if (info.isDirectory()) return { mode: "40000", id: treeId(path) };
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
  skip: readonly Buffer[] = [],
): Buffer | null {
  const lines: { key: Buffer; line: Buffer }[] = [];
  for (const name of readdirSync(directory, { encoding: "buffer" })) {
    if (skip.some((skipped) => skipped.equals(name))) continue;
    const { mode, id } = entryOf(below(directory, name));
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
    treeId(Buffer.from(directory), BOOKKEEPING) ??
    gitObjectId("tree", Buffer.alloc(0))
  ).toString("hex");
}

/** The folder of the `jig` marketplace in an agent tool's own list (Claude Code's array, Codex's `marketplaces`); null when it has none. */
function marketplaceRoot(list: unknown): string | null {
  const entries = Array.isArray(list)
    ? list
    : (list as { marketplaces?: unknown })?.marketplaces;
  const entry = Array.isArray(entries)
    ? entries.find((marketplace) => marketplace?.name === "jig")
    : null;
  const root = entry?.installLocation ?? entry?.root;
  return typeof root === "string" && root ? root : null;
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

/** The commits among the newest of the clone's current history whose `Jig-Version` trailer names `version`. */
async function recordingCommits(git: Git, version: string): Promise<string[]> {
  const log = await git(
    "log",
    `--max-count=${LOG_LIMIT}`,
    "--format=%H%x09%(trailers:key=Jig-Version,valueonly,separator=%x2C)",
    "HEAD",
  );
  if (log.code !== 0)
    throw new ReleaseCheckError(
      `git log exited ${log.code}: ${log.stderr.trim()}`,
    );
  return log.stdout
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([, versions = ""]) =>
      versions.split(",").some((value) => value.trim() === version),
    )
    .map(([commit]) => commit as string);
}

/** The `plugin` trees of the commits that record `version`. */
async function recordedTrees(git: Git, version: string): Promise<string[]> {
  const commits = await recordingCommits(git, version);
  const trees = await Promise.all(
    commits.map((commit) => pluginTree(git, commit)),
  );
  return [...new Set(trees.filter((tree) => tree !== null))];
}

/** The version the clone's current commit holds in its plugin manifest; null when it has no manifest. */
async function currentVersion(git: Git): Promise<string | null> {
  const out = await git(
    "cat-file",
    "blob",
    "HEAD:plugin/.claude-plugin/plugin.json",
  );
  if (out.code !== 0) {
    // Only a manifest the commit does not hold is an answer; any other failure is git's.
    if (/does not exist in/.test(out.stderr)) return null;
    throw new ReleaseCheckError(
      `git cat-file HEAD:plugin/.claude-plugin/plugin.json exited ${out.code}: ${out.stderr.trim()}`,
    );
  }
  const version = JSON.parse(out.stdout)?.version;
  return typeof version === "string" ? version : null;
}

const FIX =
  "run jig upgrade, which updates the marketplace and the plugin together";

/** The folder of the `jig` marketplace clone the tool that named the copy keeps, or why it has none. */
async function marketplaceClone(
  copy: CopyToCheck,
  version: string,
  run: Run,
  signal?: AbortSignal,
): Promise<string | Refusal> {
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
  const root = marketplaceRoot(JSON.parse(stdout));
  const missing = (why: string) =>
    refuse("no-release-record", `${why} for version ${version}; ${FIX}`);
  if (root === null)
    return missing(`${copy.tool} has no jig marketplace to record a release`);
  if (!existsSync(join(root, ".git", "HEAD")))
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
  held: { head: string | null; recorded: string[] },
  copy: CopyToCheck,
): Promise<Refusal> {
  const { directory, version, id } = facts;
  const { head, recorded } = held;
  if (head === null && recorded.length === 0)
    return refuse(
      "no-release-record",
      `the jig marketplace ${root} has no plugin folder in its current commit and none of its newest ${LOG_LIMIT} commits record version ${version}; ${FIX}`,
    );
  const now = recorded.length === 0 ? await currentVersion(git) : version;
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
    `${directory} is not the release ${version}: its tree is ${id}, and the marketplace holds ${compared.join(", ")}; reinstall the plugin through ${copy.tool}, or ${FIX}`,
  );
}

async function checkRelease(
  copy: CopyToCheck,
  directory: string,
  run: Run,
  signal?: AbortSignal,
): Promise<Refusal | null> {
  const manifest = join(directory, ".claude-plugin", "plugin.json");
  const version = JSON.parse(readFileSync(manifest, "utf8"))?.version;
  if (typeof version !== "string" || !version)
    throw new ReleaseCheckError(`${manifest} names no version`);
  const id = copyTreeId(directory);
  const root = await marketplaceClone(copy, version, run, signal);
  if (typeof root !== "string") return root;
  const git = gitOn(root, run, signal);
  const head = await pluginTree(git, "HEAD");
  if (head === id) return null;
  const recorded = await recordedTrees(git, version);
  if (recorded.includes(id)) return null;
  return mismatch(
    git,
    root,
    { directory, version, id },
    { head, recorded },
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
