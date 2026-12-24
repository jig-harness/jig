/** Each live condition vetoes on its own; age never establishes lifecycle death. */
import type { Proof } from "../types.ts";
import type { IgnoredContent } from "./worktree-ignored.ts";

export type { IgnoredContent };
export interface WorktreeRequest {
  state: "OPEN" | "MERGED" | "CLOSED";
  head: string;
  /** The pull request's number, when the forge answered one. */
  number?: number;
}
export interface WorktreeEvidence {
  dirty: boolean;
  hiddenIndexChanges: boolean;
  operation: string | null;
  ignoredContent: IgnoredContent;
  /**
   * The one-time archive planned for a worktree created before marking
   * began: its ignored content no rule accounts for, and its size. Set, the
   * content is preserved before removal instead of vetoing it.
   */
  archive?: { paths: string[]; bytes: number } | null;
  requests: WorktreeRequest[] | null;
  /** Whether HEAD is detached rather than on a branch. */
  detachedHead?: boolean;
  localOnlyCommits: boolean | null;
  mergedHeadCovers: boolean | null;
  aheadOfBase: number | null;
  held: boolean | null;
  /** Why `held` is null: what made the holder reading unknown. */
  heldUnknown?: string;
  /** The holders by name, when all are Orca login shells that may be idle. */
  heldByShells?: string[];
  idleMs: number | null;
  emptyHeadReflog?: boolean;
  /**
   * A workspace runtime manages the worktree and its registry showed no agent
   * in it (`orcaLiveness`), so collection runs through the runtime rather
   * than waiting for the opener to share session admission.
   */
  coordinated?: boolean;
  /** The shared-admission opener registered an owner, whose launches all ended. */
  processOwned?: boolean;
  /**
   * An agent tool made the worktree inside the clone (`.claude/worktrees`)
   * for one subagent, whose session ends with its parent's: no process in it
   * and the idle guard past stand in for session admission.
   */
  agentTool?: boolean;
  /** The machine confirmed that the opener cannot start sessions in this root. */
  inactive?: boolean;
}
const unknown = (reason: string): Proof => ({ state: "unverified", reason });
const live = (reason: string): Proof => ({ state: "live", reason });
/** At most 5 names, so an ignored build directory of many files stays a short reason. */
const NAMED_PATHS_LIMIT = 5;
export function namedPaths(paths: string[]): string {
  const shown = paths.slice(0, NAMED_PATHS_LIMIT).join(", ");
  const rest = paths.length - NAMED_PATHS_LIMIT;
  return rest > 0 ? `${shown}, and ${rest} more` : shown;
}
export function localWorktreeVeto(
  facts: Pick<
    WorktreeEvidence,
    "dirty" | "hiddenIndexChanges" | "operation" | "ignoredContent" | "archive"
  >,
): Proof | null {
  if (facts.dirty) return live("uncommitted or untracked changes");
  if (facts.hiddenIndexChanges)
    return live("index flags hide possible changes from git status");
  if (facts.operation) return live(`in-progress ${facts.operation}`);
  if (facts.ignoredContent.other.length && !facts.archive)
    return {
      state: "finding",
      reason: `ignored local content (${namedPaths(facts.ignoredContent.other)}) has no independent preservation proof`,
    };
  return null;
}
/** What stands in for session admission, as the evidence says. */
function coordination(facts: WorktreeEvidence): Coordination {
  if (facts.processOwned === true) return "process";
  if (facts.coordinated === true) return "runtime";
  if (facts.agentTool === true) return "agent-tool";
  return facts.inactive === true ? "inactive" : null;
}
function lifecycle(facts: WorktreeEvidence): Proof {
  const coordinated = coordination(facts);
  if (facts.localOnlyCommits === null)
    return unknown("remote commit coverage could not be verified");
  if (!facts.requests?.length)
    return withoutRequest(facts.aheadOfBase, coordinated);
  const merged = facts.requests.some((request) => request.state === "MERGED");
  if (!merged && facts.localOnlyCommits)
    return live("closed pull request has commits on no remote branch");
  if (merged && facts.localOnlyCommits)
    return mergedCoverage(facts.mergedHeadCovers, coordinated);
  return candidate(
    merged
      ? "pull request merged; commits are retained on remote branches"
      : "pull request closed; every commit is retained on a remote branch",
    coordinated,
  );
}
function withoutRequest(
  aheadOfBase: number | null,
  coordinated: Coordination,
): Proof {
  if (aheadOfBase === null)
    return unknown("base ancestry could not be verified");
  if (aheadOfBase > 0)
    return live("branch without a pull request is ahead of the base");
  if (
    coordinated === "agent-tool" ||
    coordinated === "process" ||
    coordinated === "inactive"
  )
    return candidate(
      "worktree without a pull request holds no commit the base lacks",
      coordinated,
    );
  return {
    state: "finding",
    reason: "worktree without a pull request has no registered session owner",
  };
}
function mergedCoverage(
  covered: boolean | null,
  coordinated: Coordination,
): Proof {
  if (covered === null)
    return unknown("merged pull request head ancestry could not be verified");
  return covered
    ? candidate(
        "merged pull request head covers the worktree's commits",
        coordinated,
      )
    : live("commits are outside remote branches and merged pull request heads");
}
/** What stands in for session admission: a runtime's registry, an agent tool's lifetime, or nothing. */
type Coordination = "runtime" | "agent-tool" | "process" | "inactive" | null;
function candidate(reason: string, coordinated: Coordination): Proof {
  if (coordinated === "process")
    return {
      state: "dead",
      reason: `${reason}; shared admission owner has only ended launches and dead recorded processes`,
    };
  if (coordinated === "runtime")
    return {
      state: "dead",
      reason: `${reason}; the runtime's registry shows no agent at work in it`,
    };
  if (coordinated === "agent-tool")
    return {
      state: "dead",
      reason: `${reason}; an agent tool's worktree with no process in it, idle past the guard`,
    };
  if (coordinated === "inactive")
    return {
      state: "dead",
      reason: `${reason}; the worktree root declares its opener inactive`,
    };
  return {
    state: "dead",
    reason,
    reportOnly:
      "workspace opener does not hold shared session admission; report only",
  };
}
/** Names the Orca login shells that hold the worktree; empty when none are named. */
function shellsNote(shells: string[] = []): string {
  if (shells.length === 0) return "";
  const one = shells.length === 1;
  return `: Orca login ${one ? "shell" : "shells"} ${namedPaths(shells)}, with no child process; gc cannot tell an idle prompt from a shell builtin waiting for input, so close ${one ? "its terminal if it is" : "their terminals if they are"} idle`;
}
function holderGuard(facts: WorktreeEvidence, guardMs: number): Proof | null {
  if (facts.held === null)
    return unknown(
      facts.heldUnknown === undefined
        ? "process holders could not be enumerated"
        : `process holders could not be enumerated: ${facts.heldUnknown}`,
    );
  if (facts.held)
    return live(
      `a process has a working directory or open file inside the worktree${shellsNote(facts.heldByShells)}`,
    );
  if (facts.idleMs === null)
    return unknown("worktree idleness could not be verified");
  if (facts.idleMs < guardMs)
    return live("worktree idle guard has not elapsed");
  return null;
}
/**
 * The open pull request kept by the tree, worded for a branch or a detached
 * HEAD; an unreadable inventory is unknown, and null when none is open.
 */
function openRequest(facts: WorktreeEvidence): Proof | null {
  if (facts.requests === null)
    return unknown("pull request inventory could not be verified");
  if (!facts.requests.some((request) => request.state === "OPEN")) return null;
  return live(
    facts.detachedHead
      ? "detached HEAD has an open pull request"
      : "branch has an open pull request",
  );
}
/**
 * What keeps a tree whatever its ignored content and idleness: an open pull
 * request, or history that is live or cannot be read. Null when history
 * alone would let the tree go.
 */
export function historyVeto(facts: WorktreeEvidence): Proof | null {
  const open = openRequest(facts);
  if (open) return open;
  const proof = lifecycle(facts);
  return proof.state === "live" || proof.state === "unverified" ? proof : null;
}
export function classifyWorktree(
  facts: WorktreeEvidence,
  guardMs: number,
): Proof {
  const veto = localWorktreeVeto(facts);
  if (veto) return veto;
  const open = openRequest(facts);
  if (open) return open;
  const proof = holderGuard(facts, guardMs) ?? lifecycle(facts);
  return facts.emptyHeadReflog
    ? {
        ...proof,
        reason: `${proof.reason}; HEAD reflog has no entries, so its observed write time and the worktree’s own times guard idleness`,
      }
    : proof;
}
