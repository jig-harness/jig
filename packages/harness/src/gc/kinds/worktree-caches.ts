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
  existsSync,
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
import type { Proof, Resource, Tidied } from "../types.ts";
import { holderOf, verifiedWorktreeActivity } from "./worktree-git.ts";
import type { IgnoredContent, SetAside } from "./worktree-ignored.ts";
import {
  ignoredContentOf,
  trackedState,
  worktreeIdentity,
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
function targetsInDetails(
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
function retainedForPruning(proof: Proof): boolean {
  return (
    proof.state === "finding" ||
    (proof.state === "dead" && proof.reportOnly !== undefined)
  );
}

/** Why a kept worktree is not pruned now, or its identity when it may be. */
async function prunable(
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
interface PruneOutcome {
  outcome: "pruned" | "kept" | "failed";
  reason: string;
  removed: PruneTarget[];
  skipped: { path: string; reason: string }[];
}
/** What a prune attempt keeps: the reason, and the planned paths it set aside. */
function keptOutcome(
  reason: string,
  skipped: PruneOutcome["skipped"] = [],
): PruneOutcome {
  return {
    outcome: "kept",
    reason: `kept rebuildable content: ${reason}`,
    removed: [],
    skipped,
  };
}
/**
 * The planned targets the fresh evidence still allows: the same identity as
 * the plan, still idle and unchanged, each path still listed as ignored and
 * proved rebuildable by the same rule, and no process holding the tree.
 */
async function currentTargets(
  path: string,
  planned: { identity: WorktreeIdentity; targets: PruneTarget[] },
  check: PruneCheck,
): Promise<
  { targets: PruneTarget[]; skipped: PruneOutcome["skipped"] } | PruneOutcome
> {
  const ready = await prunable(path, check.guardMs);
  if (!ready.ok) return keptOutcome(ready.failure.reason);
  if (
    ready.value.head !== planned.identity.head ||
    ready.value.name !== planned.identity.name
  )
    return keptOutcome("the worktree's commit or branch moved since its proof");
  const content = await ignoredContentOf(
    path,
    { regenerablePaths: check.regenerablePaths },
    check.processOwned,
  );
  if (!content.ok)
    return keptOutcome(`ignored content unreadable: ${content.failure.reason}`);
  const fresh = pruneTargets(content.value, check.verified);
  const still = (target: PruneTarget) =>
    fresh.some((now) => now.path === target.path && now.rule === target.rule);
  const targets = planned.targets.filter(still);
  const skipped = planned.targets
    .filter((target) => !still(target))
    .map((target) => ({
      path: target.path,
      reason: "no longer proved rebuildable by the same rule",
    }));
  if (targets.length === 0)
    return keptOutcome("no planned path is still proved rebuildable", skipped);
  const free = await unheld(path);
  return free.ok
    ? { targets, skipped }
    : keptOutcome(free.failure.reason, skipped);
}
/** Error codes that leave one target in place without failing the run. */
const SKIPPED_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
]);
/** Remove each target from its pinned parent; a removal that fails stops the rest. */
function removeTargets(
  path: string,
  targets: PruneTarget[],
  skipped: PruneOutcome["skipped"],
): PruneOutcome {
  const realRoot = realpathSync.native(path);
  const removed: PruneTarget[] = [];
  for (const target of targets) {
    let done: ReturnType<typeof removePinned>;
    try {
      done = removePinned(path, realRoot, target.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!SKIPPED_CODES.has(code))
        return {
          outcome: "failed",
          reason: `pruning ${target.path} failed: ${error instanceof Error ? error.message : String(error)}`,
          removed,
          skipped,
        };
      done = { skipped: `not removed: ${code}` };
    }
    if ("skipped" in done)
      skipped.push({ path: target.path, reason: done.skipped });
    else removed.push(target);
  }
  if (removed.length === 0)
    return keptOutcome("no target could be removed safely", skipped);
  return {
    outcome: "pruned",
    reason: `pruned ${removed.length} rebuildable path(s); the checkout and protected content stay`,
    removed,
    skipped,
  };
}
/** What a prune attempt rechecks against. */
interface PruneCheck {
  regenerablePaths: readonly string[] | undefined;
  processOwned: boolean;
  guardMs: number;
  verified: readonly string[];
}
/**
 * Prune a kept worktree's planned targets once fresh evidence agrees
 * (`currentTargets`), each removed from its pinned parent without following
 * links.
 */
async function pruneRetained(
  path: string,
  planned: { identity: WorktreeIdentity; targets: PruneTarget[] },
  check: PruneCheck,
): Promise<PruneOutcome> {
  const current = await currentTargets(path, planned, check);
  if ("outcome" in current) return current;
  return removeTargets(path, current.targets, current.skipped);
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
interface WalkEntry {
  path: string;
  rel: string;
  inTarget: boolean;
}
/** One worktree's walk: every entry by `lstat`, never following a link, until its deadline. */
class TreeWalk {
  partial = false;
  private readonly own = new Map<string, number>();
  private readonly pruned = new Set<string>();
  private readonly stack: WalkEntry[];
  private readonly targets: ReadonlySet<string>;
  private readonly deadline: number;
  private readonly record: (
    key: string,
    blocks: number,
    links: number,
    inTarget: boolean,
  ) => void;
  constructor(
    root: string,
    targets: readonly string[],
    deadline: number,
    record: (
      key: string,
      blocks: number,
      links: number,
      inTarget: boolean,
    ) => void,
  ) {
    this.stack = [{ path: root, rel: "", inTarget: false }];
    this.targets = new Set(targets);
    this.deadline = deadline;
    this.record = record;
  }
  run(): void {
    while (this.stack.length > 0) {
      if (currentMs() > this.deadline) {
        this.partial = true;
        return;
      }
      this.visit(this.stack.pop() as WalkEntry);
    }
  }
  /** The worktree's own figures: each inode once, those under targets apart. */
  space(): WorktreeSpace {
    let allocatedBytes = 0;
    for (const blocks of this.own.values()) allocatedBytes += blocks;
    let prunableBytes = 0;
    for (const key of this.pruned) prunableBytes += this.own.get(key) ?? 0;
    return {
      allocatedBytes,
      prunableBytes,
      ...(this.partial ? { partial: true } : {}),
    };
  }
  private visit(entry: WalkEntry): void {
    const stat = this.read(() => lstatSync(entry.path, { bigint: true }));
    if (stat === null) return;
    const key = `${stat.dev}:${stat.ino}`;
    const blocks = Number(stat.blocks) * 512;
    // A directory has no hard links of its own; its link count counts children.
    const links = stat.isDirectory() ? 1 : Number(stat.nlink);
    this.record(key, blocks, links, entry.inTarget);
    this.own.set(key, blocks);
    if (entry.inTarget) this.pruned.add(key);
    if (stat.isDirectory()) this.enter(entry);
  }
  private enter(entry: WalkEntry): void {
    const names = this.read(() => readdirSync(entry.path));
    for (const name of names ?? []) {
      // A linked worktree's Git file; its objects live in the clone.
      if (entry.rel === "" && name === ".git") continue;
      const rel = entry.rel === "" ? name : `${entry.rel}/${name}`;
      this.stack.push({
        path: join(entry.path, name),
        rel,
        inTarget: entry.inTarget || this.targets.has(rel),
      });
    }
  }
  /** A read that tolerates an entry gone since its directory was listed; any other failure leaves a gap. */
  private read<T>(body: () => T): T | null {
    try {
      return body();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.partial = true;
      return null;
    }
  }
}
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
    const walk = new TreeWalk(
      root,
      targets,
      started + Math.min(this.entryLimitMs, this.runLimitMs - this.spent),
      (key, blocks, links, inTarget) =>
        this.record(key, blocks, links, inTarget),
    );
    walk.run();
    this.spent += currentMs() - started;
    if (walk.partial) this.incomplete++;
    return walk.space();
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
  private record(
    key: string,
    blocks: number,
    links: number,
    inTarget: boolean,
  ): void {
    const entry = this.inodes.get(key);
    if (entry === undefined) {
      this.inodes.set(key, { blocks, links, inTargets: inTarget ? 1 : 0 });
      return;
    }
    entry.links = Math.max(entry.links, links);
    if (inTarget) entry.inTargets++;
  }
}

/** A kept worktree's pruning plan, as its receipt line names it. */
interface PrunePlan {
  targets: PruneTarget[];
  /** Why nothing is pruned now; absent when the plan is eligible. */
  protected?: string;
}
/** What the prune plan and the space of a kept worktree add to its receipt details. */
function retainedDetails(
  plan: PrunePlan | null,
  space: WorktreeSpace | null,
): Record<string, unknown> {
  return {
    ...(plan === null ? {} : { prune: plan }),
    ...(space === null ? {} : { space }),
  };
}
/** Whether a resource is a worktree the kind may plan pruning for. */
function plannable(resource: Resource): boolean {
  return (
    isMapping(resource.details) &&
    resource.details.locked !== true &&
    resource.details.claim === undefined &&
    resource.details.runtime !== "review-base" &&
    resource.details.inventoryFailure === undefined
  );
}

/** The most one run spends checking kept worktrees before pruning them. */
const PRUNE_PLANNING_LIMIT_MS = 20 * 60_000;
/** What the worktrees kind's pruning is configured with. */
export interface RetainedOptions {
  regenerablePaths: readonly string[];
  /** The files `gc.verified_files` covers, relative to each worktree. */
  verified: readonly string[];
  /** The pruning idle guard in days; 0 turns pruning off. */
  idleDays: number;
  processOwned: (resource: Resource) => boolean;
}
/**
 * The worktrees kind's pruning and space accounting for one run: each kept
 * worktree's plan, made at its proof, and the space its walk measured.
 */
export class RetainedPruning {
  private readonly ledger = new SpaceLedger();
  private readonly plans = new Map<
    string,
    { identity: WorktreeIdentity; targets: PruneTarget[] }
  >();
  // Past the limit, later worktrees wait for the next run, which finds
  // nothing left to prune in those already pruned.
  private planningMs = 0;
  private readonly options: RetainedOptions;
  constructor(options: RetainedOptions) {
    this.options = options;
  }
  /** A kept worktree's proof with its pruning plan and measured space; a worktree this run removes whole gets neither. */
  async withRetained(resource: Resource, proof: Proof): Promise<Proof> {
    this.plans.delete(resource.id);
    if (!this.kept(resource, proof)) return proof;
    const targets = retainedForPruning(proof)
      ? targetsInDetails(proof.details, this.options.verified)
      : [];
    const keptBy = isMapping(proof.details) ? proof.details.keptBy : undefined;
    const plan =
      targets.length === 0
        ? null
        : typeof keptBy === "string"
          ? { targets, protected: keptBy }
          : await this.plan(resource.id, targets);
    const eligible = plan !== null && plan.protected === undefined;
    const space = this.ledger.measure(
      resource.id,
      eligible ? targets.map((target) => target.path) : [],
    );
    const added = retainedDetails(plan, space);
    if (Object.keys(added).length === 0) return proof;
    return {
      ...proof,
      details: { ...(isMapping(proof.details) ? proof.details : {}), ...added },
    };
  }
  /** Prune what the worktree's plan named, once fresh evidence agrees; null without a plan. */
  async tidy(resource: Resource): Promise<Tidied | null> {
    const plan = this.plans.get(resource.id);
    this.plans.delete(resource.id);
    if (plan === undefined) return null;
    const pruned = await pruneRetained(resource.id, plan, {
      regenerablePaths: this.options.regenerablePaths,
      processOwned: this.options.processOwned(resource),
      guardMs: this.guardMs(),
      verified: this.options.verified,
    });
    return {
      details: { pruned },
      ...(pruned.outcome === "failed" ? { failure: pruned.reason } : {}),
    };
  }
  summary(): RetainedSpace | undefined {
    return this.ledger.summary();
  }
  private guardMs(): number {
    return this.options.idleDays * 86_400_000;
  }
  /** Whether the worktree stays after this run, so its content and space count. */
  private kept(resource: Resource, proof: Proof): boolean {
    if (!plannable(resource) || proof.state === "gone") return false;
    if (proof.state === "dead" && proof.reportOnly === undefined) return false;
    return existsSync(resource.id);
  }
  private async plan(path: string, targets: PruneTarget[]): Promise<PrunePlan> {
    if (this.options.idleDays === 0)
      return { targets, protected: "pruning is off (gc.prune_idle_days: 0)" };
    if (this.planningMs >= PRUNE_PLANNING_LIMIT_MS)
      return {
        targets,
        protected: "this run's pruning time is spent; a later run continues",
      };
    const started = currentMs();
    const ready = await prunable(path, this.guardMs());
    this.planningMs += currentMs() - started;
    if (!ready.ok) return { targets, protected: ready.failure.reason };
    this.plans.set(path, { identity: ready.value, targets });
    return { targets };
  }
}
