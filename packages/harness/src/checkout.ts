// Scope: the checkout a work order names. The dispatcher binds the worktree
// it prepared to its source repository and to the order's exact commits; this
// reads that binding from the worktree's own git files, never through a
// process, and refuses a stale or foreign checkout before the agent starts.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { GitObjects } from "./git-objects.ts";
import { worktreeProblem } from "./git-worktree.ts";
import type { Order } from "./protocol.ts";
import {
  errorName,
  ok,
  type Outcome,
  refuse,
  type Refusal,
} from "./refusal.ts";
import type { Snapshot } from "./snapshot.ts";
import { type Checkpoint, checkPoint, Stopped, yieldInput } from "./time.ts";
import type { Ending } from "./watch.ts";

const SHA = /^[0-9a-f]{40}$/;
const GITDIR = /^gitdir:\s*(.+)$/;
const IS_SHA = (value: unknown): value is string =>
  typeof value === "string" && SHA.test(value);

/** The stale checkout refusal: the prepared worktree is not what the order names. */
const stale = (problem: string): Refusal =>
  refuse("stale-revision", `the workspace ${problem}`);

function readAt(path: string, what: string): Outcome<string> {
  try {
    return ok(readFileSync(path, "utf8"));
  } catch (error) {
    return stale(`cannot read ${what} (${errorName(error)})`);
  }
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

interface GitDirs {
  readonly gitDir: string;
  readonly commonDir: string;
}

/** Where `.git` points: its directory, when it is one, else the gitdir line. */
function gitDirOf(workspace: string, dotGit: string): Outcome<string> {
  if (isDirectory(dotGit)) return ok(dotGit);
  const written = readAt(dotGit, "the worktree's .git");
  if (!written.ok) return written;
  const match = GITDIR.exec(written.value.trim());
  if (match?.[1] === undefined) return stale("is not a git checkout");
  const gitDir = resolve(workspace, match[1].trim());
  return isDirectory(gitDir)
    ? ok(gitDir)
    : stale(`has no git directory at ${gitDir}`);
}

/** The worktree's git directory and the repository it shares, from `.git`. */
function gitDirs(workspace: string): GitDirs | Refusal {
  const dotGit = join(workspace, ".git");
  if (!existsSync(dotGit)) return stale("is not a git checkout");
  const gitDir = gitDirOf(workspace, dotGit);
  if (!gitDir.ok) return gitDir;
  const common = readAt(join(gitDir.value, "commondir"), "commondir");
  const commonDir = common.ok
    ? resolve(gitDir.value, common.value.trim())
    : gitDir.value;
  return isDirectory(commonDir)
    ? { gitDir: gitDir.value, commonDir }
    : stale(`has no shared git directory at ${commonDir}`);
}

/** The commit a packed ref names, or `undefined`. */
function packedCommit(packed: string, ref: string): string | undefined {
  for (const line of packed.split(/\r?\n/)) {
    const entry = /^([0-9a-f]{40}) (.+)$/.exec(line);
    if (entry?.[2] === ref) return entry[1];
  }
  return undefined;
}

/** The commit `ref` names in the worktree or the repository it shares. */
function refCommit(dirs: GitDirs, ref: string): string | undefined {
  for (const at of [join(dirs.gitDir, ref), join(dirs.commonDir, ref)]) {
    const read = readAt(at, `the ref ${ref}`);
    const written = read.ok ? read.value.trim() : undefined;
    if (IS_SHA(written)) return written;
  }
  const packed = readAt(join(dirs.commonDir, "packed-refs"), "packed-refs");
  return packed.ok ? packedCommit(packed.value, ref) : undefined;
}

/** The commit the worktree has checked out, and its symbolic ref when it has one. */
function headOf(
  dirs: GitDirs,
): { readonly commit: string; readonly ref?: string } | Refusal {
  const read = readAt(join(dirs.gitDir, "HEAD"), "HEAD");
  if (!read.ok) return read;
  const head = read.value.trim();
  if (SHA.test(head)) return { commit: head };
  const symbolic = /^ref:\s*(.+)$/.exec(head);
  if (symbolic?.[1] === undefined) return stale("has no readable HEAD");
  const ref = symbolic[1].trim();
  const commit = refCommit(dirs, ref);
  return commit === undefined
    ? stale(`is on ${ref}, which names no commit`)
    : { commit, ref };
}

interface Origin {
  /** The host the URL names, lowercased with its port, when it names one. */
  readonly host?: string | undefined;
  /** The path the URL addresses. */
  readonly path: string;
}

/** The host and path an origin URL addresses, on any of the forms git accepts. */
function originOfUrl(written: string): Origin | undefined {
  const text = written.trim();
  if (text === "") return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    if (!URL.canParse(text)) return undefined;
    const url = new URL(text);
    const host = url.host.toLowerCase();
    return { host: host === "" ? undefined : host, path: url.pathname };
  }
  const colon = text.indexOf(":");
  if (colon < 0) return { path: text };
  const before = text.slice(0, colon);
  if (before.includes("/")) return { path: text };
  const at = before.lastIndexOf("@");
  const host = before.slice(at + 1).toLowerCase();
  return { host: host === "" ? undefined : host, path: text.slice(colon + 1) };
}

/** The `owner/name` an origin path names. */
function repoOf(path: string): string | undefined {
  const parts = path
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .split("/")
    .filter((part) => part !== "");
  return parts.length < 2 ? undefined : parts.slice(-2).join("/");
}

/** The URL of the remote `origin` in a git config's text. */
function configOrigin(config: string): string | undefined {
  let section = "";
  let url: string | undefined;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header?.[1] !== undefined) {
      section = header[1].trim().toLowerCase();
      continue;
    }
    if (section !== 'remote "origin"') continue;
    const entry = /^url\s*=\s*(.+)$/i.exec(line);
    if (entry?.[1] !== undefined) url = entry[1].trim();
  }
  return url;
}

/** The origin URL the shared repository's config names. */
function originOf(commonDir: string): string | undefined {
  const config = readAt(join(commonDir, "config"), "the repository's config");
  return config.ok ? configOrigin(config.value) : undefined;
}

/** The commit names each kind of order looks for, in order, in the order and the snapshot. */
const COMMIT_FIELDS: Readonly<Record<Order["kind"], readonly string[]>> = {
  "pickup.execute": ["baseSha", "headSha"],
  "conflict.resolve": ["headSha"],
  "review.respond": ["headSha"],
  "ci.repair": ["headSha"],
  "followup.execute": ["mergeSha", "headSha"],
  "owner.duty": [],
};

/** The commit the prepared worktree of `order` must have checked out. */
function expectedCommit(order: Order, snapshot: Snapshot): string | undefined {
  const payload = order.payload as Readonly<Record<string, unknown>>;
  const pr = snapshot.pr as Readonly<Record<string, unknown>> | undefined;
  for (const name of COMMIT_FIELDS[order.kind]) {
    for (const value of [payload[name], pr?.[name]]) {
      if (IS_SHA(value)) return value;
    }
  }
  return undefined;
}

/** Why the checkout's source is not the order's repository, or `undefined`. */
function sourceProblem(
  dirs: GitDirs,
  repo: unknown,
  forges: readonly string[],
): Refusal | undefined {
  if (typeof repo !== "string")
    return stale("is not for a repository the order names");
  const [forge] = forges;
  if (forges.length !== 1 || forge === undefined)
    return stale(
      forges.length === 0
        ? `has no installed forge to bind its origin to ${repo}`
        : `has more than one installed forge (${forges.join(", ")}), so the order's repository ${repo} names no one forge`,
    );
  const url = originOf(dirs.commonDir);
  if (url === undefined) return stale(`has no origin to bind it to ${repo}`);
  const origin = originOfUrl(url);
  if (origin?.host === undefined || origin.host !== forge)
    return stale(
      `has an origin on ${origin?.host ?? "no forge"}, which is not the installed forge ${forge}`,
    );
  const found = repoOf(origin.path);
  return found !== undefined && found.toLowerCase() === repo.toLowerCase()
    ? undefined
    : stale(`is a checkout of ${found ?? "another repository"}, not ${repo}`);
}

/** Why the checkout is at another commit or ref, or `undefined`. */
function headProblem(
  order: Order,
  snapshot: Snapshot,
  branch: unknown,
  head: { readonly commit: string; readonly ref?: string },
): Refusal | undefined {
  const expected = expectedCommit(order, snapshot);
  if (expected !== undefined && head.commit !== expected)
    return stale(`is at ${head.commit}, not the order's ${expected}`);
  if (
    typeof branch === "string" &&
    head.ref !== undefined &&
    head.commit === expected &&
    head.ref !== `refs/heads/${branch}`
  )
    return stale(`is on ${head.ref}, not the order's ${branch}`);
  return undefined;
}

/** The commits the order names must be commits in the worktree's repository. */
function commitsProblem(
  objects: GitObjects,
  order: Order,
  snapshot: Snapshot,
  commit: string,
  checkpoint?: Checkpoint,
): Refusal | undefined {
  const payload = order.payload as Readonly<Record<string, unknown>>;
  const base =
    typeof payload.baseSha === "string"
      ? payload.baseSha
      : typeof snapshot.pr?.baseSha === "string"
        ? snapshot.pr.baseSha
        : undefined;
  const expected = expectedCommit(order, snapshot) ?? commit;
  const check: [string, string][] = [[expected, "checked-out"]];
  if (base !== undefined && base !== commit) check.push([base, "base"]);
  for (const [sha, what] of check) {
    checkPoint(checkpoint);
    const read = objects.read(sha);
    if (!read.ok)
      return stale(`cannot read the ${what} commit ${sha} (${read.problem})`);
    if (read.object === undefined)
      return stale(`does not hold the ${what} commit ${sha}`);
    if (read.object.type !== "commit")
      return stale(
        `has a ${read.object.type} at the ${what} commit ${sha}, not a commit`,
      );
  }
  return undefined;
}

/**
 * Why the workspace is not the checkout of the order's repository and exact
 * commits, or none when it is. It reads only the worktree's git files and
 * the files on disk, and refuses a checkout whose binding cannot be read.
 * Its scan yields to pending input and stops at the checkpoint's deadline or
 * cancellation before the agent starts.
 */
export async function checkoutProblem(
  workspace: string,
  order: Order,
  snapshot: Snapshot,
  forges: readonly string[],
  checkpoint?: Checkpoint,
): Promise<Ending | undefined> {
  try {
    checkPoint(checkpoint);
    const dirs = gitDirs(workspace);
    if ("ok" in dirs) return dirs;
    const payload = order.payload as Readonly<Record<string, unknown>>;
    const source = sourceProblem(dirs, payload.repo, forges);
    if (source !== undefined) return source;
    const head = headOf(dirs);
    if ("ok" in head) return head;
    const wrong = headProblem(order, snapshot, payload.branch, head);
    if (wrong !== undefined) return wrong;
    const objects = new GitObjects(dirs.commonDir);
    const commits = commitsProblem(
      objects,
      order,
      snapshot,
      head.commit,
      checkpoint,
    );
    if (commits !== undefined) return commits;
    checkPoint(checkpoint);
    const commit = objects.read(head.commit);
    if (!commit.ok)
      return stale(
        `cannot read the checked-out commit ${head.commit} (${commit.problem})`,
      );
    if (commit.object === undefined || commit.object.type !== "commit")
      return stale(
        `has a ${commit.object?.type ?? "missing object"} at the checked-out commit ${head.commit}, not a commit`,
      );
    await yieldInput();
    checkPoint(checkpoint);
    const worktree = await worktreeProblem(
      objects,
      workspace,
      dirs.gitDir,
      commit.object.body,
      checkpoint,
    );
    return worktree === undefined ? undefined : stale(worktree);
  } catch (error) {
    if (error instanceof Stopped) return error.ending;
    throw error;
  }
}
