/** Re-read local identity; preserve unknown evidence and the session-lock veto. */
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, normalize, resolve } from "node:path";
import {
  layeredConfig,
  remoteName,
} from "../../../../../plugin/shared/consumer.ts";
import {
  readDrivenTree,
  type DrivenTree,
} from "../../../../../plugin/shared/driven-tree.ts";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import {
  CHANGES_STATUS_ARGS,
  GIT_OPERATION_MARKERS,
  hidesIndexChanges,
} from "../../shared/idle-holder.ts";
import {
  ORCA_LIST_LIMIT,
  orcaFailure,
  orcaResult,
  runOrca,
} from "../../../../../plugin/shared/orca.ts";
import { gcGit as git, type GitOutcome } from "../git.ts";
import type { Proof } from "../types.ts";
import { guardLabel } from "./worktree-guard.ts";
import {
  classifyWorktree,
  historyVeto,
  localWorktreeVeto,
  namedPaths,
  type WorktreeEvidence,
  type WorktreeRequest,
} from "./worktree-evidence.ts";
import {
  classifyIgnored,
  retainedContextPath,
  type IgnoredContent,
} from "./worktree-ignored.ts";
import {
  archiveIgnored,
  measure,
  worktreeCreatedAt,
  type Archived,
  type LegacyPolicy,
} from "../legacy-archive.ts";

export { classifyIgnored };
import {
  aheadOfBase,
  ancestry,
  localOnlyCommits,
  holderOf,
  requestByNumber,
  requests,
  requestsForCommit,
  verifiedWorktreeActivity,
} from "./worktree-git.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import type { VerifiedFiles } from "../../shared/gc-verified-files.ts";
import {
  inspectVerifiedFiles,
  reconcileVerifiedFiles,
  type VerificationResult,
  type VerifiedFileEvidence,
  type VerifierRoots,
} from "./worktree-verified.ts";

export interface WorktreeContentPolicy {
  regenerablePaths?: readonly string[] | undefined;
  verifiedFiles?:
    | {
        rules: VerifiedFiles;
        roots: VerifierRoots;
        evidence?: VerifiedFileEvidence | undefined;
        changed?: VerificationResult;
      }
    | undefined;
}

export interface WorktreePolicy extends WorktreeContentPolicy {
  remote: string;
  base: string;
  /** Where a worktree older than marking may have its unmarked ignored content archived; absent, none is. */
  legacy?: LegacyPolicy | undefined;
}
/**
 * The remote and integration branch a branched worktree's evidence is read
 * against: `repository.remote` (`remoteName`, else `origin`) and
 * `repository.base_branch`, else that remote's `HEAD`.
 */
export async function worktreePolicy(
  root: string,
): Promise<Outcome<WorktreePolicy>> {
  const remote = worktreeRemote(root);
  if (!remote.ok) return remote;
  let config: Record<string, unknown>;
  try {
    config = layeredConfig(root).values;
  } catch (error) {
    return failed("unreadable", message(error), error);
  }
  const repository = isMapping(config.repository) ? config.repository : {};
  if (typeof repository.base_branch === "string")
    return ok({ remote: remote.value, base: repository.base_branch });
  const base = await remoteHeadBranch(root, remote.value);
  return base.ok ? ok({ remote: remote.value, base: base.value }) : base;
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
/** `repository.remote` (`remoteName`, else `origin`), or why it cannot be read. */
export function worktreeRemote(root: string): Outcome<string, "unreadable"> {
  try {
    return ok(remoteName(root));
  } catch (error) {
    return failed("unreadable", message(error), error);
  }
}
/** The branch `remote`'s `HEAD` points at. */
export async function remoteHeadBranch(
  root: string,
  remote: string,
): Promise<GitOutcome<string>> {
  const prefix = `refs/remotes/${remote}/`;
  const head = await git(root, ["symbolic-ref", `${prefix}HEAD`]);
  return head.ok ? ok(head.value.replace(prefix, "")) : head;
}
async function operation(admin: string): Promise<string | null> {
  for (const name of GIT_OPERATION_MARKERS) {
    try {
      lstatSync(resolve(admin, name));
      return name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return null;
}
async function mergedHeadCoverage(
  root: string,
  head: string,
  prs: WorktreeRequest[],
): Promise<boolean | null> {
  let unknown = false;
  for (const pr of prs.filter((entry) => entry.state === "MERGED")) {
    const covered = await ancestry(root, head, pr.head);
    if (covered === true) return true;
    if (covered === null) unknown = true;
  }
  return unknown ? null : false;
}
/**
 * Whether a detached tree's record still names the work its head holds.
 * Descent from the attached commit does not tell the pull request's commits
 * from a stacked pull request's, whose head descends from it too: a head some
 * remote-tracking branch holds is that branch's work unless the record's own
 * branch is among them, or the pull request's head contains it. The own
 * branch is not required, since a merged pull request's is often deleted.
 */
async function describesHead(
  path: string,
  record: DrivenTree,
  prs: WorktreeRequest[],
): Promise<Outcome<boolean>> {
  const listed = await git(path, [
    "for-each-ref",
    "--contains",
    "HEAD",
    "--format=%(refname)",
    "refs/remotes",
  ]);
  if (!listed.ok) return listed;
  const holders = listed.value.split("\n").filter((ref) => ref !== "");
  if (
    holders.length === 0 ||
    holders.includes(`refs/remotes/${record.remote}/${record.branch}`)
  )
    return ok(true);
  let unknown = false;
  for (const pr of prs) {
    const contains = await ancestry(path, "HEAD", pr.head);
    if (contains === true) return ok(true);
    if (contains === null) unknown = true;
  }
  return unknown ? untold() : ok(false);
}
/** Git could not say whether one commit descends from another. */
function untold(): {
  ok: false;
  failure: { code: "unverifiable"; reason: string };
} {
  return failed(
    "unverifiable",
    "Could not tell whether the drive's tree record still describes HEAD",
  );
}
/**
 * The recorded pull request of a detached tree, or null when the head has
 * moved on to another branch's work since the attach: the record then names
 * a pull request the head no longer belongs to.
 */
async function drivenRequests(
  path: string,
  record: DrivenTree,
): Promise<Outcome<WorktreeRequest[] | null>> {
  const prs = await requestByNumber(path, record.remote, record.pr);
  if (!prs.ok) return prs;
  const describes = await describesHead(path, record, prs.value);
  if (!describes.ok) return describes;
  return ok(describes.value ? prs.value : null);
}
/**
 * How a detached tree's pull requests were found, for its reason: the
 * drive's record that names one, or the forge's pull requests for the
 * commit at HEAD.
 */
export function detachedSource(
  found: WorktreeRequest[],
  record: DrivenTree | null,
): string {
  if (record && found.length > 0)
    return `HEAD is detached; pull request #${record.pr} is named by the drive's tree record`;
  if (record)
    return `HEAD is detached; the drive's tree record names pull request #${record.pr}, which counts as no pull request holding its commit`;
  const numbers = found.map((pr) => `#${pr.number ?? "?"}`);
  if (numbers.length === 0)
    return "HEAD is detached; the forge lists no pull request holding its commit";
  const which = numbers.length === 1 ? "pull request" : "pull requests";
  return `HEAD is detached; the forge lists ${which} ${numbers.join(", ")} as holding its commit`;
}
/**
 * The pull requests a worktree is judged by and, for a detached tree, how
 * they were found. A branch lists its own; a detached tree takes its drive
 * record's while that record describes the head (`attachedDrive`,
 * `describesHead`), and otherwise the forge's pull requests for its commit,
 * so a record left behind never names the pull request of work the head
 * moved on from.
 */
async function treeRequests(
  path: string,
  policy: WorktreePolicy,
  identity: WorktreeIdentity,
): Promise<Outcome<{ found: WorktreeRequest[]; source: string | null }>> {
  if (identity.name !== "HEAD") {
    const found = await requests(path, policy.remote, identity.name);
    return found.ok ? ok({ found: found.value, source: null }) : found;
  }
  const attached = await attachedDrive(path, identity);
  if (!attached.ok) return attached;
  const record = attached.value;
  const recorded = record ? await drivenRequests(path, record) : ok(null);
  if (!recorded.ok) return recorded;
  if (recorded.value !== null)
    return ok({
      found: recorded.value,
      source: detachedSource(recorded.value, record),
    });
  const found = await requestsForCommit(path, policy.remote, identity.head);
  if (!found.ok) return found;
  return ok({ found: found.value, source: detachedSource(found.value, null) });
}
/** A path as git spells a worktree: links resolved, where the path exists. */
export function canonicalWorktree(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return normalize(path);
    throw error;
  }
}
/**
 * Orca's own liveness evidence for a worktree it manages, from its registry
 * (`orca worktree ps --json`): an agent Orca reports in any state but done
 * (working, or waiting on a person) keeps the worktree, whatever git says.
 * A registry that cannot be read, is cut short, or does not list the worktree
 * proves nothing, so collection is refused. Null when Orca reports no agent
 * still at work in it. With `terminals`, a live terminal, or one whose agents
 * Orca cannot report, keeps the worktree too, and so does a row that does not
 * count them: a process-owned worktree Orca also lists has no session
 * admission to stand in for a terminal, so Orca's own count is the evidence.
 */
export async function orcaLiveness(
  command: string,
  path: string,
  terminals = false,
): Promise<Proof | null> {
  const unread = (why: string): Proof => ({
    state: "unverified",
    reason: `Orca's registry (orca worktree ps) ${why}`,
  });
  const done = await runOrca(command, [
    "worktree",
    "ps",
    "--limit",
    String(ORCA_LIST_LIMIT),
    "--json",
  ]);
  const result = orcaResult(done);
  if (result === null) return unread(`could not be read ${orcaFailure(done)}`);
  if (result.truncated !== false || !Array.isArray(result.worktrees))
    return unread("answered an incomplete list");
  if (terminals && !coversEveryHost(result))
    return unread("does not cover every host");
  const own = canonicalWorktree(path);
  // Every row for the path counts: a second row must not hide an agent the first omits.
  const rows = result.worktrees.filter(
    (entry: unknown) =>
      isMapping(entry) &&
      typeof entry.path === "string" &&
      canonicalWorktree(entry.path) === own,
  );
  if (rows.length > 1) return unread("lists the worktree more than once");
  const row = rows[0];
  if (!isMapping(row)) return unread("does not list the worktree");
  if (!Array.isArray(row.agents)) return unread("lists no agents for it");
  for (const agent of row.agents) {
    if (!isMapping(agent) || typeof agent.state !== "string")
      return unread("lists an agent without a state");
    if (agent.state !== "done")
      return {
        state: "live",
        reason: `Orca's registry reports an agent ${agent.state} in the worktree`,
      };
  }
  return terminals ? terminalLiveness(row, unread) : null;
}
/** A host id Orca named: a non-empty string. */
function isHostId(value: unknown): boolean {
  return typeof value === "string" && value !== "";
}
/** Whether `hostScope` names at least one host, every one well formed, and omits none. */
function coversEveryHost(result: Record<string, unknown>): boolean {
  const scope = result.hostScope;
  return (
    isMapping(scope) &&
    Array.isArray(scope.hostIds) &&
    scope.hostIds.length > 0 &&
    scope.hostIds.every(isHostId) &&
    Array.isArray(scope.omittedHostIds) &&
    scope.omittedHostIds.length === 0
  );
}
/** What the row's terminal counts say: live, unreadable, or null when it shows none. */
function terminalLiveness(
  row: Record<string, unknown>,
  unread: (why: string) => Proof,
): Proof | null {
  const live = row.liveTerminalCount;
  const unreadable = row.unverifiableTerminalCount;
  if (!isCount(live) || !isCount(unreadable))
    return unread("lists no terminal counts for it");
  if (live > 0)
    return {
      state: "live",
      reason: `Orca's registry reports ${live} live terminal(s) in the worktree`,
    };
  return unreadable > 0
    ? unread(`lists ${unreadable} terminal(s) whose agents it cannot report`)
    : null;
}
/** A terminal count Orca's registry gave: a whole number, never negative. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
/** The runtime that manages a worktree, when one does: Orca, by its command. */
export interface WorktreeRuntime {
  orca: string;
}
/**
 * The proof of a worktree a runtime manages. The runtime's registry is read
 * first: an agent at work there is the most direct evidence the worktree is
 * in use, and it is read again on every proof, the final one before removal
 * included. Its showing no agent stands in for session admission. The proof
 * says whether Jig's plugin for Orca guards launches now (`details.guard`),
 * so a report says whether its collection would be guarded.
 */
export async function runtimeWorktreeProof(
  path: string,
  policy: WorktreePolicy,
  idleDays: number,
  runtime: WorktreeRuntime,
): Promise<Outcome<Proof>> {
  if (!lstatSync(path).isDirectory())
    return ok({ state: "finding", reason: "worktree root is not a directory" });
  const registry = await orcaLiveness(runtime.orca, path);
  const proved =
    registry === null
      ? await worktreeProof(path, policy, idleDays, true)
      : ok(registry);
  if (!proved.ok) return proved;
  const proof = proved.value;
  const guard = guardLabel();
  return ok({
    ...proof,
    reason: `${proof.reason}; ${guard.reason}`,
    details: {
      ...(isMapping(proof.details) ? proof.details : {}),
      guard: guard.label,
    },
  });
}
/** What names a worktree: its branch (`HEAD` when detached), its commit and its Git directory. */
export interface WorktreeIdentity {
  name: string;
  head: string;
  admin: string;
}
export async function worktreeIdentity(
  path: string,
): Promise<Outcome<WorktreeIdentity>> {
  const name = await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!name.ok) return name;
  const head = await git(path, ["rev-parse", "HEAD"]);
  if (!head.ok) return head;
  const dir = await git(path, ["rev-parse", "--git-dir"]);
  if (!dir.ok) return dir;
  const admin = isAbsolute(dir.value) ? dir.value : resolve(path, dir.value);
  return ok({ name: name.value, head: head.value, admin });
}
/**
 * The drive record of a detached tree, while its head still descends from
 * the commit the drive attached; null when there is none or the head left
 * it, and a failure when git cannot tell. Unlike the drive's readers, no
 * remote branch is required: a merged pull request's branch is often
 * deleted, and that is when the tree is reported.
 */
async function attachedDrive(
  path: string,
  identity: WorktreeIdentity,
): Promise<Outcome<DrivenTree | null>> {
  const record = readDrivenTree(identity.admin);
  if (record === null) return ok(null);
  const descends = await ancestry(path, record.head, identity.head);
  if (descends === null) return untold();
  return ok(descends ? record : null);
}
/** The ignored content a worktree holds, as git lists it, with the verifier evidence kept for it. */
const IGNORED_LIST_ARGS = [
  "ls-files",
  "--others",
  "--ignored",
  "--exclude-standard",
  // A wholly ignored directory (node_modules, in the common case) is
  // one entry, not every file inside it: a dependency tree can hold
  // tens of thousands, which would otherwise bloat every veto reason
  // and receipt line that names it.
  "--directory",
  "-z",
] as const;
/** The worktree's ignored content, as git lists it and the rules account for it. */
export async function ignoredContentOf(
  path: string,
  policy: WorktreeContentPolicy,
  processOwned: boolean,
): Promise<Outcome<IgnoredContent>> {
  const ignored = await git(path, [...IGNORED_LIST_ARGS]);
  if (!ignored.ok) return ignored;
  const entries = ignored.value.split("\0").filter((entry) => entry !== "");
  const verification = policy.verifiedFiles;
  if (verification !== undefined) {
    if (verification.evidence === undefined)
      verification.evidence = await inspectVerifiedFiles(
        path,
        entries,
        verification.rules,
        verification.roots,
      );
    // The listing can name a rule's file the earlier evidence never judged.
    else
      reconcileVerifiedFiles(
        entries,
        verification.rules,
        verification.evidence,
      );
  }
  const verified = verification?.evidence?.files;
  const unlinked = classifyIgnored(
    path,
    entries,
    undefined,
    policy.regenerablePaths,
    undefined,
    processOwned,
    verified,
  );
  // Only content the other rules leave can hold a link to tracked content,
  // so the listing of what HEAD tracks is read only then. Without it every
  // link stays content no rule accounts for, which keeps the worktree.
  if (!unlinked.ok || unlinked.value.other.length === 0) return unlinked;
  const tracked = await trackedAtHead(path);
  if (!tracked.ok) return unlinked;
  return classifyIgnored(
    path,
    entries,
    undefined,
    policy.regenerablePaths,
    tracked.value,
    processOwned,
    verified,
  );
}
/**
 * The files and directories Git tracks at the worktree's HEAD, relative to
 * its root: what an ignored link may point at and lose nothing. A
 * submodule's commit is no content of this worktree, so it is left out.
 */
async function trackedAtHead(path: string): Promise<Outcome<Set<string>>> {
  const listed = await git(path, [
    "ls-tree",
    "-r",
    "-t",
    "--full-tree",
    "-z",
    "HEAD",
  ]);
  if (!listed.ok) return listed;
  const tracked = new Set<string>();
  for (const line of listed.value.split("\0")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const type = line.slice(0, tab).split(" ")[1];
    if (type === "blob" || type === "tree") tracked.add(line.slice(tab + 1));
  }
  return ok(tracked);
}
/** Uncommitted changes, index flags that hide them, and an operation in progress. */
export async function trackedState(
  path: string,
  admin: string,
): Promise<
  Outcome<Pick<WorktreeEvidence, "dirty" | "hiddenIndexChanges" | "operation">>
> {
  const flags = await git(path, ["ls-files", "-v", "-z"]);
  if (!flags.ok) return flags;
  const status = await git(path, [...CHANGES_STATUS_ARGS]);
  if (!status.ok) return status;
  return ok({
    dirty: !!status.value,
    hiddenIndexChanges: hidesIndexChanges(flags.value),
    operation: await operation(admin),
  });
}
/**
 * What the tree itself holds: uncommitted and index-hidden changes, an
 * operation in progress and its ignored content. Forge and history evidence
 * start unread.
 */
async function localEvidence(
  path: string,
  admin: string,
  coordinated: boolean,
  policy: WorktreeContentPolicy,
  processOwned: boolean,
): Promise<Outcome<WorktreeEvidence>> {
  const tracked = await trackedState(path, admin);
  if (!tracked.ok) return tracked;
  const ignoredContent = await ignoredContentOf(path, policy, processOwned);
  if (!ignoredContent.ok) return ignoredContent;
  return ok({
    ...tracked.value,
    ignoredContent: ignoredContent.value,
    requests: null,
    localOnlyCommits: null,
    mergedHeadCovers: null,
    aheadOfBase: null,
    held: null,
    idleMs: null,
    coordinated,
  });
}
/**
 * Fills in what history says of a tree with no open pull request: commits
 * no remote branch holds and whether a merged pull request's head covers
 * them, how far a tree with no pull request is ahead of the base, the
 * process holding it and how long it has been idle.
 */
async function historyEvidence(
  path: string,
  policy: WorktreePolicy,
  identity: WorktreeIdentity,
  facts: WorktreeEvidence & { requests: WorktreeRequest[] },
): Promise<Outcome<void>> {
  const commits = await commitEvidence(path, policy, identity, facts);
  if (!commits.ok) return commits;
  const holders = await holderOf(path);
  facts.held = holders.held;
  if (holders.held === null) facts.heldUnknown = holders.unknown;
  else if (holders.shells !== undefined) facts.heldByShells = holders.shells;
  const idle = await verifiedWorktreeActivity(path, identity.admin);
  if (!idle.ok) return idle;
  facts.idleMs = idle.value.idleMs;
  facts.emptyHeadReflog = idle.value.emptyHeadReflog;
  return ok(undefined);
}
/** Commits no remote branch holds, a merged head's cover, and how far a tree with no pull request is ahead of the base. */
async function commitEvidence(
  path: string,
  policy: WorktreePolicy,
  identity: WorktreeIdentity,
  facts: WorktreeEvidence & { requests: WorktreeRequest[] },
): Promise<Outcome<void>> {
  const localOnly = await localOnlyCommits(path, identity.head);
  if (!localOnly.ok) return localOnly;
  facts.localOnlyCommits = localOnly.value;
  if (facts.localOnlyCommits)
    facts.mergedHeadCovers = await mergedHeadCoverage(
      path,
      identity.head,
      facts.requests,
    );
  if (facts.requests.length === 0) {
    const ahead = await aheadOfBase(path, policy.remote, policy.base);
    if (!ahead.ok) return ahead;
    facts.aheadOfBase = ahead.value;
  }
  return ok(undefined);
}
/**
 * A finding keeps its tree for the content; pruning it still needs history's
 * word. An open pull request, commits outside remote branches, a merged head
 * and the base, or history that cannot be read keep every file, named under
 * `details.keptBy`. Only a finding with something to prune is asked.
 */
async function keptByHistory(
  path: string,
  policy: WorktreePolicy,
  identity: WorktreeIdentity,
  facts: WorktreeEvidence,
  proof: Proof,
): Promise<Proof> {
  const { rebuildable, setAside } = facts.ignoredContent;
  if (proof.state !== "finding" || rebuildable.length + setAside.length === 0)
    return proof;
  const found = await treeRequests(path, policy, identity);
  const proved = { ...facts, requests: found.ok ? found.value.found : [] };
  const commits = found.ok
    ? await commitEvidence(path, policy, identity, proved)
    : found;
  const keptBy = commits.ok
    ? historyVeto(proved)?.reason
    : `history unreadable: ${commits.failure.reason}`;
  if (keptBy === undefined) return proof;
  const details = isMapping(proof.details) ? proof.details : {};
  return { ...proof, details: { ...details, keptBy } };
}
/** A `changed` failure when the tree's commit or branch moved while it was proved. */
async function identityUnchanged(
  path: string,
  identity: WorktreeIdentity,
): Promise<Outcome<void>> {
  const headAfter = await git(path, ["rev-parse", "HEAD"]);
  if (!headAfter.ok) return headAfter;
  if (headAfter.value !== identity.head)
    return failed("changed", "Worktree identity changed during the proof");
  const nameAfter = await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!nameAfter.ok) return nameAfter;
  if (nameAfter.value !== identity.name)
    return failed("changed", "Worktree identity changed during the proof");
  return ok(undefined);
}
/**
 * Kept when the worktree changed after its last proof: its commit or branch
 * moved, it gained changes or index flags that hide them, or an operation
 * began. `git worktree remove` refuses tracked and untracked changes itself,
 * but not a new commit on a detached head, which removal would leave on no
 * ref. `hold`, when given, runs between the scans and the identity
 * comparison: a caller about to remove the tree holds its head there, so no
 * commit lands between the comparison and the removal.
 */
export async function unchangedSinceProof(
  path: string,
  identity: WorktreeIdentity,
  hold?: () => Promise<Outcome<undefined, string>>,
): Promise<Outcome<undefined, string>> {
  const tracked = await trackedState(path, identity.admin);
  if (!tracked.ok) return tracked;
  const veto = localWorktreeVeto({
    ...tracked.value,
    ignoredContent: { rebuildable: [], setAside: [], other: [] },
  });
  if (veto !== null)
    return failed("changed", `kept after the proof: ${veto.reason}`);
  if (hold !== undefined) {
    const held = await hold();
    if (!held.ok) return held;
  }
  // Last, so a commit made while the slow scans above ran is seen.
  const same = await identityUnchanged(path, identity);
  if (!same.ok) return failed("changed", `kept: ${same.failure.reason}`);
  return ok(undefined);
}
/**
 * A proof carrying what was set aside and by which rule, and the archive a
 * worktree older than marking would get, whatever its state, so the receipt
 * says it even for a worktree that goes on to report `would-collect`, and, for
 * a detached tree, how its pull requests were found.
 */
function withSetAside(
  facts: WorktreeEvidence,
  proof: Proof,
  source: string | null = null,
  verifiedFiles?: VerificationResult[],
): Outcome<Proof> {
  const { rebuildable, setAside, unreadable = [] } = facts.ignoredContent;
  const archive = facts.archive ?? null;
  const details = {
    ...(rebuildable.length ? { rebuildable } : {}),
    ...(setAside.length ? { setAside } : {}),
    ...(unreadable.length ? { unreadable } : {}),
    ...(archive ? { archive } : {}),
    ...(verifiedFiles?.length ? { verifiedFiles } : {}),
  };
  const base =
    archive && proof.state === "dead"
      ? `${proof.reason}; ignored content no rule accounts for (${namedPaths(archive.paths)}, ${archive.bytes} bytes) is archived once before removal, since the worktree predates marking`
      : proof.reason;
  const reason = source ? `${base}; ${source}` : base;
  return ok(
    Object.keys(details).length
      ? { ...proof, reason, details }
      : { ...proof, reason },
  );
}
/**
 * Plan the one-time archive of a worktree created before marking began on
 * this host: its ignored content no rule accounts for is archived before
 * removal, instead of vetoing it, when it fits the size bound. A worktree
 * whose creation time cannot be read is not shown to predate marking, so its
 * content still vetoes. Null to go on; a proof when the content is too large
 * to archive.
 */
function legacyArchivePlan(
  path: string,
  admin: string,
  facts: WorktreeEvidence,
  legacy: LegacyPolicy | undefined,
): Outcome<Proof | null> {
  const other = facts.ignoredContent.other;
  const unreadable = facts.ignoredContent.unreadable ?? [];
  if (
    other.length === 0 ||
    legacy === undefined ||
    legacy.maxBytes === 0 ||
    unreadable.length > 0 ||
    (facts.processOwned && other.some(retainedContextPath))
  )
    return ok(null);
  const created = worktreeCreatedAt(admin);
  if (!created.ok || created.value >= legacy.since) return ok(null);
  const measured = measure(path, other, legacy.maxBytes, currentMs() + 30_000);
  if (!measured.ok) return measured;
  if (measured.value.bytes > legacy.maxBytes)
    return ok({
      state: "finding",
      reason: `ignored local content (${namedPaths(other)}) has no independent preservation proof and exceeds the ${legacy.maxBytes}-byte bound of the one-time archive`,
    });
  facts.archive = { paths: other, bytes: measured.value.bytes };
  return ok(null);
}
/**
 * Archive, right before removal, the ignored content no rule accounts for in
 * a worktree created before marking began: the content as it is now, which
 * may differ from what the proof saw. Null when there is none. Anything else
 * (a worktree created since, a creation time that cannot be read, content
 * past the bound, a copy that fails or does not verify) keeps the worktree.
 */
export async function preserveLegacyContent(
  path: string,
  legacy: LegacyPolicy | undefined,
  deadline: number,
  policy: WorktreeContentPolicy,
  processOwned = false,
): Promise<Outcome<Archived | null>> {
  const content = await ignoredContentOf(path, policy, processOwned);
  if (!content.ok) return content;
  const other = content.value.other;
  const unreadable = content.value.unreadable ?? [];
  if (other.length === 0) return ok(null);
  const unpreserved = failed(
    "unpreserved",
    `kept: ignored local content (${namedPaths(other)}) has no independent preservation proof`,
  );
  if (
    legacy === undefined ||
    legacy.maxBytes === 0 ||
    unreadable.length > 0 ||
    (processOwned && other.some(retainedContextPath))
  )
    return unpreserved;
  const dir = await git(path, ["rev-parse", "--git-dir"]);
  if (!dir.ok) return dir;
  const admin = isAbsolute(dir.value) ? dir.value : resolve(path, dir.value);
  const created = worktreeCreatedAt(admin);
  if (!created.ok || created.value >= legacy.since) return unpreserved;
  const archived = archiveIgnored(path, other, legacy, deadline);
  if (!archived.ok)
    return failed(archived.failure.code, `kept: ${archived.failure.reason}`);
  return archived;
}
/**
 * The proof of a worktree no runtime manages, or the runtime's proof after
 * its registry showed no agent: what Git, the forge and the file system say.
 * `agentTool` marks a worktree an agent tool made, which may be collected
 * without a registry once no process holds it and the idle guard has passed.
 * Evidence that cannot be read fails it; the kind records that as
 * `unverified`.
 */
export async function worktreeProof(
  path: string,
  policy: WorktreePolicy,
  idleDays: number,
  coordinated = false,
  agentTool = false,
  processOwned = false,
  inactive = false,
): Promise<Outcome<Proof>> {
  if (!lstatSync(path).isDirectory())
    return ok({ state: "finding", reason: "worktree root is not a directory" });
  const identity = await worktreeIdentity(path);
  if (!identity.ok) return identity;
  const local = await localEvidence(
    path,
    identity.value.admin,
    coordinated,
    policy,
    processOwned,
  );
  if (!local.ok) return local;
  const facts = {
    ...local.value,
    detachedHead: identity.value.name === "HEAD",
    agentTool,
    processOwned,
    inactive,
  };
  const verification = policy.verifiedFiles?.evidence;
  const receipt = (proof: Proof, source?: string | null) =>
    withSetAside(facts, proof, source, verification?.results);
  // Changes, index flags and an operation in progress veto before ignored
  // content is weighed for an archive.
  const unarchivable = localWorktreeVeto({
    ...facts,
    ignoredContent: { ...facts.ignoredContent, other: [] },
  });
  if (unarchivable) return receipt(unarchivable);
  const kept = async (proof: Outcome<Proof>): Promise<Outcome<Proof>> =>
    proof.ok
      ? ok(
          await keptByHistory(path, policy, identity.value, facts, proof.value),
        )
      : proof;
  const verified = verifiedContentProof(facts, policy.verifiedFiles);
  if (verified !== null) return kept(verified);
  const planned = legacyArchivePlan(
    path,
    identity.value.admin,
    facts,
    policy.legacy,
  );
  if (!planned.ok) return planned;
  if (planned.value) return kept(receipt(planned.value));
  const veto = localWorktreeVeto(facts);
  if (veto) return kept(receipt(veto));
  const found = await treeRequests(path, policy, identity.value);
  if (!found.ok) return found;
  const { source } = found.value;
  const proved = { ...facts, requests: found.value.found };
  if (proved.requests.some((pr) => pr.state === "OPEN"))
    return receipt(classifyWorktree(proved, idleDays * 86_400_000), source);
  const history = await historyEvidence(path, policy, identity.value, proved);
  if (!history.ok) return history;
  const unchanged = await identityUnchanged(path, identity.value);
  if (!unchanged.ok) return unchanged;
  return receipt(classifyWorktree(proved, idleDays * 86_400_000), source);
}

/**
 * What a content check does to a collection: nothing is removed on the
 * strength of one. No mechanism excludes writers from a worktree through its
 * removal, so a write landing after the last check would be deleted even
 * though the proof promised to keep a changed file; a further stat pass only
 * moves that window. A covered file can also appear at any point before the
 * removal, including one absent at every check, and nothing observes it in
 * that window. Every worktree the declaration covers is therefore preserved,
 * and the proof says so, until removal can exclude writers. A failed or
 * inconclusive check keeps the worktree too, naming the outcome.
 */
function verifiedContentProof(
  facts: WorktreeEvidence,
  declaration: WorktreeContentPolicy["verifiedFiles"],
): Outcome<Proof> | null {
  if (declaration === undefined) return null;
  const results = declaration.evidence?.results ?? [];
  const failed = results.find((file) => file.outcome !== "verified");
  const named = failed ?? results[0];
  if (named === undefined)
    return withSetAside(
      facts,
      {
        state: "finding",
        reason: `kept: the declaration covers ${namedPaths([...declaration.rules.keys()])}, and a removal cannot exclude writers, so a covered file appearing before it is preserved`,
      },
      null,
      results,
    );
  const reason =
    failed === undefined
      ? `verified file ${named.path} is preserved: a removal cannot exclude writers, so its content is kept`
      : `ignored file ${failed.path} failed content proof: ${failed.outcome}`;
  return withSetAside(facts, { state: "finding", reason }, null, results);
}

/** The verified result that keeps a worktree: content checked before the removal is preserved. */
export function preservedVerifiedContent(
  content: WorktreeContentPolicy,
): VerificationResult | undefined {
  return content.verifiedFiles?.evidence?.results.find(
    (file) => file.outcome === "verified",
  );
}

/**
 * Reconcile the evidence with an ignored listing taken now, right before a
 * removal, and keep the worktree when it names a verified file no check
 * judged: the earlier listing cannot authorize disposing of it.
 */
export async function reconcileVerifiedContent(
  path: string,
  policy: WorktreeContentPolicy,
): Promise<Outcome<undefined, string>> {
  const verification = policy.verifiedFiles;
  if (verification?.evidence === undefined) return ok(undefined);
  const listed = await git(path, [...IGNORED_LIST_ARGS]);
  if (!listed.ok) return listed;
  const entries = listed.value.split("\0").filter((entry) => entry !== "");
  const unjudged = reconcileVerifiedFiles(
    entries,
    verification.rules,
    verification.evidence,
  );
  return unjudged === undefined
    ? ok(undefined)
    : failed(
        "changed",
        `kept: verified file ${unjudged.path} appeared after its content proof`,
      );
}
