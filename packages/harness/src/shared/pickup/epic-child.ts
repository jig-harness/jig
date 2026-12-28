import {
  type StatesByType,
  statesForType,
} from "../../../../../plugin/shared/tracker/jira/state-maps.ts";
import { defaultStateNames } from "../../../../../plugin/shared/tracker/config.ts";
import type { StateMap } from "../../../../../plugin/shared/tracker/port.ts";
import type { EpicVerdictReading } from "../epic-closure.ts";
import {
  DEFAULT_TRACKER_LABELS,
  type TrackerLabels,
} from "../../../../../plugin/shared/tracker-labels.ts";
import {
  classifyChildState,
  KNOWN_STATE_TYPES,
  stateNameEquals,
} from "./child-state.ts";
import type { LinkedPrState } from "./linked-pr.ts";
import type { PostMergeState } from "./post-merge.ts";

/** A label as either transport supplies it: a flat string (MCP, get_issue.ts) or `{ name }`. */
export type LabelLike = string | { name?: string };

export interface ReconcileChildInput {
  nativeType?: string | null;
  state?: { name?: string; type?: string };
  labels?: LabelLike[];
  /**
   * Whether the child's linked pull request merged (`linked-pr.ts`), read
   * only where `pr_open` shares its name with `in_review`. Under that name a
   * child whose pull request merged is `in_review`; one whose pull request
   * is open, that has none, whose read failed or that carries no fact is
   * `pr_open`. Ignored under any other name.
   */
  pullRequest?: LinkedPrState;
}

/**
 * What the parent epic's comments say about its acceptance: the newest
 * write-verified verdict (`null` when no verdict was posted, `"invalid"` when
 * the newest cannot be trusted) and whether a person recorded a waiver.
 */
export interface EpicAcceptanceFact {
  verdict: EpicVerdictReading | null;
  waived: boolean;
  /** True when the comments could not be read, so the verdict is unknown. */
  unread?: boolean;
  /** Why the reading is invalid, unread or without a waiver, for the decision's reason. */
  detail?: string;
}

/** Every verdict reading the input may carry. */
export const ACCEPTANCE_VERDICTS: readonly string[] = [
  "ACCEPT",
  "ACCEPT-WITH-FOLLOWUPS",
  "REJECT",
  "invalid",
];

export interface ReconcileInput {
  parentNativeType?: string | null;
  /** False for parents the tracker identified as ordinary issues. */
  parentIsEpic?: boolean;
  /**
   * False when the child listing/fetch itself failed — e.g. `get_issue.ts`
   * returned `found: false`. Defaults to true. A failed fetch is not "no
   * children"; treating it as vacuously complete would silently advance a
   * parent whose sub-issues were never actually re-read.
   */
  found?: boolean;
  /**
   * True when pagination could not confirm it reached every child — e.g. a
   * page fetch through the harness's issue-listing tool threw partway
   * through the `hasNextPage` loop, or a page came back with an unreadable
   * `pageInfo`.
   * Defaults to false. A truncated listing must not be reconciled against as
   * if it were the complete set.
   */
  truncated?: boolean;
  /** The PARENT issue's own labels (checked for the manual-operations label). */
  parentLabels: LabelLike[];
  /**
   * The parent's current state. The tracker's answers always carry it (one
   * that cannot be read fails the listing); absent from an input built another
   * way, no reopening is decided. A parent in a completed state while a
   * sub-issue is still open was closed ahead of its sub-issues (by a merge
   * naming its key in the branch or a commit message, for example) and is
   * reverted to `in_progress`.
   */
  parentState?: { name?: string; type?: string };
  /** Every sub-issue, already paginated to completion by the caller. */
  children: ReconcileChildInput[];
  /**
   * The parent epic's acceptance, read from its write-verified comments.
   * An epic whose sub-issues are all finished is proposed as done only on a
   * clean `ACCEPT`, or on a waiver where no review judged it; an
   * `ACCEPT-WITH-FOLLOWUPS` closes through the sweep, which records what is
   * left. Absent reads as unknown, and the epic stays open.
   */
  acceptance?: EpicAcceptanceFact;
}

export type ReconcileVerdict =
  | "skipped"
  | "listing_failed"
  | "keep_in_progress"
  | "reopen_parent"
  | "extract_and_close_eligible"
  | "acceptance_required"
  | "followups_required"
  | "set_status";

/** The canonical states a parent can be set to; `issue_tracker.states` names them. */
export type ParentState = "done" | "ops_pending" | "in_progress" | "in_review";

export interface ReconcileDecision {
  verdict: ReconcileVerdict;
  /** The canonical state to transition the parent to (`tracker.ts transition`). */
  parentState: ParentState | null;
  /** The tracker's own name for `parentState`. */
  parentStateName: string | null;
  reason: string;
}

/**
 * The tracker vocabulary the decision reads: label roles, state names, and
 * the state the post-merge rule stops at (`do_item.post_merge_state`).
 */
export interface ReconcileVocabulary {
  labels: TrackerLabels;
  states: StateMap;
  statesByType?: StatesByType;
  /** Absent: `done`. */
  postMergeState?: PostMergeState;
}

/** Every role and state at its default. */
export const DEFAULT_VOCABULARY: ReconcileVocabulary = {
  labels: DEFAULT_TRACKER_LABELS,
  states: defaultStateNames(),
};

/**
 * Whether a child's exact `state.name` may be trusted for the
 * `PARKED_ACTIVE_STATES` fallback — mirrors `classifyChildState`'s own
 * precedence: a recognized `type` is authoritative over the name, and only
 * an absent/unrecognized type defers to it. Without this, a corrupted or
 * mismatched record like `{ name: 'In Review', type: 'unstarted' }` — Todo,
 * per `KNOWN_STATE_TYPES` — let the name override a type that explicitly
 * says the work hasn't started, and the same for a recognized `backlog`/
 * `triage` type paired with an "Ops Pending" name.
 */
export function nameTrustworthyForParkedCheck(
  state: { name?: string; type?: string } | undefined,
): boolean {
  const type = (state?.type ?? "").toLowerCase();
  return !KNOWN_STATE_TYPES.has(type) || type === "started";
}

/**
 * Whether a child reads as `pr_open`: its state carries `pr_open`'s name,
 * and, where that name is shared with `in_review`, its linked pull request
 * is not known to have merged. Fails closed: an open pull request, none, an
 * unreadable read and a missing fact all keep the parent in progress.
 */
export function readsAsPrOpen(
  child: ReconcileChildInput,
  states: StateMap,
): boolean {
  const prOpen = states.pr_open;
  if (prOpen === null || !stateNameEquals(child.state?.name, prOpen))
    return false;
  const shared = stateNameEquals(prOpen, states.in_review);
  return !(shared && child.pullRequest === "merged");
}

export function labelName(l: LabelLike | undefined): string {
  if (l === undefined) return "";
  return typeof l === "string" ? l : (l.name ?? "");
}

/** How an epic accounts for a child before proposing closure. */
export function epicChildDisposition(
  child: ReconcileChildInput,
  vocabulary: ReconcileVocabulary = DEFAULT_VOCABULARY,
): ChildDisposition {
  return childDisposition(
    child,
    vocabulary.labels,
    statesForType(
      vocabulary.states,
      { statesByType: vocabulary.statesByType ?? {} },
      child.nativeType ?? null,
    ),
  );
}

export type ChildDisposition =
  | "completed"
  | "abandoned"
  | "person-check"
  | "extractable-tail"
  | "incomplete";

export function childDisposition(
  child: ReconcileChildInput,
  labels: TrackerLabels,
  states: StateMap,
  parentIsEpic = true,
): ChildDisposition {
  const bucket = classifyChildState(child.state, states);
  if (bucket !== "incomplete") return bucket;

  const tails = (child.labels ?? [])
    .map(labelName)
    .filter(
      (label) =>
        labels.extractableTails.includes(label) &&
        (parentIsEpic ||
          label !== labels.hitl ||
          labels.declared.has("extractable_tails")),
    );
  // Some workflows use their review state for operator checks. Only a
  // distinct Ops Pending state can establish that a check is owed by name.
  if (
    parentIsEpic &&
    (tails.some(
      (label) =>
        label === labels.hitl ||
        label.startsWith(`${labels.hitl}:`) ||
        label === labels.manualOps,
    ) ||
      (nameTrustworthyForParkedCheck(child.state) &&
        stateNameEquals(child.state?.name, states.ops_pending) &&
        !stateNameEquals(child.state?.name, states.in_review) &&
        !readsAsPrOpen(child, states)))
  )
    return "person-check";
  return tails.length > 0 ? "extractable-tail" : "incomplete";
}
