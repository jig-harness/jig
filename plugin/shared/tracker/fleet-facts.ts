/**
 * The data shapes the fleet metrics read (`harness:skills/drive-pr/lib/fleet-health.ts`
 * and the projections under it): windows, issues with their parent chains,
 * epic activity, debt-ledger issues and labelled epic states.
 */

/** A window of time, half-open: `[sinceMs, untilMs)`. */
export interface WindowSpec {
  sinceMs: number;
  untilMs: number;
}

/** An issue with its parent chain, for epic attribution and follow-up walks. */
export interface IssueFact {
  /** The human key. */
  id: string;
  title: string;
  labels: string[];
  createdAt: string;
  completedAt: string | null;
  /**
   * Immutable timestamp of the issue's latest transition into its current
   * terminal state (`completed`, `canceled`, or `duplicate`), `null` or
   * absent while open or when the adapter cannot provide one.
   */
  terminalAt?: string | null;
  stateType: string;
  description: string;
  /** The tracker's own issue type, as `Issue.nativeType`; `null` or absent = none. */
  nativeType?: string | null;
  /** Parent chain, nearest first, each with its own issue type. */
  ancestors: Array<{
    id: string;
    labels: string[];
    nativeType?: string | null;
  }>;
}

/**
 * A started issue of a label (an epic), who and what it belongs to, and the
 * state and last activity of each child.
 */
export interface StartedIssueActivity {
  epic: string;
  startedAt: string;
  /** The tracker project the epic sits in; `null` = none. */
  project: string | null;
  /** The epic's assignee; `null` = nobody. */
  assignee: string | null;
  labels: string[];
  children: Array<{ issue: string; updatedAt: string; stateType: string }>;
}

/** An issue in a debt ledger. */
export interface LedgerIssue {
  identifier: string;
  createdAt: string;
  completedAt: string | null;
  canceledAt: string | null;
  stateType: string;
  /** 0 = none, then 1 (urgent) to 4 (low). */
  priority: number;
  parent: string | null;
  project: string | null;
  labels: string[];
  /** Nested lists the read could not take in full; non-empty means partial. */
  truncated: string[];
}

/** The state of one labelled issue (an epic), for completion counts. */
export interface LabelledIssueState {
  identifier: string;
  stateType: string;
  completedAt: string | null;
  /** The issue body; present only when the read asked for it. */
  description?: string | null;
}
