/**
 * Rebuildable content in the worktrees the collector keeps. A kept worktree
 * keeps its checkout and every ignored path no rule proves rebuildable; what
 * a rule does prove rebuildable can go once the worktree has been idle past
 * the pruning guard, holds no changes or Git operation, and no process holds
 * it. Three rules count: a package manager's dependency directory rebuilt
 * from the tracked lockfile, a path the base branch declares regenerable
 * within the installed bounds, and a directory carrying a cache directory
 * tag. Nothing under `.context/` is pruned, since Jig's own working records
 * live there, and nothing a content verifier covers.
 *
 * The space ledger measures every kept worktree it is given by allocated
 * blocks, counting a hard-linked file once across the measured set, and
 * tells the blocks several links share from the blocks that pruning would
 * free: those whose every link lies inside a path to prune.
 */
import {
  type BigIntStats,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import type { Proof, Resource } from "../types.ts";
import { holderOf, verifiedWorktreeActivity } from "./worktree-git.ts";
import type { IgnoredContent, SetAside } from "./worktree-ignored.ts";
import {
  ignoredContentOf,
  trackedState,
  worktreeIdentity,
  type WorktreeContentPolicy,
  type WorktreeIdentity,
} from "./worktree-proof.ts";

/** The rule that proves one path rebuildable. */
export type PruneRule = "dependency" | "regenerable-path" | "cache-tag";
export interface PruneTarget {
  /** Relative to the worktree, `/`-separated, without a trailing slash. */
  path: string;
  rule: PruneRule;
}
const PRUNED_SET_ASIDE: ReadonlySet<SetAside["rule"]> = new Set([
  "regenerable-path",
  "cache-tag",
]);
/** Jig's working records stay where they are (#2958 tracks the intent chain). */
function underContext(path: string): boolean {
  return path === ".context" || path.startsWith(".context/");
}
function stripped(entry: string): string {
  return entry.replace(/\/+$/, "");
}
/** Whether `path` is `root` or lies beneath it, both relative and `/`-separated. */
function covers(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}
/**
 * The paths rules prove rebuildable, outermost first, without one nested in
 * another. A path a content verifier covers, or one holding such a path, is
 * left out: the verifier's preservation rule wins.
 */
export function pruneTargets(
  content: Pick<IgnoredContent, "rebuildable" | "setAside">,
  verified: readonly string[] = [],
): PruneTarget[] {
  const all: PruneTarget[] = [
    ...content.rebuildable.map((entry) => ({
      path: stripped(entry),
      rule: "dependency" as const,
    })),
    ...content.setAside
      .filter((entry) => PRUNED_SET_ASIDE.has(entry.rule))
      .map((entry) => ({
        path: stripped(entry.path),
        rule: entry.rule as PruneRule,
      })),
  ].filter(
    (target) =>
      target.path !== "" &&
      !underContext(target.path) &&
      !target.path.split("/").some((part) => part === ".." || part === ".") &&
      target.path.split("/")[0] !== ".git" &&
      !verified.some(
        (file) => covers(target.path, file) || covers(file, target.path),
      ),
  );
  all.sort((a, b) => a.path.localeCompare(b.path));
  const outer: PruneTarget[] = [];
  for (const target of all)
    if (!outer.some((kept) => covers(kept.path, target.path)))
      outer.push(target);
  return outer;
}
/** The targets a proof's receipt details name, from the lists `withSetAside` records. */
export function targetsInDetails(
  details: unknown,
  verified: readonly string[],
): PruneTarget[] {
  if (!isMapping(details)) return [];
  const rebuildable = Array.isArray(details.rebuildable)
    ? details.rebuildable.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  const setAside = Array.isArray(details.setAside)
    ? details.setAside.filter(
        (entry): entry is SetAside =>
          isMapping(entry) &&
          typeof entry.path === "string" &&
          typeof entry.rule === "string",
      )
    : [];
  return pruneTargets({ rebuildable, setAside }, verified);
}
/**
 * Whether a kept worktree may lose rebuildable content: a kept worktree's
 * own proof found it short of preservation proof (`finding`) or eligible but
 * report-only. A live or unverified checkout stays as it is.
 */
export function retainedForPruning(proof: Proof): boolean {
  return (
    proof.state === "finding" ||
    (proof.state === "dead" && proof.reportOnly !== undefined)
  );
}

/** Why a kept worktree is not pruned now, or its identity when it may be. */
export async function prunable(
  path: string,
  guardMs: number,
): Promise<Outcome<WorktreeIdentity, string>> {
  // Gone since the proof, or replaced by a link or a file: nothing to prune.
  if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() !== true)
    return failed("not-directory", "the worktree root is not a directory");
  const identity = await worktreeIdentity(path);
  if (!identity.ok)
    return failed(
      "unverified",
      `identity unreadable: ${identity.failure.reason}`,
    );
  const tracked = await trackedState(path, identity.value.admin);
  if (!tracked.ok)
    return failed("unverified", `status unreadable: ${tracked.failure.reason}`);
  if (tracked.value.dirty)
    return failed("live", "the worktree has uncommitted or untracked changes");
  if (tracked.value.hiddenIndexChanges)
    return failed("live", "index flags hide possible changes from git status");
  if (tracked.value.operation)
    return failed("live", `in-progress ${tracked.value.operation}`);
  const idle = await verifiedWorktreeActivity(path, identity.value.admin);
  if (!idle.ok)
    return failed("unverified", `idleness unreadable: ${idle.failure.reason}`);
  if (idle.value.idleMs < guardMs)
    return failed("live", "the pruning idle guard has not elapsed");
  return ok(identity.value);
}
/** Kept when a process holds the worktree, or its holders cannot be read. */
async function unheld(path: string): Promise<Outcome<undefined, string>> {
  const holders = await holderOf(path);
  if (holders.held === false) return ok(undefined);
  return failed(
    "held",
    holders.held === null
      ? `process holders could not be read: ${holders.unknown}`
      : "a process has a working directory or open file inside the worktree",
  );
}
/** Whether `path` is inside `root`, both absolute. */
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}
/**
 * Remove one target from inside its parent, pinned as this process's working
 * directory: each directory above the target is entered only after `lstat`
 * shows a real directory, and the directory entered must be that same
 * inode, inside the worktree's real path. The target is then removed by its
 * name relative to the pinned parent, so swapping a directory above it for a
 * link, during the removal, cannot redirect it.
 * Synchronous throughout, so no other work of this process runs while the
 * working directory is moved.
 */
export function removePinned(
  root: string,
  realRoot: string,
  target: string,
): { removed: true } | { skipped: string } {
  const parts = target.split("/");
  const name = parts.pop() as string;
  const home = process.cwd();
  try {
    process.chdir(root);
    if (realpathSync.native(".") !== realRoot)
      return { skipped: "the worktree moved" };
    for (const part of parts) {
      const before = lstatSync(part);
      if (!before.isDirectory())
        return { skipped: "a link or a file stands above it" };
      process.chdir(part);
      const entered = lstatSync(".");
      if (entered.dev !== before.dev || entered.ino !== before.ino)
        return { skipped: "a directory above it changed during removal" };
    }
    const parent = realpathSync.native(".");
    if (parent !== realRoot && !inside(realRoot, parent))
      return { skipped: "its parent is outside the worktree" };
    if (lstatSync(name, { throwIfNoEntry: false }) === undefined)
      return { skipped: "gone before removal" };
    // Relative to the pinned parent; a link is removed, never followed. A
    // removal cut short leaves the rest of an ignored, rebuildable path in
    // place under its own name, for a later run.
    rmSync(name, { recursive: true });
    return { removed: true };
  } finally {
    process.chdir(home);
  }
}
export interface PruneOutcome {
  outcome: "pruned" | "kept" | "failed";
  reason: string;
  removed: PruneTarget[];
  skipped: { path: string; reason: string }[];
}
/**
 * Prune a kept worktree's planned targets once more evidence agrees: the
 * same identity as the plan, still idle and unchanged, the targets still
 * listed as ignored and still proved rebuildable by the same rule, and no
 * process holding the tree. Each target is removed without following links.
 */
export async function pruneRetained(
  path: string,
  planned: { identity: WorktreeIdentity; targets: PruneTarget[] },
  policy: WorktreeContentPolicy,
  processOwned: boolean,
  guardMs: number,
  verified: readonly string[],
): Promise<PruneOutcome> {
  const kept = (reason: string): PruneOutcome => ({
    outcome: "kept",
    reason: `kept rebuildable content: ${reason}`,
    removed: [],
    skipped: [],
  });
  const ready = await prunable(path, guardMs);
  if (!ready.ok) return kept(ready.failure.reason);
  if (
    ready.value.head !== planned.identity.head ||
    ready.value.name !== planned.identity.name
  )
    return kept("the worktree's commit or branch moved since its proof");
  const content = await ignoredContentOf(
    path,
    { regenerablePaths: policy.regenerablePaths },
    processOwned,
  );
  if (!content.ok)
    return kept(`ignored content unreadable: ${content.failure.reason}`);
  const fresh = pruneTargets(content.value, verified);
  const targets = planned.targets.filter((target) =>
    fresh.some((now) => now.path === target.path && now.rule === target.rule),
  );
  const skipped = planned.targets
    .filter((target) => !targets.includes(target))
    .map((target) => ({
      path: target.path,
      reason: "no longer proved rebuildable by the same rule",
    }));
  if (targets.length === 0)
    return { ...kept("no planned path is still proved rebuildable"), skipped };
  const free = await unheld(path);
  if (!free.ok) return { ...kept(free.failure.reason), skipped };
  const realRoot = realpathSync.native(path);
  const removed: PruneTarget[] = [];
  for (const target of targets) {
    let done: ReturnType<typeof removePinned>;
    try {
      done = removePinned(path, realRoot, target.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") {
        skipped.push({ path: target.path, reason: `not removed: ${code}` });
        continue;
      }
      return {
        outcome: "failed",
        reason: `pruning ${target.path} failed: ${error instanceof Error ? error.message : String(error)}`,
        removed,
        skipped,
      };
    }
    if ("skipped" in done) {
      skipped.push({ path: target.path, reason: done.skipped });
      continue;
    }
    removed.push(target);
  }
  return {
    outcome: removed.length > 0 ? "pruned" : "kept",
    reason:
      removed.length > 0
        ? `pruned ${removed.length} rebuildable path(s); the checkout and protected content stay`
        : "kept rebuildable content: no target could be removed safely",
    removed,
    skipped,
  };
}

/** One inode's allocation and where its links were seen. */
interface Inode {
  blocks: number;
  links: number;
  inTargets: number;
}
/** One kept worktree's space, as its receipt line names it. */
export interface WorktreeSpace {
  /** Allocated bytes of the distinct inodes in the worktree. */
  allocatedBytes: number;
  /** Allocated bytes of the distinct inodes under its prune targets. */
  prunableBytes: number;
  /** The walk stopped at its deadline; the figures are a lower bound. */
  partial?: true;
}
/** The kept worktrees' space across one run, each inode counted once. */
export interface RetainedSpace {
  worktrees: number;
  allocatedBytes: number;
  /** Bytes of inodes with more than one hard link, wherever the others are. */
  sharedBytes: number;
  /** Bytes that pruning every eligible target would free: each link is inside one. */
  reclaimableBytes: number;
  /** Worktrees whose walk stopped at its deadline, or was not started within the run's budget. */
  incomplete?: number;
}
const ENTRY_LIMIT_MS = 30_000;
const RUN_LIMIT_MS = 10 * 60_000;
/**
 * Allocated space across the kept worktrees of one run. A file's blocks are
 * counted once however many of its links the walks meet; its link count
 * says whether other links exist, measured or not.
 */
export class SpaceLedger {
  private readonly inodes = new Map<string, Inode>();
  private readonly measured = new Set<string>();
  private incomplete = 0;
  private spent = 0;
  private readonly entryLimitMs: number;
  private readonly runLimitMs: number;
  constructor(entryLimitMs = ENTRY_LIMIT_MS, runLimitMs = RUN_LIMIT_MS) {
    this.entryLimitMs = entryLimitMs;
    this.runLimitMs = runLimitMs;
  }
  /** Measure one worktree once per run; `targets` are the paths it may prune. */
  measure(root: string, targets: readonly string[]): WorktreeSpace | null {
    if (this.measured.has(root)) return null;
    this.measured.add(root);
    if (this.spent >= this.runLimitMs) {
      this.incomplete++;
      return null;
    }
    const started = currentMs();
    const deadline =
      started + Math.min(this.entryLimitMs, this.runLimitMs - this.spent);
    const own = new Map<string, number>();
    const pruned = new Set<string>();
    let partial = false;
    const stack: { path: string; rel: string; inTarget: boolean }[] = [
      { path: root, rel: "", inTarget: false },
    ];
    while (stack.length > 0) {
      if (currentMs() > deadline) {
        partial = true;
        break;
      }
      const { path, rel, inTarget } = stack.pop() as (typeof stack)[number];
      let stat: BigIntStats;
      try {
        stat = lstatSync(path, { bigint: true });
      } catch (error) {
        // Gone since its directory was read; anything else leaves a gap.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") partial = true;
        continue;
      }
      const key = `${stat.dev}:${stat.ino}`;
      const blocks = Number(stat.blocks) * 512;
      const links = stat.isDirectory() ? 1 : Number(stat.nlink);
      const entry = this.inodes.get(key);
      if (entry === undefined)
        this.inodes.set(key, { blocks, links, inTargets: inTarget ? 1 : 0 });
      else {
        entry.links = Math.max(entry.links, links);
        if (inTarget) entry.inTargets++;
      }
      own.set(key, blocks);
      if (inTarget) pruned.add(key);
      if (!stat.isDirectory()) continue;
      let names: string[];
      try {
        names = readdirSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") partial = true;
        continue;
      }
      for (const name of names) {
        const childRel = rel === "" ? name : `${rel}/${name}`;
        // A linked worktree's Git file; its objects live in the clone.
        if (rel === "" && name === ".git") continue;
        stack.push({
          path: join(path, name),
          rel: childRel,
          inTarget: inTarget || targets.includes(childRel),
        });
      }
    }
    this.spent += currentMs() - started;
    if (partial) this.incomplete++;
    let allocatedBytes = 0;
    for (const blocks of own.values()) allocatedBytes += blocks;
    let prunableBytes = 0;
    for (const key of pruned) prunableBytes += own.get(key) ?? 0;
    return {
      allocatedBytes,
      prunableBytes,
      ...(partial ? { partial: true } : {}),
    };
  }
  /** The run's totals, or undefined when no kept worktree was measured. */
  summary(): RetainedSpace | undefined {
    if (this.measured.size === 0) return undefined;
    let allocatedBytes = 0;
    let sharedBytes = 0;
    let reclaimableBytes = 0;
    for (const inode of this.inodes.values()) {
      allocatedBytes += inode.blocks;
      if (inode.links > 1) sharedBytes += inode.blocks;
      if (inode.inTargets > 0 && inode.inTargets >= inode.links)
        reclaimableBytes += inode.blocks;
    }
    return {
      worktrees: this.measured.size,
      allocatedBytes,
      sharedBytes,
      reclaimableBytes,
      ...(this.incomplete > 0 ? { incomplete: this.incomplete } : {}),
    };
  }
}

/** A kept worktree's pruning plan, as its receipt line names it. */
export interface PrunePlan {
  targets: PruneTarget[];
  /** Why nothing is pruned now; absent when the plan is eligible. */
  protected?: string;
}
/** What the prune plan and the space of a kept worktree add to its receipt details. */
export function retainedDetails(
  plan: PrunePlan | null,
  space: WorktreeSpace | null,
): Record<string, unknown> {
  return {
    ...(plan === null ? {} : { prune: plan }),
    ...(space === null ? {} : { space }),
  };
}
/** Whether a resource is a worktree the kind may plan pruning for. */
export function plannable(resource: Resource): boolean {
  return (
    isMapping(resource.details) &&
    resource.details.locked !== true &&
    resource.details.claim === undefined &&
    resource.details.runtime !== "review-base" &&
    resource.details.inventoryFailure === undefined
  );
}
