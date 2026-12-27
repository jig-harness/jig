/**
 * Synchronous git calls for the conflict scripts. Every call runs against the
 * repository's top level (`git -C <root>`), so paths read from git are always
 * relative to the root, whatever directory the script was started from, and
 * under an environment that cannot re-point it at another repository or
 * substitute another commit for the one it names (`boundGitEnv`).
 */
import { spawnSync } from "node:child_process";
import { gitIdentityEnv } from "../../../../../plugin/shared/git-env.ts";
import { windowsCommand } from "../../../../../plugin/shared/windows-command.ts";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Set when the call was killed at its deadline. */
  timedOut?: boolean;
}

/** Large enough for any lockfile or generated file a stage blob can hold. */
const MAX_BUFFER = 512 * 1024 * 1024;

/**
 * Settings that make git's output machine-stable (unquoted paths, no colour)
 * and read every path argument literally, never as a glob.
 */
const STABLE = [
  "--literal-pathspecs",
  "-c",
  "core.quotePath=false",
  "-c",
  "color.ui=false",
];

/**
 * The environment a call runs under when its caller names none — every call
 * that decides what to merge, which base to merge from, or what a merge
 * left — so the answer is about the repository at `-C <root>` and the
 * commits it names:
 *
 * - git's location overrides are scrubbed (`gitIdentityEnv`). A hook that
 *   exports `GIT_DIR` and `GIT_WORK_TREE` points `-C <root>` calls at
 *   another repository, and `GIT_DIR` alone makes `rev-parse --show-toplevel`
 *   report the current directory while refs come from elsewhere — a path
 *   comparison that passes while the merge reads another repository.
 * - replacement objects are off (`GIT_NO_REPLACE_OBJECTS`, git's own
 *   `--no-replace-objects`), so a `git replace <oid> <other>` ref cannot
 *   make the commit a caller verified read as another commit's content.
 *
 * A caller that passes its own environment — the attributes scratch read,
 * which deliberately sets `GIT_DIR` at a temporary repository — keeps it
 * as it is.
 */
export function boundGitEnv(
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    ...gitIdentityEnv(process.env),
    GIT_NO_REPLACE_OBJECTS: "1",
    ...extra,
  };
}

function spawnGit(
  root: string | null,
  args: readonly string[],
  encoding: "utf8" | "buffer",
  input?: string,
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
  program?: string,
) {
  const full = [...STABLE, ...(root === null ? [] : ["-C", root]), ...args];
  const childEnv = env ?? boundGitEnv();
  const launch =
    process.platform === "win32"
      ? windowsCommand([program ?? "git", ...full], {
          cwd: process.cwd(),
          env: childEnv,
        })
      : { command: program ?? "git", args: full };
  const r = spawnSync(launch.command, launch.args, {
    encoding,
    maxBuffer: MAX_BUFFER,
    input,
    env: childEnv,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  if (
    r.error &&
    timeoutMs !== undefined &&
    "code" in r.error &&
    r.error.code === "ETIMEDOUT"
  )
    return { ...r, status: null, timedOut: true };
  if (r.error) throw new Error(`git ${args.join(" ")}: ${r.error.message}`);
  return r;
}

export function gitRaw(
  root: string | null,
  args: readonly string[],
  input?: string,
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
  program?: string,
): GitResult {
  const r = spawnGit(root, args, "utf8", input, env, timeoutMs, program);
  const timedOut = "timedOut" in r;
  return {
    code: r.status ?? -1,
    stdout: String(r.stdout ?? ""),
    stderr: timedOut
      ? `git ${args[0] ?? ""} timed out after ${Math.round((timeoutMs ?? 0) / 1000)}s`
      : String(r.stderr ?? ""),
    ...(timedOut ? { timedOut: true } : {}),
  };
}

function succeeded<T extends { code: number; stderr: string; stdout: unknown }>(
  args: readonly string[],
  r: T,
): T["stdout"] {
  if (r.code !== 0)
    throw new Error(
      `git ${args.join(" ")} exited ${r.code}: ${r.stderr.trim() || String(r.stdout).trim()}`,
    );
  return r.stdout;
}

/** Run git and return its stdout; any non-zero exit throws with git's message. */
export function git(
  root: string | null,
  args: readonly string[],
  input?: string,
  env?: NodeJS.ProcessEnv,
): string {
  return succeeded(args, gitRaw(root, args, input, env));
}

/** The repository's top level, or null outside a work tree. */
export function topLevel(): string | null {
  const r = gitRaw(null, ["rev-parse", "--show-toplevel"]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** An absolute path inside the repository's git directory (worktree-safe). */
export function gitPath(root: string, name: string): string {
  return git(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    name,
  ]).trim();
}

/** The repository's common git directory, which all of its worktrees share. */
export function commonDir(root: string): string {
  return git(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]).trim();
}

/** The commit a revision names, or null when it names none. */
export function resolveCommit(root: string, rev: string): string | null {
  const r = gitRaw(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${rev}^{commit}`,
  ]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** A commit's subject line. */
export function subject(root: string, commit: string): string {
  return git(root, ["log", "-1", "--format=%s", commit]).trim();
}

/** The content of a blob. */
export function readBlob(root: string, blob: string): string {
  return git(root, ["cat-file", "blob", blob]);
}

/**
 * Whether git calls a blob's content binary: a zero byte in its first 8000
 * bytes. Read as bytes, since a decoded string counts characters, and a
 * character can take up to 4 bytes.
 */
export function isBinaryBlob(root: string, blob: string): boolean {
  const args = ["cat-file", "blob", blob];
  const r = spawnGit(root, args, "buffer");
  const bytes = succeeded(args, {
    code: r.status ?? -1,
    stdout: r.stdout as Buffer,
    stderr: r.stderr.toString(),
  });
  return bytes.subarray(0, 8000).includes(0);
}

/** Split NUL-terminated output into its records, dropping the final empty one. */
export function splitNul(text: string): string[] {
  const parts = text.split("\0");
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

/** The blob staged for `path` (stage 0), or null when the index has none. */
export function indexBlob(root: string, path: string): string | null {
  for (const record of splitNul(
    git(root, ["ls-files", "--stage", "-z", "--", path]),
  )) {
    const match = record.match(/^\d+ ([0-9a-f]+) 0\t(.*)$/s);
    if (match && match[2] === path) return match[1] as string;
  }
  return null;
}
