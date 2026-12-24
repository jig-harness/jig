/** State shared by the round coordinator and its phases. Mutations remain visible at the next gate. */
import type { FinalCiWait } from "../final-ci-wait.ts";

import type { DriveLock } from "./locks.ts";

import type { AccountIdentity } from "../identity.ts";

import type { InfraRecovery } from "./infra-recovery.ts";
import type { CiAttempts } from "./ci-attempts.ts";
import type { RoundFinish } from "../state/round-finish.ts";
import type { CircuitLimits } from "./circuit-breaker.ts";
import type { Stage } from "../../../../../../../plugin/shared/pickup/routing.ts";

/** What a drive keeps of the reviewers `review.draft_skipping_reviewers` names. */
export interface ReadyReviewers {
  /** The list as the base branch's policy last read; `null` before it has. */
  lastRead: readonly string[] | null;
  /** The base branch's policy did not read, and the log says so. */
  unreadableSaid: boolean;
  /**
   * The wait under way: its head and when it began, in milliseconds. `null`
   * when the drive waits for none.
   */
  wait: { head: string; since: number } | null;
  /** The head the drive already re-gated on after seeing them run; `null` before the first. */
  reGatedHead: string | null;
}

export interface DriveRoundContext {
  /** Heads already given this drive's uncounted carried-backlog check. */
  backlogVerificationHeads: Set<string>;
  /** A requested worktree settlement is pending until a review pass succeeds. */
  settleWorktree?: boolean;
  /** `--escalate-conflicts`: the conflict phase skips its resolution pass and stops `PR_CONFLICTING`, for a conflict re-drive on another account. */
  escalateConflicts?: boolean;
  passes: number;
  prevFingerprint: string | null;
  noopRounds: number;
  readyMarkFailures: number;
  conflictRepairs: number;
  pr: string;
  keepDraft: boolean;
  markedReadyThisRun: boolean;
  reGatedForStableMarkReadyOutcome: boolean;
  readyLeftToOtherDriver: boolean;
  readyFlippedToDraftBeforeRecord: boolean;
  finalCiWait: FinalCiWait;
  /** The reviewers that skip drafts and the wait for them (`ready-reviewers.ts`). */
  readyReviewers: ReadyReviewers;
  witnessWaits: number;
  /** Consecutive release-proof reads still awaiting the timeline witness. */
  releaseProofWaits: number;
  /** The releasing transition that `releaseProofWaits` counts, if any. */
  releaseProofKey: string;
  /** `DRIVE_PR_RELEASE_PROOF_ATTEMPTS`, read once when the drive starts. */
  releaseProofWaitLimit: number;
  /** Total dispatched repairs for diagnostics; allowances use `ciAttempts`. */
  ciRepairs: number;
  ciRepairBudget: number;
  /** Retry and repair counts keyed by the exact head and check name. */
  ciAttempts?: CiAttempts;
  /** Re-runs and head moves spent on infrastructure failures (`infra-recovery.ts`). */
  ciInfra: InfraRecovery;
  dryRun: boolean;
  agent: string[];
  /**
   * The pass command printed by re-arm and takeover messages: decided pass
   * arguments without a synthesized default model, so re-arming preserves
   * whether the caller pinned a model.
   */
  rearmAgent?: string[];
  /** Explicit `--pass-model` value, carried before `--` in printed re-arms. */
  passModel?: string | undefined;
  routingStage: Stage | undefined;
  passModelOverride: boolean;
  /**
   * Whether the pass command as given to `drive.ts` named a model (the
   * dispatcher's provider pin): the decided command always carries one, so a
   * CI-repair pass reads this to tell a pin from the driver's own default.
   */
  passCommandNamesModel: boolean;
  /**
   * The account the last review pass billed, resolved as it was spawned: a
   * wall that pass meets is that account's, whatever the credentials read
   * after it exits. `null` before the first spawn.
   */
  passIdentity: AccountIdentity | null;
  /**
   * The mailbox directives, at a checkpoint. `beforePass` is the last await
   * before a pass (review or repair) is spawned: a clear mailbox is then
   * followed by the ledger's claim check, so no pass replies beside a
   * successor however long the waits before it were. `gate` picks which
   * resumable directive the wait honors: `pause` by default, or `hold-push`
   * after a pass's push was refused with `PUSH_HELD`.
   */
  mailboxCheckpoint: (opts?: {
    beforePass?: boolean;
    gate?: "pause" | "hold-push";
  }) => Promise<number | "resumed" | "clear">;
  /** Remote takeover check on the round boundary's own cadence. */
  roundBoundaryTakeoverCheck: () => Promise<number | null>;
  held: DriveLock[];
  witnessWaitHead: string;
  witnessWaitLimit: number;
  /**
   * The drive's forwarded status flags that shape what `drive-status.ts`
   * judges (`--bots-only`, `--no-head-sync`), without the polling ones: the
   * final re-read sees what the round gate saw (`final-regate.ts`).
   */
  statusView: readonly string[];
  /** Consecutive final re-reads that disagreed with the gate, keyed by `finalRegateKey`. */
  finalRegates: number;
  /** The head and pass count `finalRegates` is counting on; `''` before the first. */
  finalRegateKey: string;
  /** `DRIVE_PR_FINAL_REGATE_LIMIT`, read once at the start of the drive. */
  finalRegateLimit: number;
  maxRoundsN: number;
  /** The passes allowed on one head (`rearm-budget.ts`). */
  maxAttemptsN: number;
  /** The round ceiling and wall-clock cap the budget read checks (`circuit-breaker.ts`). */
  circuit?: CircuitLimits;
  /** This round spent the last head or the last pass on a head the budget allows: no further attempt remains after it. */
  budgetAtLimit: boolean;
  /** `drive.pass_deadline_retries`, read once at the start of the drive. */
  deadlineRetryBudget: number;
  /** `drive.pass_transport_retries`, read once at the start of the drive. */
  transportRetryBudget: number;
  /** The stall stop already granted its one extra round in this streak. */
  stallExtraRound: boolean;
  /** The handoff narrative as it stood when that extra round was granted: what its pass adds is what the stop prints. */
  stallNarrative: string[] | null;
  /** How each pass of the current stall streak's round finished, `null` for one that recorded none. */
  stallFinishes?: (RoundFinish | null)[];
  /**
   * What the next review pass is told about the stop the driver recovered
   * from (`$DRIVE_PR_PASS_NOTICE`): a killed pass, a stall. Cleared once a
   * pass is spawned with it.
   */
  passNotice: string;
  /**
   * What every pass is told until one completes: a takeover's reopened holds,
   * a re-arm's human answers. A pass killed before it acted must not lose
   * them, so it is cleared only when a pass exits 0.
   */
  carriedNotice: string;
  /**
   * The local HEAD a pass left work on that the PR head lacks: witnessed after
   * a pass killed at its deadline, and measured afresh before every gate
   * (`unpushed.ts`); `''` when there is none. Every gate is told it
   * (`drive-status.ts --inherited-head`).
   */
  inheritedHead: string;
  /**
   * What the next review pass is told about the work the last gate measured;
   * `''` when there was none. Recomputed before every gate.
   */
  unpushedNotice: string;
  /**
   * The tree's edits by content (`PassLeftovers.edits`) as the last gate
   * measured them, and as they stood before the last completed review pass
   * ran (the first gate's, until one completes): only edits that differ from
   * the latter were left by a pass and owe a round. `null` when unread.
   */
  uncommittedMeasured: string | null;
  uncommittedBeforePass: string | null;
  /**
   * A stalled drive left an open git operation in this tree that the drive
   * finishes, until one pass completes: the tree owes a round for it even
   * when its status is clean.
   */
  inheritsOperation: boolean;
  /** The converged CI wait's line, printed once per wait (`wait-line.ts`). */
  waitLinePrinted?: string | null;
  waitLineNow?: string | null;
}
