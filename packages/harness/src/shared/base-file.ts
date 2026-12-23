/**
 * Bounded reads of regular files and trees from a pinned commit, never from
 * the working checkout: with `--no-replace-objects`, under a deadline and a
 * size cap, refusing symbolic links and paths outside the repository.
 */
import type { TemplateDirEntry } from "../../../../plugin/shared/drive/pr-templates.ts";
import { git, gitIdentityEnv } from "../../../../plugin/shared/drive/proc.ts";

export interface GitTreeEntry extends TemplateDirEntry {
  readonly sha: string;
}

type BaseFileResult =
  | { readonly status: "ok"; readonly content: string }
  | { readonly status: "missing" }
  | { readonly status: "refused"; readonly reason: string };

const REGULAR_MODES = new Set(["100644", "100755"]);

/** Seconds the next git read may take, asked before each one. */
export type ReadTimeout = () => number;

const DEFAULT_TIMEOUT: ReadTimeout = () => 60;

export const OVERLAY_MAX_BYTES = 256 * 1024;

function gitRead(
  root: string,
  args: string[],
  timeout: ReadTimeout = DEFAULT_TIMEOUT,
) {
  return git(["-C", root, "--no-replace-objects", ...args], {
    // An inherited GIT_DIR would read another checkout.
    env: gitIdentityEnv(),
    stderr: "pipe",
    timeoutSec: Math.max(1, timeout()),
  });
}

/** Resolves `refs/remotes/<remote>/<base>` once to a pinned 40-hex commit SHA. */
export async function resolvePinnedBase(
  root: string,
  remote: string,
  base: string,
): Promise<{ readonly sha: string } | { readonly error: string }> {
  const fullRef = `refs/remotes/${remote}/${base}^{commit}`;
  const r = await gitRead(root, ["rev-parse", "--verify", "--quiet", fullRef]);
  if (r.timedOut)
    return {
      error: `timed out resolving ${remote}/${base} to read base-commit pull-request templates and instructions`,
    };
  if (r.spawnFailed)
    return {
      error: `could not run git to resolve ${remote}/${base} for base-commit pull-request templates and instructions`,
    };
  const sha = r.stdout.trim();
  if (r.code !== 0 || !/^[0-9a-f]{40}$/.test(sha))
    return {
      error: `could not resolve ${remote}/${base} to read base-commit pull-request templates and instructions`,
    };
  return { sha };
}

const entryKind = (mode: string): TemplateDirEntry["kind"] =>
  REGULAR_MODES.has(mode) ? "file" : mode === "040000" ? "dir" : "other";

/** Parses one NUL-delimited `git ls-tree -z` record. */
function parseLsTreeRecord(record: string): GitTreeEntry | null {
  const tab = record.indexOf("\t");
  if (tab < 0) return null;
  const [mode = "", , sha = ""] = record.slice(0, tab).split(" ");
  const name = record.slice(tab + 1);
  if (!name || /\p{Cc}/u.test(name) || !/^[0-9a-f]{40}$/.test(sha)) return null;
  return { name, kind: entryKind(mode), sha };
}

/** Parses `git ls-tree -z` entries; symlinks (`120000`) and submodules (`160000`) become `"other"`. */
function parseLsTreeZ(stdout: string): GitTreeEntry[] {
  const entries: GitTreeEntry[] = [];
  for (const record of stdout.split("\0")) {
    const parsed = parseLsTreeRecord(record);
    if (parsed !== null) entries.push(parsed);
  }
  return entries;
}

export async function listTree(
  root: string,
  treeRef: string,
  timeout?: ReadTimeout,
): Promise<GitTreeEntry[] | null> {
  const r = await gitRead(
    root,
    ["ls-tree", "--full-tree", "-z", treeRef],
    timeout,
  );
  return r.code === 0 ? parseLsTreeZ(r.stdout) : null;
}

/** Walks `dir` segment-by-segment from `baseCommit`, refusing any symbolic link along the way. */
export async function resolveTree(
  root: string,
  baseCommit: string,
  dir: string,
): Promise<GitTreeEntry[] | null> {
  let entries = await listTree(root, baseCommit);
  if (entries === null || dir === "") return entries;
  for (const segment of dir.split("/")) {
    const hit = entries.find((entry) => entry.name === segment);
    if (hit?.kind !== "dir") return null;
    entries = await listTree(root, hit.sha);
    if (entries === null) return null;
  }
  return entries;
}

async function resolveLeafEntry(
  root: string,
  baseCommit: string,
  parts: readonly string[],
  timeout?: ReadTimeout,
): Promise<
  { readonly ok: true; readonly leaf: GitTreeEntry } | BaseFileResult
> {
  let entries = await listTree(root, baseCommit, timeout);
  if (entries === null)
    return {
      status: "refused",
      reason: `could not read tree at ${baseCommit}`,
    };
  for (const segment of parts.slice(0, -1)) {
    const hit = entries.find((entry) => entry.name === segment);
    if (hit === undefined) return { status: "missing" };
    if (hit.kind !== "dir")
      return {
        status: "refused",
        reason: `${segment} is not a regular directory`,
      };
    entries = await listTree(root, hit.sha, timeout);
    if (entries === null)
      return { status: "refused", reason: `could not read ${segment}` };
  }
  const leaf = entries.find((entry) => entry.name === parts[parts.length - 1]);
  return leaf === undefined ? { status: "missing" } : { ok: true, leaf };
}

async function readBlobBounded(
  root: string,
  sha: string,
  maxBytes: number,
  timeout?: ReadTimeout,
): Promise<BaseFileResult> {
  const sized = await gitRead(root, ["cat-file", "-s", sha], timeout);
  if (sized.code !== 0)
    return {
      status: "refused",
      reason: sized.stderrTail.trim() || "could not read file size",
    };
  const bytes = Number.parseInt(sized.stdout.trim(), 10);
  if (!Number.isSafeInteger(bytes) || bytes > maxBytes)
    return { status: "refused", reason: `exceeds ${maxBytes} bytes` };
  const blob = await gitRead(root, ["cat-file", "blob", sha], timeout);
  if (blob.code !== 0)
    return {
      status: "refused",
      reason: blob.stderrTail.trim() || "could not read file content",
    };
  if (blob.stdout.includes("\0"))
    return { status: "refused", reason: "contains NUL bytes" };
  if (blob.stdout.includes("\uFFFD"))
    return { status: "refused", reason: "not valid UTF-8" };
  return Buffer.byteLength(blob.stdout, "utf8") > maxBytes
    ? { status: "refused", reason: `exceeds ${maxBytes} bytes` }
    : { status: "ok", content: blob.stdout };
}

/** Reads a regular file from `baseCommit` within `maxBytes`, refusing symlinks and oversized blobs. */
export async function readBaseFile(
  root: string,
  baseCommit: string,
  relPath: string,
  maxBytes: number,
  timeout?: ReadTimeout,
): Promise<BaseFileResult> {
  const parts = relPath.split("/");
  if (
    parts.length === 0 ||
    parts.some((part) => part === "" || part === "." || part === "..")
  )
    return { status: "refused", reason: "path is outside the repository" };
  const located = await resolveLeafEntry(root, baseCommit, parts, timeout);
  if (!("ok" in located)) return located;
  if (located.leaf.kind !== "file")
    return {
      status: "refused",
      reason: "not a regular file (symbolic links and directories are refused)",
    };
  return readBlobBounded(root, located.leaf.sha, maxBytes, timeout);
}
