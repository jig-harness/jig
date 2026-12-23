/** Inventory is safe without the session opener's lifecycle and lock protocol. */
import { existsSync, realpathSync, rmSync } from "node:fs";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import {
  ORCA_LIST_LIMIT,
  orcaEnvelope,
  orcaFailure,
  orcaResult,
  runOrca,
} from "../../../../../plugin/shared/orca.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { run } from "../../../../../plugin/shared/proc.ts";
import { HOOKS_DIR } from "../../shared/worktree-hooks.ts";
import { basename, dirname, join, normalize } from "node:path";
import { gcGit as git } from "../git.ts";
import {
  localSteps,
  removalUnsettled,
  removeThroughOrca,
  removeWithGit,
} from "../worktree-removal.ts";
import { holderOf } from "./worktree-git.ts";
import {
  type Collected,
  goneClaims,
  isUnreadableClaim,
  onDisk,
  proveUnreadable,
  standingClaims,
  unreadableClaims,
  guardedCollection,
  type GuardedRemoval,
  isGoneClaim,
  inventoryFailureLine,
  isSupersededClaim,
  LAUNCH_VETO,
  proveInventoryFailure,
  proveGone,
  proveSuperseded,
  releaseGone,
  releaseSupersededClaim,
  supersededClaims,
} from "./worktree-guard.ts";
import {
  markingSince,
  type Archived,
  type ArchivePolicy,
  type LegacyPolicy,
} from "../legacy-archive.ts";
import {
  canonicalWorktree,
  orcaLiveness,
  worktreeIdentity,
  worktreePolicy,
  type WorktreeContentPolicy,
  type WorktreeIdentity,
  type WorktreePolicy,
} from "./worktree-proof.ts";
import {
  keepHolds,
  releaseHolds,
  unchangedAndHeld,
  holdableIdentity,
  type HeadHold,
} from "./worktree-head-hold.ts";
import type { CollectionKind, Proof, Resource } from "../types.ts";
import { DEFAULT_REGENERABLE_PATHS } from "../../shared/gc-regenerable-paths.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import { readWorktreeOwner } from "../../shared/process-worktree-owner.ts";
import { exclusiveGcLock } from "../../shared/gc-lock.ts";
import { processWorktreeIdle } from "../process-worktrees.ts";
import { snapshotBaseHooks } from "./worktree-base-hooks.ts";
import {
  managedCheckoutProof,
  ownedCheckoutProof,
  whileOnDisk,
  withOrcaEvidence,
} from "./worktree-owned-proof.ts";
import { shellQuote } from "../../../../../plugin/shared/cli.ts";
import type { VerifiedFiles } from "../../shared/gc-verified-files.ts";
import {
  admitAfterHook,
  withVerificationFailure,
} from "./worktree-removal-admission.ts";
import {
  checkoutExclusions,
  checkoutRoots,
  inactiveWorktree,
  within,
  type CheckoutRoots,
} from "./worktree-roots.ts";
import {
  collectReviewBase,
  isReviewBase,
  REVIEW_BASE,
  reviewBaseProof,
  reviewSessionBases,
} from "./review-base.ts";
import {
  plannable,
  prunable,
  pruneRetained,
  retainedDetails,
  retainedForPruning,
  SpaceLedger,
  targetsInDetails,
  type PrunePlan,
  type PruneTarget,
} from "./worktree-caches.ts";

/** Seconds `orca worktree rm` may take: it deletes the checkout's files. */
const ORCA_REMOVE_TIMEOUT_SEC = 300;
/** The time a removal through Orca may take: the remove hook, the park and the removal. */
const ORCA_REMOVAL_LIMIT_MS = 30 * 60_000;
/**
 * Where Claude Code's agent tool makes a worktree for each isolated subagent,
 * under the clone's primary checkout, and the `runtime` the inventory marks
 * its worktrees with.
 */
const AGENT_TOOL = "agent-tool";
/** Seconds `git worktree remove` may take: it deletes the checkout's files, dependency directories included. */
const GIT_REMOVE_TIMEOUT_SEC = 300;
/** The most one run spends checking kept worktrees before pruning them. */
const PRUNE_PLANNING_LIMIT_MS = 20 * 60_000;

/** A worktree Orca manages: its id, and its path exactly as Orca reports it. */
interface OrcaWorktree {
  id: string;
  path: string;
}
/**
 * The worktrees Orca manages in `repository`, by path as git spells it, with
 * Orca's id and path of each; empty when Orca has no such repository. A list
 * Orca cannot give in full fails the inventory: a checkout it manages must
 * not pass for a plain one.
 */
async function orcaWorktrees(
  command: string,
  repository: string,
): Promise<Outcome<Map<string, OrcaWorktree>>> {
  const done = await runOrca(command, [
    "worktree",
    "list",
    "--repo",
    `path:${repository}`,
    "--limit",
    String(ORCA_LIST_LIMIT),
    "--json",
  ]);
  const envelope = orcaEnvelope(done.stdout);
  if (envelope?.ok === false && envelope.code === "repo_not_found")
    return ok(new Map());
  const result = orcaResult(done);
  if (result === null)
    return failed(
      "orca-unreadable",
      `Orca's worktree list could not be read ${orcaFailure(done)}`,
    );
  if (result.truncated !== false || !Array.isArray(result.worktrees))
    return failed(
      "malformed",
      "Orca's worktree list was incomplete or malformed",
    );
  const managed = new Map<string, OrcaWorktree>();
  for (const row of result.worktrees) {
    if (
      !isMapping(row) ||
      typeof row.id !== "string" ||
      typeof row.path !== "string"
    )
      return failed("malformed", "Malformed Orca worktree record");
    managed.set(canonicalWorktree(row.path), { id: row.id, path: row.path });
  }
  return ok(managed);
}
/** Whether Orca's list `managed` holds the worktree at `path`, as Orca spells it or as git does. */
function listedIn(
  managed: Map<string, OrcaWorktree>,
): (path: string) => boolean {
  const paths = new Set([...managed.values()].map((row) => row.path));
  return (path) => paths.has(path) || managed.has(normalize(path));
}
/**
 * The selected worktrees, each marked with the runtime that manages it, and
 * a line for each claim a collector of `repository` that ended left on a
 * worktree under `roots` that is gone from Orca's list and from the disk, or
 * was made again since: no worktree is listed to settle it with.
 */
async function orcaInventory(
  command: string,
  repository: string,
  selected: { id: string; details: Record<string, unknown> }[],
  roots: string[],
): Promise<Outcome<Resource[]>> {
  const mine = (path: string) =>
    roots.some(
      (root) => within(normalize(path), root) || underRoot(path, root),
    );
  const stale = goneClaims(mine, repository);
  const unlisted = [...unreadableClaims(), ...supersededClaims(mine)];
  if (selected.length === 0 && stale.length === 0)
    return ok([...selected, ...unlisted]);
  const managed = await orcaWorktrees(command, repository);
  if (!managed.ok) {
    // Claims settled without Orca's list are still evaluated, no worktree is
    // offered while its runtime is unknown, and the failure stays on the receipt.
    if (unlisted.length === 0) return managed;
    return ok([inventoryFailureLine(managed.failure.reason), ...unlisted]);
  }
  const listed = listedIn(managed.value);
  // A checkout gone from the disk can still be registered with Git: the claim
  // is then the resource, not the registration.
  const known = new Set(
    selected
      .filter((entry) => onDisk(entry.id))
      .map((entry) => resolvedPath(entry.id)),
  );
  const gone = stale.filter(
    (claim) => !listed(claim.id) && !known.has(resolvedPath(claim.id)),
  );
  const replaced = new Set(gone.map((claim) => resolvedPath(claim.id)));
  const standing = standingClaims(resolvedPath);
  const kept = selected.filter(
    (entry) => !replaced.has(resolvedPath(entry.id)),
  );
  markManaged(kept, managed.value);
  for (const entry of kept) {
    const path = resolvedPath(entry.id);
    if (standing.has(path)) {
      const submitted = standing.get(path);
      entry.details.claim = "standing";
      entry.details.claimNote = `a dead collection's launch guard claim stands on this worktree${submitted ? ` (orca worktree rm was called under it at ${submitted})` : ""} and keeps launches out; it is settled by a collection that removes the worktree, or inspect and remove its admission by hand`;
    }
  }
  return ok([...kept, ...gone, ...unlisted]);
}
/** The path with its nearest existing ancestor resolved, the spelling git and the disk agree on. */
function resolvedPath(path: string): string {
  // Resolve links in filesystem order before collapsing any parent segments.
  let ancestor = path;
  let suffix = "";
  for (;;) {
    try {
      return join(realpathSync.native(ancestor), suffix);
    } catch (error) {
      swallow(error, "the ancestor is gone: the next one up is tried");
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) return normalize(path);
    suffix = join(basename(ancestor), suffix);
    ancestor = parent;
  }
}
/** Whether the claim's `path` lies under `root` once its nearest existing ancestor is resolved. */
function underRoot(path: string, root: string): boolean {
  return within(resolvedPath(path), root);
}
/** Whether the inventory found Orca also listing this process-owned worktree. */
function isDualListed(resource: Resource): boolean {
  return isMapping(resource.details) && resource.details.dualManaged === true;
}
function orcaId(resource: Resource): string | null {
  return isMapping(resource.details) &&
    resource.details.runtime === "orca" &&
    typeof resource.details.orca === "string"
    ? resource.details.orca
    : null;
}
/** The worktree's path exactly as Orca reports it: what its guard key is taken of. */
function orcaPath(resource: Resource): string | null {
  return isMapping(resource.details) &&
    typeof resource.details.orcaPath === "string"
    ? resource.details.orcaPath
    : null;
}
/** The answer with what a hold left appended to its reason, when one did. */
function withKept(collected: Collected, left: string | null): Collected {
  return left === null
    ? collected
    : { ...collected, reason: `${collected.reason}; ${left}` };
}

type HookSnapshot = { hook: string; dir: string } | null;

/** Both removal paths need a holdable head and the base branch's hook. */
async function prepareCollection(
  repository: string,
  declaration: string,
  path: string,
  identity: WorktreeIdentity | undefined,
): Promise<
  { identity: WorktreeIdentity; snapshot: HookSnapshot } | { stop: Collected }
> {
  const holdable = await holdableIdentity(path, identity);
  if ("stop" in holdable) return holdable;
  const snapshot = await snapshotBaseHooks(repository, declaration, path);
  if (!snapshot.ok)
    return { stop: { outcome: "failed", reason: snapshot.failure.reason } };
  return { identity: holdable.identity, snapshot: snapshot.value };
}

/**
 * Collect a worktree Orca manages through Orca: the repository's remove hook
 * inside it, its reflection findings parked, then `orca worktree rm`, so its
 * card, terminals and agent records go with it. Never `git worktree remove`.
 * Its head is held from the final comparison with `identity`, what the
 * runner's final proof saw, through that call.
 */
async function collectThroughOrca(
  command: string,
  resource: Resource,
  orcaWorktree: { id: string; guard: GuardedRemoval },
  repository: string,
  declaration: string,
  legacy: LegacyPolicy | undefined,
  content: WorktreeContentPolicy,
  identity: WorktreeIdentity | undefined,
): Promise<Collected> {
  const { id, guard } = orcaWorktree;
  const { launched } = guard;
  let archived: Archived | null = null;
  const log = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };
  const holds: HeadHold[] = [];
  // Every answer releases the hold, and says so when the release failed.
  const released = (collected: Collected): Collected =>
    withKept(collected, releaseHolds(holds, log));
  const failure = (outcome: { failure: { code: string; reason: string } }) =>
    released({
      outcome: outcome.failure.code === LAUNCH_VETO ? "refused" : "failed",
      reason: outcome.failure.reason,
    });
  let snapshot: HookSnapshot = null;
  try {
    const prepared = await prepareCollection(
      repository,
      declaration,
      resource.id,
      identity,
    );
    if ("stop" in prepared) return prepared.stop;
    snapshot = prepared.snapshot;
    const removed = await removeThroughOrca({
      worktree: resource.id,
      id,
      force: false,
      orca: (args) =>
        run([command, ...args, "--json"], {
          timeoutSec: ORCA_REMOVE_TIMEOUT_SEC,
        }),
      log,
      steps: {
        ...localSteps(currentMs() + ORCA_REMOVAL_LIMIT_MS, log),
        hook: () => prepared.snapshot?.hook ?? null,
        // The hook may run for minutes: Orca can start an agent meanwhile, and
        // the hook can leave a process in the checkout that outlives it.
        admit: (worktree) =>
          admitAfterHook(
            worktree,
            legacy,
            async (final) => {
              const live = await orcaLiveness(command, worktree);
              if (live !== null)
                return failed("live", `kept after the hook: ${live.reason}`);
              // Read after the registry and after gc's admission: a launch the
              // plugin let through meanwhile left its marker first.
              const launch = launched();
              if (launch !== null)
                return failed(LAUNCH_VETO, `kept after the hook: ${launch}`);
              const held = await unheld(worktree);
              if (!held.ok) return held;
              // Last, as on an agent tool's tree: nothing slow follows it.
              return unchangedAndHeld(
                worktree,
                prepared.identity,
                final,
                holds,
              );
            },
            (written) => {
              archived = written;
            },
            content,
          ),
        // The last step before the call: an unanswered call keeps the claim.
        submit: () => guard.submit(),
      },
    });
    guard.settle(removed);
    // An archive written before a step that then failed stays, named in the
    // receipt, and expires with the receipts.
    if (!removed.ok) {
      // Orca may be deleting the worktree still, by this call or by the dead
      // run's whose admission was taken over: the hold stays, as the claim.
      const left =
        removalUnsettled(removed) || guard.unsettled()
          ? keepHolds(holds)
          : null;
      return withVerificationFailure(
        withArchiveOf(withKept(failure(removed), left), archived),
        content,
      );
    }
    return released(
      removalResult(
        { phrase: "through Orca", method: "orca worktree rm" },
        resource,
        removed.value,
        archived,
      ),
    );
  } catch (error) {
    // A step that throws (a platform error, or a defect) fails the removal.
    const failed = withArchiveOf(
      {
        outcome: "failed",
        reason: error instanceof Error ? error.message : String(error),
      },
      archived,
    );
    // A submitted admission, this run's or a dead run's taken over, may still
    // be removing the worktree: the hold stays, as the claim does.
    if (!guard.unsettled()) return released(failed);
    return withKept(failed, keepHolds(holds));
  } finally {
    releaseHolds(holds, log);
    if (snapshot !== null)
      rmSync(snapshot.dir, { recursive: true, force: true });
  }
}
/** The answer for an Orca claim that needs no collection: unreadable, gone or superseded; null for any other. */
function settledClaim(
  resource: Resource,
  repository: string,
): Collected | null {
  if (isUnreadableClaim(resource))
    return {
      outcome: "refused",
      reason: "kept: an admission gc cannot read is for a person to inspect",
    };
  if (isGoneClaim(resource)) return releaseGone(resource, repository);
  if (isSupersededClaim(resource)) return releaseSupersededClaim(resource);
  return null;
}
/**
 * A process-owned worktree is collected only while its owner is idle and,
 * when Orca also lists it, while Orca's registry shows no agent or live
 * terminal in it: neither runtime's evidence stands in for the other's.
 */
async function checkProcessOwner(
  resource: Resource,
  repository: string,
  final: WorktreeIdentity,
  orca: string | undefined,
): Promise<Outcome<void>> {
  const idle = await processWorktreeIdle(repository, final);
  if (!idle.ok) return idle;
  if (orca === undefined) return ok(undefined);
  const managed = await orcaWorktrees(orca, repository);
  if (!managed.ok) return managed;
  if (!managed.value.has(canonicalWorktree(resource.id))) return ok(undefined);
  const registry = await orcaLiveness(orca, resource.id, true);
  if (registry === null) return ok(undefined);
  return failed(
    registry.state === "live" ? "live" : "orca-unreadable",
    `kept: ${registry.reason}`,
  );
}
/** Kept when a process holds the worktree, or holders could not be read. */
async function unheld(worktree: string): Promise<Outcome<undefined, string>> {
  const holders = await holderOf(worktree);
  if (holders.held === false) return ok(undefined);
  return failed(
    "held",
    holders.held === null
      ? `kept after the hook: holders could not be read: ${holders.unknown}`
      : "kept after the hook: a process holds the worktree",
  );
}
/**
 * Collect a worktree through Git: the base branch's remove hook inside
 * it, its reflection findings parked, then `git worktree remove` without
 * `--force`, so git itself refuses a checkout that gained changes.
 */
async function collectGitWorktree(
  resource: Resource,
  repository: string,
  declaration: string,
  legacy: LegacyPolicy | undefined,
  identity: WorktreeIdentity | undefined,
  content: WorktreeContentPolicy,
  checkOwner?: () => Promise<Outcome<void>>,
): Promise<Collected> {
  let archived: Archived | null = null;
  const log = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };
  // The head held from the final comparison through the removal.
  const holds: HeadHold[] = [];
  // Every answer once the hold may be taken releases it, and says so when
  // the release failed, since the lock then keeps git from moving the head.
  const withArchive = (collected: Collected): Collected =>
    withKept(withArchiveOf(collected, archived), releaseHolds(holds, log));
  let snapshot: HookSnapshot = null;
  try {
    const prepared = await prepareCollection(
      repository,
      declaration,
      resource.id,
      identity,
    );
    if ("stop" in prepared) return prepared.stop;
    snapshot = prepared.snapshot;
    const removed = await removeWithGit({
      worktree: resource.id,
      log,
      steps: {
        ...localSteps(currentMs() + ORCA_REMOVAL_LIMIT_MS, log),
        hook: () => prepared.snapshot?.hook ?? null,
        // The hook and the park may run for minutes, a subagent can commit
        // meanwhile, and the hook can leave a process that outlives it.
        admit: (worktree) =>
          admitAfterHook(
            worktree,
            legacy,
            // The holder read can take half a minute, so the identity
            // comparison goes last: nothing slow stands between it and removal.
            async (final) => {
              const owner = await checkOwner?.();
              if (owner !== undefined && !owner.ok) return owner;
              const held = await unheld(worktree);
              if (!held.ok) return held;
              return unchangedAndHeld(
                worktree,
                prepared.identity,
                final,
                holds,
              );
            },
            (written) => {
              archived = written;
            },
            content,
            isProcessOwned(resource),
          ),
      },
      remove: (worktree) => gitRemove(repository, worktree),
    });
    if (!removed.ok)
      return withVerificationFailure(
        withArchive({ outcome: "failed", reason: removed.failure.reason }),
        content,
      );
    return withArchive(
      removalResult(
        { phrase: "with git", method: "git worktree remove" },
        resource,
        removed.value,
        archived,
      ),
    );
  } catch (error) {
    // A step that throws (a platform error, or a defect) fails the removal;
    // its stack goes to the log, since the receipt keeps the message only.
    log(
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    return withArchive({
      outcome: "failed",
      reason: error instanceof Error ? error.message : String(error),
    });
  } finally {
    releaseHolds(holds, log);
    if (snapshot !== null)
      rmSync(snapshot.dir, { recursive: true, force: true });
  }
}
/** `collected` naming the archive written before removal, when there is one. */
function withArchiveOf(
  collected: Collected,
  archived: Archived | null,
): Collected {
  if (archived === null) return collected;
  return {
    ...collected,
    details: {
      ...(isMapping(collected.details) ? collected.details : {}),
      archive: archived,
    },
  };
}
/** The `collected` answer for a removal that took place. */
function removalResult(
  how: { phrase: string; method: string },
  resource: Resource,
  removed: { hook: string | null },
  archived: Archived | null,
): Collected {
  return {
    outcome: "collected",
    reason: `removed ${how.phrase}: ${removed.hook === null ? `no ${HOOKS_DIR}/remove` : `ran ${HOOKS_DIR}/remove`}, parked reflection findings,${archiveNote(archived)} ${how.method}`,
    details: {
      ...(isMapping(resource.details) ? resource.details : {}),
      hook: removed.hook,
      parked: true,
      ...(archived === null ? {} : { archive: archived }),
    },
  };
}
/**
 * `git worktree remove` without `--force`, under its own deadline: it deletes
 * the checkout's files, dependency directories included.
 */
async function gitRemove(
  repository: string,
  worktree: string,
): Promise<Outcome<undefined>> {
  const done = await git(
    repository,
    ["worktree", "remove", worktree],
    GIT_REMOVE_TIMEOUT_SEC,
  );
  return done.ok
    ? ok(undefined)
    : failed(
        "git-refused",
        `${done.failure.reason}; a removal cut short leaves the tree partly deleted: inspect it, then run git worktree remove --force on it`,
      );
}
function isProcessOwned(resource: Resource): boolean {
  return isMapping(resource.details) && resource.details.runtime === "process";
}

/** Whether the inventory found the worktree in the agent tool's directory. */
function isAgentTool(resource: Resource): boolean {
  return isMapping(resource.details) && resource.details.runtime === AGENT_TOOL;
}
/**
 * What a kept agent tool's worktree on a branch adds to its reason: the
 * branch it holds, which no other worktree can then check out (a workspace
 * manager makes a `<branch>-2` one instead), and the command that releases it
 * while keeping every file and commit.
 */
async function heldBranch(path: string): Promise<string | null> {
  const name = await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!name.ok)
    return `the branch it holds could not be read (${name.failure.reason})`;
  if (name.value === "HEAD" || name.value === "") return null;
  return `it holds branch ${name.value}; \`git -C ${shellQuote(path)} switch --detach\` releases the branch and keeps the worktree as it is`;
}
/** A kept agent tool's worktree's proof, with the branch it holds named. */
async function withHeldBranch(
  resource: Resource,
  proof: Proof,
): Promise<Proof> {
  if (!isAgentTool(resource) || proof.state === "dead") return proof;
  const held = await heldBranch(resource.id);
  return held === null
    ? proof
    : { ...proof, reason: `${proof.reason}; ${held}` };
}
/** What the receipt's reason says of an archive written before removal. */
function archiveNote(archived: Archived | null): string {
  return archived === null
    ? ""
    : ` archived ${archived.paths.length} ignored path(s), ${archived.bytes} bytes, to ${archived.path},`;
}
/**
 * The archive policy with the instant marking began on this host, read once
 * per run; undefined, so nothing is archived, without a policy or when the
 * instant cannot be read or recorded.
 */
function legacyPolicy(
  archive: ArchivePolicy | undefined,
): () => LegacyPolicy | undefined {
  let read: { value: LegacyPolicy | undefined } | undefined;
  return () => {
    if (read === undefined) {
      // Stamped even while archiving is off, so enabling it later does not
      // date the worktrees made meanwhile as older than marking.
      const since =
        archive === undefined ? undefined : markingSince(archive.root);
      read = {
        value:
          archive !== undefined && archive.maxBytes > 0 && since?.ok
            ? { ...archive, since: since.value }
            : undefined,
      };
    }
    return read.value;
  };
}
/** A worktree as the inventory lists it, before any proof. */
type Listed = { id: string; details: Record<string, unknown> };
/**
 * The linked worktrees in a declared root, and those in the agent tool's
 * directory or the process opener's, marked with their `runtime`. Both are
 * derived, not declared: they sit in the primary checkout git lists first
 * (or beside this clone), whatever roots the clone declares.
 */
function selectWorktrees(
  entries: Listed[],
  roots: CheckoutRoots,
  reviewBases: ReadonlySet<string>,
): Listed[] {
  return entries.slice(1).filter((entry) => {
    if (reviewBases.has(entry.id)) {
      entry.details.runtime = REVIEW_BASE;
      return true;
    }
    if (within(canonicalWorktree(entry.id), roots.process)) {
      entry.details.runtime = "process";
      return true;
    }
    if (within(entry.id, roots.agent)) {
      entry.details.runtime = AGENT_TOOL;
      return true;
    }
    return roots.declared.some((root) => within(entry.id, root));
  });
}
/** Mark each worktree Orca manages `runtime: orca`, with its id and path; the rest `none`, an agent tool's left as it is. */
function markManaged(
  selected: Listed[],
  managed: Map<string, OrcaWorktree>,
): void {
  for (const entry of selected) {
    const row = managed.get(canonicalWorktree(entry.id));
    if (entry.details.runtime === "process") {
      if (row !== undefined) entry.details.dualManaged = true;
      continue;
    }
    if (entry.details.runtime === REVIEW_BASE) continue;
    if (row === undefined) {
      if (entry.details.runtime !== AGENT_TOOL) entry.details.runtime = "none";
      continue;
    }
    entry.details.runtime = "orca";
    entry.details.orca = row.id;
    entry.details.orcaPath = row.path;
  }
}
/** The proof of a claim resource (an admission with no worktree to prove), or null for a worktree. */
function proveClaim(
  orca: string,
  resource: Resource,
  repository: string,
): Proof | Promise<Proof> | null {
  if (isUnreadableClaim(resource)) return proveUnreadable(resource);
  if (isSupersededClaim(resource)) return proveSuperseded();
  if (!isGoneClaim(resource)) return null;
  return proveGone(resource, async () => {
    const managed = await orcaWorktrees(orca, repository);
    return managed.ok ? ok(listedIn(managed.value)) : managed;
  });
}
/** The proof that needs no policy: a claim resource, or a locked worktree; null otherwise. */
function proveEarly(
  orca: string | undefined,
  resource: Resource,
  repository: string,
): Proof | Promise<Proof> | null {
  const incomplete = proveInventoryFailure(resource);
  if (incomplete !== null) return incomplete;
  const claim =
    orca === undefined ? null : proveClaim(orca, resource, repository);
  if (claim !== null) return claim;
  if (!isMapping(resource.details) || resource.details.locked !== true)
    return null;
  return withHeldBranch(resource, {
    state: "live",
    reason: "worktree is locked",
  });
}
export function worktreesKind(
  repository: string,
  roots: string[],
  declaration: string,
  idleDays = 7,
  policy?: WorktreePolicy,
  orca?: string,
  archive?: ArchivePolicy,
  regenerablePaths: readonly string[] = DEFAULT_REGENERABLE_PATHS,
  verifiedFiles?: VerifiedFiles,
  verifierRoots: readonly string[] = [],
  inactiveRoots: readonly string[] = [],
  pruneIdleDays: number = idleDays,
): CollectionKind {
  const legacy = legacyPolicy(archive);
  // Kept worktrees' space across this run, and the pruning each may take.
  const ledger = new SpaceLedger();
  const plans = new Map<
    string,
    { identity: WorktreeIdentity; targets: PruneTarget[] }
  >();
  const pruneGuardMs = pruneIdleDays * 86_400_000;
  // The time this run spends planning pruning; past the limit, later
  // worktrees wait for the next run, which skips those already pruned.
  let planningMs = 0;
  const verifiedPaths = [...(verifiedFiles?.keys() ?? [])];
  /**
   * A kept worktree's proof with its pruning plan and measured space. A
   * worktree this run removes whole gets neither.
   */
  const withRetained = async (
    resource: Resource,
    proof: Proof,
  ): Promise<Proof> => {
    plans.delete(resource.id);
    if (!plannable(resource) || proof.state === "gone") return proof;
    if (proof.state === "dead" && proof.reportOnly === undefined) return proof;
    if (!existsSync(resource.id)) return proof;
    const targets = retainedForPruning(proof)
      ? targetsInDetails(proof.details, verifiedPaths)
      : [];
    let plan: PrunePlan | null = null;
    if (targets.length > 0 && pruneIdleDays === 0)
      plan = { targets, protected: "pruning is off (gc.prune_idle_days: 0)" };
    else if (targets.length > 0 && planningMs >= PRUNE_PLANNING_LIMIT_MS)
      plan = {
        targets,
        protected: "this run's pruning time is spent; a later run continues",
      };
    else if (targets.length > 0) {
      const started = currentMs();
      const ready = await prunable(resource.id, pruneGuardMs);
      planningMs += currentMs() - started;
      if (ready.ok) {
        plans.set(resource.id, { identity: ready.value, targets });
        plan = { targets };
      } else plan = { targets, protected: ready.failure.reason };
    }
    const space = ledger.measure(
      resource.id,
      plan !== null && plan.protected === undefined
        ? targets.map((target) => target.path)
        : [],
    );
    const added = retainedDetails(plan, space);
    if (Object.keys(added).length === 0) return proof;
    return {
      ...proof,
      details: { ...(isMapping(proof.details) ? proof.details : {}), ...added },
    };
  };
  // What each agent tool or Orca tree's latest proof saw, for its collection.
  const proved = new Map<
    string,
    { identity: WorktreeIdentity; content: WorktreeContentPolicy }
  >();
  // Every path this inventory found a checkout in, for verifier exclusion.
  let excludedRoots: string[] = [];
  const early = (resource: Resource) => proveEarly(orca, resource, repository);
  const inactive = (resource: Resource) =>
    inactiveWorktree(resource, inactiveRoots);
  const checkInactive = async (
    resource: Resource,
    identity: WorktreeIdentity,
  ) => {
    const owner = readWorktreeOwner(identity.admin);
    if (!inactive(resource) || !owner.ok || owner.value !== null)
      return failed(
        "ownership-changed",
        "kept: inactive root or worktree ownership changed",
      );
    // A previous Orca removal may still be in flight after Orca is disabled.
    if (standingClaims(resolvedPath).has(resolvedPath(resource.id)))
      return failed(
        "orca-removal-pending",
        "kept: an Orca removal claim still stands",
      );
    if (orca === undefined) return ok(undefined);
    const listed = await orcaWorktrees(orca, repository);
    if (!listed.ok) return listed;
    return listedIn(listed.value)(resource.id)
      ? failed("orca-managed", "kept: Orca now lists the worktree")
      : ok(undefined);
  };
  const collectLocal = async (
    resource: Resource,
    final: WorktreeIdentity | undefined,
    content: WorktreeContentPolicy,
  ): Promise<Collected | null> => {
    const processOwned = isProcessOwned(resource);
    const inactiveRoot = final !== undefined && inactive(resource);
    if (!processOwned && !inactiveRoot && !isAgentTool(resource)) return null;
    let checkOwner: (() => Promise<Outcome<void>>) | undefined;
    if (inactiveRoot) {
      checkOwner = () => checkInactive(resource, final);
      const ready = await checkOwner();
      if (!ready.ok)
        return { outcome: "refused", reason: ready.failure.reason };
    } else if (processOwned && final !== undefined) {
      checkOwner = () => checkProcessOwner(resource, repository, final, orca);
    }
    return collectGitWorktree(
      resource,
      repository,
      declaration,
      // An inactive root keeps every undeclared ignored file: no archive.
      inactiveRoot ? undefined : legacy(),
      final,
      content,
      checkOwner,
    );
  };
  const proveWorktree = whileOnDisk(early, async (resource) => {
    if (isReviewBase(resource)) return reviewBaseProof(resource, repository);
    const resolved =
      policy === undefined ? await worktreePolicy(repository) : ok(policy);
    if (!resolved.ok)
      return { state: "unverified", reason: resolved.failure.reason };
    const previous = proved.get(resource.id)?.content.verifiedFiles?.evidence;
    const content: WorktreeContentPolicy = {
      regenerablePaths,
      verifiedFiles: verifiedFiles?.size
        ? {
            rules: verifiedFiles,
            // The machine names the installation roots; a checkout root,
            // declared or discovered, never holds a trusted verifier.
            roots: { trusted: verifierRoots, excluded: excludedRoots },
            evidence: previous,
          }
        : undefined,
    };
    // An inactive root's undeclared ignored content keeps the worktree:
    // the one-time archive covers only openers that marked their files.
    const proving = {
      ...resolved.value,
      ...content,
      legacy: inactive(resource) ? undefined : legacy(),
    };
    const managed = orca !== undefined && orcaId(resource) !== null;
    proved.delete(resource.id);
    const result =
      orca !== undefined && managed
        ? await managedCheckoutProof(resource.id, proving, idleDays, orca)
        : await ownedCheckoutProof(
            resource.id,
            repository,
            proving,
            idleDays,
            isAgentTool(resource),
            isProcessOwned(resource),
            inactive(resource),
          );
    if (!result.ok)
      return { state: "unverified", reason: result.failure.reason };
    const settled = await withOrcaEvidence(
      resource.id,
      orca,
      isDualListed(resource),
      result.value,
    );
    if (settled.identity !== null)
      proved.set(resource.id, { identity: settled.identity, content });
    return withHeldBranch(resource, settled.proof);
  });
  return {
    name: "worktrees",
    repository,
    declaration,
    inventory: async () => {
      // The marking boundary is this run's, whether or not a worktree reaches proof.
      legacy();
      const output = await git(repository, [
        "worktree",
        "list",
        "--porcelain",
        "-z",
      ]);
      if (!output.ok) return output;
      const entries: Listed[] = [];
      for (const block of output.value.split("\0\0").filter(Boolean)) {
        const fields = block.split("\0");
        const path = fields.find((field) => field.startsWith("worktree "));
        if (!path) return failed("malformed", "Malformed Git worktree record");
        entries.push({
          // Native separators: Git for Windows prints forward slashes.
          id: normalize(path.slice(9)),
          details: {
            locked: fields.some(
              (field) => field === "locked" || field.startsWith("locked "),
            ),
          },
        });
      }
      if (entries.length === 0)
        return failed(
          "malformed",
          "Git worktree inventory was empty or malformed",
        );
      const checkout = checkoutRoots(
        entries[0]?.id ?? repository,
        roots,
        repository,
      );
      const reviewBases = await reviewSessionBases(
        entries.map((entry) => entry.id),
        repository,
      );
      if (!reviewBases.ok) return reviewBases;
      const selected = selectWorktrees(entries, checkout, reviewBases.value);
      // The declared roots, the primary checkout and both derived roots, and
      // every worktree Git returned, selected or not: a verifier inside any
      // checkout is checkout content, not machine policy, and a linked
      // checkout outside the declared roots still changes independently.
      excludedRoots = checkoutExclusions(
        checkout,
        entries.map((entry) => entry.id),
      );
      for (const entry of selected) {
        const identity = await worktreeIdentity(entry.id);
        if (!identity.ok) continue;
        const owner = readWorktreeOwner(identity.value.admin);
        if (!owner.ok || owner.value !== null)
          entry.details.runtime = "process";
      }
      if (orca === undefined) return ok(selected);
      return orcaInventory(orca, repository, selected, [
        ...checkout.declared,
        checkout.agent,
      ]);
    },
    prove: async (resource) =>
      withRetained(resource, await proveWorktree(resource)),
    tidy: async (resource) => {
      const plan = plans.get(resource.id);
      plans.delete(resource.id);
      if (plan === undefined) return null;
      const pruned = await pruneRetained(
        resource.id,
        plan,
        { regenerablePaths },
        isProcessOwned(resource),
        pruneGuardMs,
        verifiedPaths,
      );
      return {
        details: { pruned },
        ...(pruned.outcome === "failed" ? { failure: pruned.reason } : {}),
      };
    },
    summary: () => ledger.summary(),
    collect: async (resource) => {
      const settled =
        orca === undefined ? null : settledClaim(resource, repository);
      if (settled !== null) return settled;
      // What the tree's latest proof saw, taken once.
      const proof = proved.get(resource.id);
      const final = proof?.identity;
      const content = proof?.content ?? { regenerablePaths };
      proved.delete(resource.id);
      if (isReviewBase(resource))
        return collectReviewBase(resource, repository, gitRemove);
      const local = await collectLocal(resource, final, content);
      if (local !== null) return local;
      const id = orcaId(resource);
      if (orca !== undefined && id !== null)
        return guardedCollection(
          resource,
          orcaPath(resource),
          repository,
          (guard) =>
            collectThroughOrca(
              orca,
              resource,
              { id, guard },
              repository,
              declaration,
              legacy(),
              content,
              final,
            ),
        );
      return {
        outcome: "refused",
        reason: "uncoordinated worktrees are report-only",
      };
    },
    describe: (resource) =>
      proveInventoryFailure(resource) ? "inventory" : resource.id,
    exclusive: (body) => exclusiveGcLock("worktrees", body),
  };
}
