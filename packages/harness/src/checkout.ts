// Scope: the checkout a work order names. The dispatcher binds the worktree
// it prepared to its source repository and to the order's exact commits; this
// reads that binding from the worktree's own git files, never through a
// process, and refuses a stale or foreign checkout before the agent starts.
// The handoff reads the binding again and rechecks the scanned files'
// identities, synchronously after the last yield, right before launch.
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { readRegularSync } from "./bounded.ts";
import type { ConversionConfig } from "./git-conversions.ts";
import { GitObjects } from "./git-objects.ts";
import { verifyWorktree } from "./git-worktree.ts";
import type { Order } from "./protocol.ts";
import { ok, type Outcome, refuse, type Refusal } from "./refusal.ts";
import type { Snapshot } from "./snapshot.ts";
import { type Checkpoint, checkPoint, endingOf, yieldInput } from "./time.ts";
import type { Ending } from "./watch.ts";

const SHA = /^[0-9a-f]{40}$/;
const IS_SHA = (value: unknown): value is string =>
  typeof value === "string" && SHA.test(value);

/** The largest metadata file a verification reads. */
const SMALL_BYTES = 4096;
const PACKED_REFS_BYTES = 16 << 20;
const CONFIG_BYTES = 1 << 20;

/** The stale checkout refusal: the prepared worktree is not what the order names. */
const stale = (problem: string): Refusal =>
  refuse("stale-revision", `the workspace ${problem}`);

/** Reads a metadata file the binding needs. */
function readMeta(
  path: string,
  what: string,
  most: number,
  checkpoint?: Checkpoint,
): Outcome<Buffer> {
  const read = readRegularSync(path, what, most, false, checkpoint);
  return read.ok ? ok(read.bytes) : stale(read.problem);
}

/** Reads an optional metadata file; absent is not a problem. */
function maybeMeta(
  path: string,
  what: string,
  most: number,
  checkpoint?: Checkpoint,
): Outcome<Buffer | undefined> {
  const read = readRegularSync(path, what, most, false, checkpoint);
  if (read.ok) return ok(read.bytes);
  return read.missing === true ? ok(undefined) : stale(read.problem);
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

export interface GitDirs {
  readonly gitDir: string;
  readonly commonDir: string;
}

/** Where `.git` points: its directory, when it is one, else the gitdir line. */
function gitDirOf(
  workspace: string,
  dotGit: string,
  checkpoint?: Checkpoint,
): Outcome<string> {
  if (isDirectory(dotGit)) return ok(dotGit);
  const written = readMeta(
    dotGit,
    "the worktree's .git",
    SMALL_BYTES,
    checkpoint,
  );
  if (!written.ok) return written;
  const text = written.value.toString("utf8").trim();
  const lines = text.split(/\r?\n/);
  const first = lines[0];
  if (lines.length !== 1 || first === undefined || !first.startsWith("gitdir:"))
    return stale("is not a git checkout");
  const line = first.slice("gitdir:".length).trim();
  if (line === "") return stale("is not a git checkout");
  const gitDir = resolve(workspace, line);
  return isDirectory(gitDir)
    ? ok(gitDir)
    : stale(`has no git directory at ${gitDir}`);
}

/** The worktree's git directory and the repository it shares, from `.git`. */
export function gitDirs(
  workspace: string,
  checkpoint?: Checkpoint,
): Outcome<GitDirs> {
  const dotGit = join(workspace, ".git");
  if (!existsSync(dotGit)) return stale("is not a git checkout");
  const gitDir = gitDirOf(workspace, dotGit, checkpoint);
  if (!gitDir.ok) return gitDir;
  const common = maybeMeta(
    join(gitDir.value, "commondir"),
    "commondir",
    SMALL_BYTES,
    checkpoint,
  );
  if (!common.ok) return common;
  const commonDir =
    common.value === undefined
      ? gitDir.value
      : resolve(gitDir.value, common.value.toString("utf8").trim());
  return isDirectory(commonDir)
    ? ok({ gitDir: gitDir.value, commonDir })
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
function refCommit(
  dirs: GitDirs,
  ref: string,
  checkpoint?: Checkpoint,
): Outcome<string | undefined> {
  for (const at of [join(dirs.gitDir, ref), join(dirs.commonDir, ref)]) {
    const read = maybeMeta(at, `the ref ${ref}`, SMALL_BYTES, checkpoint);
    if (!read.ok) return read;
    const written =
      read.value === undefined ? undefined : read.value.toString("utf8").trim();
    if (IS_SHA(written)) return ok(written);
  }
  const packed = maybeMeta(
    join(dirs.commonDir, "packed-refs"),
    "packed-refs",
    PACKED_REFS_BYTES,
    checkpoint,
  );
  if (!packed.ok) return packed;
  return ok(
    packed.value === undefined
      ? undefined
      : packedCommit(packed.value.toString("utf8"), ref),
  );
}

/** The commit the worktree has checked out, and its symbolic ref when it has one. */
function headOf(
  dirs: GitDirs,
  checkpoint?: Checkpoint,
): Outcome<{ readonly commit: string; readonly ref?: string }> {
  const read = readMeta(
    join(dirs.gitDir, "HEAD"),
    "HEAD",
    SMALL_BYTES,
    checkpoint,
  );
  if (!read.ok) return read;
  const head = read.value.toString("utf8").trim();
  if (head.includes("\n") || head.includes("\r"))
    return stale("has no readable HEAD");
  if (SHA.test(head)) return ok({ commit: head });
  if (!head.startsWith("ref:")) return stale("has no readable HEAD");
  const ref = head.slice("ref:".length).trim();
  if (ref === "") return stale("has no readable HEAD");
  const commit = refCommit(dirs, ref, checkpoint);
  if (!commit.ok) return commit;
  return commit.value === undefined
    ? stale(`is on ${ref}, which names no commit`)
    : ok({ commit: commit.value, ref });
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
    if (line.startsWith("[") && line.endsWith("]") && line.length > 2) {
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }
    if (section !== 'remote "origin"') continue;
    if (line.length < 4 || line.slice(0, 3).toLowerCase() !== "url") continue;
    let rest = line.slice(3).trimStart();
    if (!rest.startsWith("=")) continue;
    rest = rest.slice(1).trim();
    url = rest;
  }
  return url;
}

/** The origin URL the shared repository's config names. */
function originOf(
  commonDir: string,
  checkpoint?: Checkpoint,
): Outcome<string | undefined> {
  const config = maybeMeta(
    join(commonDir, "config"),
    "the repository's config",
    CONFIG_BYTES,
    checkpoint,
  );
  if (!config.ok) return config;
  return ok(
    config.value === undefined
      ? undefined
      : configOrigin(config.value.toString("utf8")),
  );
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
  checkpoint?: Checkpoint,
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
  const config = originOf(dirs.commonDir, checkpoint);
  if (!config.ok) return config;
  if (config.value === undefined)
    return stale(`has no origin to bind it to ${repo}`);
  const origin = originOfUrl(config.value);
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

/** The base commit the order or its pull request names, when either does. */
export function baseCommitOf(
  order: Order,
  snapshot: Snapshot,
): string | undefined {
  if (order.kind === "followup.execute") return order.payload.mergeSha;
  const payload = order.payload as Readonly<Record<string, unknown>>;
  if (typeof payload.baseSha === "string") return payload.baseSha;
  return typeof snapshot.pr?.baseSha === "string"
    ? snapshot.pr.baseSha
    : undefined;
}

/** The commits the order names must be commits in the worktree's repository. */
function commitsProblem(
  objects: GitObjects,
  order: Order,
  snapshot: Snapshot,
  commit: string,
  checkpoint?: Checkpoint,
): Refusal | undefined {
  const base = baseCommitOf(order, snapshot);
  const expected = expectedCommit(order, snapshot) ?? commit;
  const check: [string, string][] = [[expected, "checked-out"]];
  if (base !== undefined && base !== commit) check.push([base, "base"]);
  for (const [sha, what] of check) {
    checkPoint(checkpoint);
    const read = objects.read(sha, checkpoint);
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

/** What binds a workspace to its repository and commit. */
export interface CheckedOut extends GitDirs {
  readonly commit: string;
  readonly ref?: string;
  readonly conversionConfig?: ConversionConfig;
}

/** The binding the worktree's git files give, when it is for the order's repository. */
function bindingOf(
  workspace: string,
  order: Order,
  forges: readonly string[],
  checkpoint?: Checkpoint,
): Outcome<CheckedOut> {
  const dirs = gitDirs(workspace, checkpoint);
  if (!dirs.ok) return dirs;
  const { repo } = order.payload as Readonly<Record<string, unknown>>;
  const source = sourceProblem(dirs.value, repo, forges, checkpoint);
  if (source !== undefined) return source;
  const head = headOf(dirs.value, checkpoint);
  return head.ok ? ok({ ...dirs.value, ...head.value }) : head;
}

/** Why the workspace is bound to something else than it was, or `undefined`. */
function bindingDrift(was: CheckedOut, is: CheckedOut): Refusal | undefined {
  if (is.gitDir !== was.gitDir || is.commonDir !== was.commonDir)
    return stale("has changed its git directory since it was verified");
  if (is.commit !== was.commit || is.ref !== was.ref)
    return stale(
      `is now at ${is.commit} on ${is.ref ?? "no branch"}, not the verified ${was.commit} on ${was.ref ?? "no branch"}`,
    );
  return undefined;
}

/** A verified checkout whose identity can be rechecked synchronously. */
export interface CheckoutVerified {
  /** Why the checkout is no longer the verified one, or `undefined`. */
  confirm(checkpoint?: Checkpoint): Ending | undefined;
  /** A digest of what was accepted below the installed dependency directories. */
  readonly dependencies: string;
  /** The git directories, the commit and the branch that were verified. */
  readonly binding: CheckedOut;
}

/** What the installation lets a checkout be: the forges it binds to and the dependency directories it accepts. */
export interface CheckoutRules {
  readonly forges: readonly string[];
  readonly dependencyDirs: readonly string[];
}

/** The checkout rules an installation record states. */
export const checkoutRules = (record: {
  readonly forges: readonly { readonly host: string }[];
  readonly dependencyDirs?: readonly string[] | undefined;
}): CheckoutRules => ({
  forges: record.forges.map(({ host }) => host),
  dependencyDirs: record.dependencyDirs ?? [],
});

/**
 * Why the workspace is not the checkout of the order's repository and exact
 * commits, or the verified checkout whose handoff rechecks its identity. The
 * scan uses bounded reads and runs Git with a private index for checkout
 * conversions. It checks for cancellation throughout.
 */
export async function verifyCheckout(
  workspace: string,
  order: Order,
  snapshot: Snapshot,
  rules: CheckoutRules,
  checkpoint?: Checkpoint,
): Promise<Outcome<CheckoutVerified> | Ending> {
  try {
    const { forges } = rules;
    const bound = bindingOf(workspace, order, forges, checkpoint);
    if (!bound.ok) return bound;
    const { gitDir, commonDir, commit } = bound.value;
    const { branch } = order.payload as Readonly<Record<string, unknown>>;
    const objects = new GitObjects(commonDir);
    const wrong =
      headProblem(order, snapshot, branch, bound.value) ??
      commitsProblem(objects, order, snapshot, commit, checkpoint);
    if (wrong !== undefined) return wrong;
    await yieldInput();
    const worktree = await verifyWorktree(
      {
        objects,
        workspace,
        gitDir,
        commonDir,
        commit,
        dependencyDirs: rules.dependencyDirs,
      },
      checkpoint,
    );
    if (!worktree.ok) return stale(worktree.problem);
    return ok({
      dependencies: worktree.value.dependencies,
      binding: {
        ...bound.value,
        conversionConfig: worktree.value.conversionConfig,
      },
      confirm: (at?: Checkpoint): Ending | undefined => {
        try {
          const again = bindingOf(workspace, order, forges, at);
          if (!again.ok) return again;
          const drift = bindingDrift(bound.value, again.value);
          if (drift !== undefined) return drift;
          const changed = worktree.value.confirm(at);
          return changed === undefined ? undefined : stale(changed);
        } catch (error) {
          return endingOf(error);
        }
      },
    });
  } catch (error) {
    return endingOf(error);
  }
}
