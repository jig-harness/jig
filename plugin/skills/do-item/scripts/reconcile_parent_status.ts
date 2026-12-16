#!/usr/bin/env bun
/**
 * Decide what a parent (epic) issue's tracker status should become, given its
 * sub-issues' current states — SKILL.md Step 5a's "parent-status decision",
 * as a tested callsite rather than inline pseudocode.
 *
 * Type: Decision
 * Input: JSON on stdin — the tracker port's answers for the parent and each
 *   child (`lib/reconcile-answers.ts`: `{ issue, parent, children, complete,
 *   comments? }`, the same shape on every adapter; `comments` carries an
 *   epic's write-verified comments), or a `ReconcileInput` (below). The
 *   caller (SKILL.md Step 5a) fetches and, on a harness's own integration,
 *   pages the child list to its end before invoking this script; a script
 *   cannot itself call the harness's tracker tools. Fetching or paging that
 *   did not complete is reported (`complete: false`, a `null` answer, or
 *   `found`/`truncated`), never by silently handing over a partial list.
 * Output: JSON `ReconcileDecision` on stdout.
 *
 * Usage:
 *     bun reconcile_parent_status.ts --input reconcile-input.json
 *
 * Exit codes: 0 decided, 2 usage, 1 unreadable/invalid stdin or a missing/
 * invalid consumer overlay (the state names and labels come from it).
 */

import {
  DEFAULT_TRACKER_LABELS,
  type TrackerLabels,
} from "../../../shared/tracker-labels.ts";
import {
  classifyChildState,
  KNOWN_STATE_TYPES,
  stateNameEquals,
} from "./get_issue.ts";
import { defaultStateNames, ownTrackerConfig } from "./lib/tracker/config.ts";
import { statesForType } from "./lib/tracker/jira/state-maps.ts";
import type { StatesByType } from "./lib/tracker/jira/state-maps.ts";
import type { StateMap } from "./lib/tracker/port.ts";
import { parsePostMerge, type PostMergeState } from "./lib/post-merge.ts";
import { readOverlay } from "../../../shared/consumer.ts";
import type { EpicVerdictReading } from "../../../shared/epic-closure.ts";
import {
  readJsonInput,
  INVALID_JSON_INPUT,
} from "../../../shared/json-input.ts";
import { parseArgs, runEntry } from "./lib/cli.ts";
import { LINKED_PR_STATES, type LinkedPrState } from "./lib/linked-pr.ts";
import {
  isAnswersInput,
  listingFromAnswers,
  withEpicFact,
} from "./lib/reconcile-answers.ts";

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
const ACCEPTANCE_VERDICTS: readonly string[] = [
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
  /** Every sub-issue, already paginated to completion by the caller. */
  children: ReconcileChildInput[];
  /**
   * The parent epic's acceptance, read from its write-verified comments.
   * An epic whose sub-issues are all finished closes only on a clean
   * `ACCEPT`, or on a waiver where no review judged it. Absent reads as
   * unknown, and the epic stays open.
   */
  acceptance?: EpicAcceptanceFact;
}

export type ReconcileVerdict =
  | "skipped"
  | "listing_failed"
  | "keep_in_progress"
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
 * The "started"-type sub-issue states that still count as "merged and
 * parked" for the parent-status guard, checked by NAME (`stateNameEquals`:
 * trimmed, case-insensitive) rather than
 * `classifyChildState`'s `type`-based bucket. "In Review" and "Ops Pending"
 * share `type: "started"` with "In Progress" (all three are started-category states), so the
 * `type` field alone cannot tell a parked child from a genuinely active one
 * — only the name can. "In Progress" is deliberately absent: a child still
 * there must keep the parent "In Progress" too (route to Step 4b), never let
 * it cap out at a later state.
 *
 * A child named like `pr_open` is active work, never parked: its pull
 * request is open, so it keeps the parent in progress like an `in_progress`
 * child. Where `pr_open` shares its name with `in_review`, the name alone
 * cannot say which wait the child is in, so its `pullRequest` fact decides:
 * `merged` reads as `in_review`, anything else as `pr_open` (`readsAsPrOpen`).
 *
 * This is deliberately NOT the full merged-or-parked set — Done/Canceled/
 * Duplicate are covered by `classifyChildState`'s bucket instead (see
 * `allMergedOrParked` below), which also correctly recognizes an
 * unrecognized-but-Done-like name (e.g. a "Closed" state via the name-match
 * fallback). Folding those into a raw-name list here would let a
 * type-contradicting name — `{ name: 'Done', type: 'started' }` — slip
 * through as parked purely because "Done" is spelled correctly, even though
 * its own `type` says the work is still active.
 */
export const PARKED_ACTIVE_STATES = ["in_review", "ops_pending"] as const;

/** Least → most advanced, for capping the parent at its least-advanced open sub-issue. */
export const STATE_LADDER = [
  "in_progress",
  "in_review",
  "ops_pending",
] as const;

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
function nameTrustworthyForParkedCheck(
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
function readsAsPrOpen(child: ReconcileChildInput, states: StateMap): boolean {
  const prOpen = states.pr_open;
  if (prOpen === null || !stateNameEquals(child.state?.name, prOpen))
    return false;
  const shared = stateNameEquals(prOpen, states.in_review);
  return !(shared && child.pullRequest === "merged");
}

function labelName(l: LabelLike | undefined): string {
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

type ChildDisposition =
  | "completed"
  | "abandoned"
  | "person-check"
  | "extractable-tail"
  | "incomplete";

function childDisposition(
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

function extractTailReason(
  labels: TrackerLabels,
  states: StateMap,
  postMergeState: PostMergeState,
  parentHasManualOps: boolean,
): string {
  const lead = "Every remaining incomplete sub-issue is an extractable tail — ";
  const extract =
    "verify an ACCEPT or ACCEPT-WITH-FOLLOWUPS verdict from /jig:accept-epic, or a recorded human waiver (the sweep's --accept); then extract each tail, link and comment it back to this epic, and move it to its standing destination. An ACCEPT-WITH-FOLLOWUPS does not close the epic: settle it with epic-sweep.ts --settle-followups and run a fresh /jig:accept-epic, whose clean ACCEPT closes via epic-sweep.ts --close-accepted";
  if (parentHasManualOps)
    return `${lead}but the PARENT itself carries ${labels.manualOps}. ${extract.replace("verify", "Verify")}. Leave the epic open and transition it to "${states.ops_pending}" until its own operator checklist clears.`;
  if (postMergeState !== "done")
    return `${lead}${extract}. Leave the epic open and transition it to do_item.post_merge_state "${states[postMergeState]}".`;
  return `${lead}${extract}.`;
}

const RUN_ACCEPT_EPIC = "Run /jig:accept-epic, and leave the epic open.";

interface AcceptanceBlock {
  verdict: ReconcileVerdict;
  reason: string;
}

/** What blocks the move to done, by the acceptance reading that blocks it. */
const ACCEPTANCE_BLOCKS: Record<
  "absent" | "unread" | "none" | "invalid" | "REJECT" | "ACCEPT-WITH-FOLLOWUPS",
  AcceptanceBlock
> = {
  absent: {
    verdict: "acceptance_required",
    reason: `All sub-issues are finished, but the epic's acceptance was not supplied, so a verdict or waiver it may carry is unknown. Where the skill's scripts can run, supply its comments (list_comments.ts --verified). Where it has no verdict, run /jig:accept-epic. Where the parent is no epic, supply its isEpic or its native type. Leave the epic open.`,
  },
  unread: {
    verdict: "acceptance_required",
    reason:
      "All sub-issues are finished, but the epic's comments could not be read, so its acceptance is unknown. Report the failed read and read them again; run /jig:accept-epic only where they carry no verdict. Leave the epic open.",
  },
  none: {
    verdict: "acceptance_required",
    reason: `All sub-issues are finished, but the epic has no clean ACCEPT verdict and no recorded waiver. ${RUN_ACCEPT_EPIC}`,
  },
  REJECT: {
    verdict: "acceptance_required",
    reason: `All sub-issues are finished, but the epic's newest acceptance verdict is REJECT, and a waiver cannot override it. ${RUN_ACCEPT_EPIC}`,
  },
  invalid: {
    verdict: "acceptance_required",
    reason: `All sub-issues are finished, but the epic's newest acceptance verdict is invalid, so no older verdict is trusted. An invalid comment may hide a REJECT, so a waiver does not apply. ${RUN_ACCEPT_EPIC}`,
  },
  "ACCEPT-WITH-FOLLOWUPS": {
    verdict: "followups_required",
    reason:
      "The epic's newest acceptance verdict is ACCEPT-WITH-FOLLOWUPS, which does not close it. Settle the follow-ups with epic-sweep.ts --settle-followups, remove the status-page entries, then run a fresh /jig:accept-epic: its clean ACCEPT closes the epic via epic-sweep.ts --close-accepted. Leave the epic open.",
  },
};

/** The block for a reading, with what is known about its cause. */
function detailed(
  reading: keyof typeof ACCEPTANCE_BLOCKS,
  detail: string | undefined,
): AcceptanceBlock {
  const block = ACCEPTANCE_BLOCKS[reading];
  return detail === undefined
    ? block
    : { ...block, reason: `${block.reason} Cause: ${detail}.` };
}

/**
 * What an epic whose sub-issues are all finished may do, given what its
 * comments say about its acceptance. `null` means nothing blocks the move: the
 * parent is an ordinary issue, or the epic has a clean `ACCEPT` or a waiver
 * where no review judged it.
 */
function acceptanceBlock(input: ReconcileInput): AcceptanceBlock | null {
  if (input.parentIsEpic === false) return null;
  const { acceptance } = input;
  if (acceptance === undefined) return ACCEPTANCE_BLOCKS.absent;
  const { verdict, waived, unread, detail } = acceptance;
  if (unread === true) return detailed("unread", detail);
  if (verdict === "ACCEPT" || (verdict === null && waived)) return null;
  return detailed(verdict ?? "none", detail);
}

function allDoneOutcome(
  labels: TrackerLabels,
  states: StateMap,
  postMergeState: PostMergeState,
  parentHasManualOps: boolean,
): [ParentState, string] {
  if (parentHasManualOps)
    return [
      "ops_pending",
      `All sub-issues are Done (or Canceled/Duplicate); the parent carries ${labels.manualOps}, so it is capped at "${states.ops_pending}" until the operator checklist is acknowledged.`,
    ];
  if (postMergeState === "done")
    return ["done", "All sub-issues are Done (or Canceled/Duplicate)."];
  return [
    postMergeState,
    `All sub-issues are Done (or Canceled/Duplicate); do_item.post_merge_state caps the parent at "${states[postMergeState]}", where a person closes it.`,
  ];
}

export function reconcileParentStatus(
  input: ReconcileInput,
  vocabulary: ReconcileVocabulary = DEFAULT_VOCABULARY,
): ReconcileDecision {
  const { labels } = vocabulary;
  const settings = { statesByType: vocabulary.statesByType ?? {} };
  const states = statesForType(
    vocabulary.states,
    settings,
    input.parentNativeType ?? null,
  );
  const childStates = (child: ReconcileChildInput) =>
    statesForType(vocabulary.states, settings, child.nativeType ?? null);
  const postMergeState = vocabulary.postMergeState ?? "done";
  const decide = (
    verdict: ReconcileVerdict,
    parentState: ParentState | null,
    reason: string,
  ): ReconcileDecision => {
    const name = parentState === null ? null : states[parentState];
    if (parentState !== null && name === null)
      return {
        verdict: "skipped",
        parentState,
        parentStateName: null,
        reason: `Skipped ${parentState}: the parent's workflow has no configured state.`,
      };
    return { verdict, parentState, parentStateName: name, reason };
  };
  const found = input.found ?? true;
  if (!found) {
    return decide(
      "listing_failed",
      null,
      "Sub-issue listing failed — the tracker refresh did not succeed. Report the error and do not reconcile parent status.",
    );
  }
  const truncated = input.truncated ?? false;
  if (truncated) {
    return decide(
      "listing_failed",
      null,
      "Sub-issue listing is incomplete — pagination did not confirm every child was fetched. Report the error and do not reconcile parent status.",
    );
  }

  const parentHasManualOps = input.parentLabels
    .map(labelName)
    .includes(labels.manualOps);
  const remaining = input.children.flatMap((child) => {
    const own = childStates(child);
    const disposition = childDisposition(
      child,
      labels,
      own,
      input.parentIsEpic,
    );
    return disposition === "completed" || disposition === "abandoned"
      ? []
      : [{ child, states: own, disposition }];
  });

  if (remaining.length === 0) {
    const block = acceptanceBlock(input);
    if (block !== null) return decide(block.verdict, null, block.reason);
    const [parentState, reason] = allDoneOutcome(
      labels,
      states,
      postMergeState,
      parentHasManualOps,
    );
    return decide("set_status", parentState, reason);
  }

  // Every remaining child may move out even when some tails are still active.
  if (remaining.every(({ disposition }) => disposition !== "incomplete")) {
    return decide(
      "extract_and_close_eligible",
      null,
      extractTailReason(labels, states, postMergeState, parentHasManualOps),
    );
  }

  // A recognized category wins over a conflicting name, and a shared review
  // name requires a merged pull request before it can represent parked work.
  const allMergedOrParked = remaining.every(
    ({ child, states: own }) =>
      nameTrustworthyForParkedCheck(child.state) &&
      !readsAsPrOpen(child, own) &&
      PARKED_ACTIVE_STATES.some((key) =>
        stateNameEquals(child.state?.name, own[key]),
      ),
  );

  if (!allMergedOrParked) {
    const openPrChild = remaining.find(
      ({ child, states: own }) =>
        own.pr_open !== null &&
        stateNameEquals(own.pr_open, own.in_review) &&
        readsAsPrOpen(child, own),
    );
    const unmerged =
      openPrChild !== undefined
        ? ` A sub-issue under "${openPrChild.states.pr_open}", the name pr_open shares with in_review, reads as pr_open unless its linked pull request merged (its pullRequest fact is not "merged").`
        : "";
    return decide(
      "keep_in_progress",
      null,
      `At least one sub-issue is still in progress/todo/blocked — keep the parent "${states.in_progress}" and continue with Step 4b.${unmerged}`,
    );
  }

  // Each remaining child is parked, so at least one ladder entry is present.
  const ladderIndexes = remaining.map(({ child, states: own }) =>
    STATE_LADDER.findIndex((key) =>
      stateNameEquals(child.state?.name, own[key]),
    ),
  );
  const parentState = STATE_LADDER[Math.min(...ladderIndexes)] as ParentState;

  return decide(
    "set_status",
    parentState,
    `All sub-issues are merged-and-parked but not all Done — capping the parent at the least-advanced sub-issue state ("${states[parentState]}").`,
  );
}

/** Runtime guard for the parsed stdin payload — see the `main()` call site. */
export function isReconcileInputShape(value: unknown): value is ReconcileInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  // Both transports always supply `name` when using the object form (see
  // `LabelLike`'s own doc comment) — a nameless `{}` is unreadable, not a
  // legitimately absent label, so it must fail this shape check rather than
  // silently surviving into `labelName()`'s `?? ''` fallback. Letting it
  // through previously meant a genuinely malformed `manual-ops`/tail label
  // read as an empty string — indistinguishable from "not manual-ops" — and
  // bypassed the parent-completion cap it exists to enforce instead of
  // refusing the whole input as invalid.
  const isLabelLike = (l: unknown): l is LabelLike =>
    typeof l === "string" ||
    (typeof l === "object" &&
      l !== null &&
      !Array.isArray(l) &&
      typeof (l as Record<string, unknown>).name === "string");
  const isLabelArray = (x: unknown): x is LabelLike[] =>
    Array.isArray(x) && x.every(isLabelLike);
  const isState = (x: unknown): boolean => {
    if (x === undefined) return true;
    if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
    const s = x as Record<string, unknown>;
    return (
      (s.name === undefined || typeof s.name === "string") &&
      (s.type === undefined || typeof s.type === "string")
    );
  };
  // `isState` only checks that PRESENT fields are well-typed — it says
  // nothing about whether the state carries any actual information.
  // `undefined`, `{}`, and `{ name: '', type: '' }` all pass it, and
  // `classifyChildState` defaults every one of them to "incomplete" (neither
  // a known type nor a name pattern matches an absent/empty value). Paired
  // with a tail label, that let a child we have ZERO readable state for
  // drive an `extract_and_close_eligible` verdict — first via a missing
  // `state` key, then via a present-but-empty one. Both are the same
  // underlying gap: nothing here actually asserts the state is READABLE, not
  // just well-shaped when present.
  //
  // A non-empty `type` alone isn't enough either: `{ name: '', type:
  // 'unknown' }` has a non-empty `type` string, but `'unknown'` is never a
  // real Linear state type (it isn't in `KNOWN_STATE_TYPES` — it's
  // `get_issue.ts`'s OWN sentinel for "the type itself was unreadable"), so
  // this predicate still passed a state neither field actually confirms
  //. Require the type to be one
  // `classifyChildState` actually recognizes, or the name to be non-blank.
  //
  // That name-non-blank branch has its own gap, though: `get_issue.ts`'s
  // OTHER sentinel — `{ name: 'Unknown', type: 'unknown' }`, emitted when
  // BOTH fields are absent — has a non-blank `name` ("Unknown" itself is a
  // non-empty string), so it satisfied the name check despite being the
  // exact pair SKILL.md's own `isUnreadableState` treats as unreadable. The
  // two checks must agree on what counts as unreadable, or a child fetch
  // that fails one specific way passes this shared input validator only to
  // be correctly rejected downstream by the other.
  const isUnreadableSentinel = (name: unknown, type: unknown): boolean =>
    name === "Unknown" && type === "unknown";
  const hasReadableState = (x: unknown): boolean => {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
    const s = x as Record<string, unknown>;
    if (isUnreadableSentinel(s.name, s.type)) return false;
    return (
      (typeof s.name === "string" && s.name.trim().length > 0) ||
      (typeof s.type === "string" &&
        KNOWN_STATE_TYPES.has(s.type.toLowerCase()))
    );
  };
  const isChild = (c: unknown): c is ReconcileChildInput =>
    typeof c === "object" &&
    c !== null &&
    !Array.isArray(c) &&
    ((c as Record<string, unknown>).nativeType == null ||
      typeof (c as Record<string, unknown>).nativeType === "string") &&
    isState((c as Record<string, unknown>).state) &&
    hasReadableState((c as Record<string, unknown>).state) &&
    ((c as Record<string, unknown>).labels === undefined ||
      isLabelArray((c as Record<string, unknown>).labels)) &&
    ((c as Record<string, unknown>).pullRequest === undefined ||
      (LINKED_PR_STATES as readonly unknown[]).includes(
        (c as Record<string, unknown>).pullRequest,
      ));

  if (v.parentNativeType != null && typeof v.parentNativeType !== "string")
    return false;
  if (v.parentIsEpic !== undefined && typeof v.parentIsEpic !== "boolean")
    return false;
  if (v.found !== undefined && typeof v.found !== "boolean") return false;
  if (v.truncated !== undefined && typeof v.truncated !== "boolean")
    return false;
  if (!isLabelArray(v.parentLabels)) return false;
  if (!Array.isArray(v.children) || !v.children.every(isChild)) return false;
  return v.acceptance === undefined || isAcceptanceFact(v.acceptance);
}

function isAcceptanceFact(value: unknown): value is EpicAcceptanceFact {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const a = value as Record<string, unknown>;
  return (
    typeof a.waived === "boolean" &&
    (a.unread === undefined || typeof a.unread === "boolean") &&
    (a.detail === undefined || typeof a.detail === "string") &&
    (a.verdict === null ||
      (typeof a.verdict === "string" &&
        ACCEPTANCE_VERDICTS.includes(a.verdict)))
  );
}

// Bounds on the stdin read below:
// `readStdin` used to await EOF with no deadline and accumulate every chunk
// with no size cap. SKILL.md's Step 5a invocation pipes a machine-assembled
// temp file — normally tiny — but a stalled producer would otherwise hang
// this process indefinitely, and an oversized or runaway listing could
// exhaust memory before validation ever runs. Both are overridable via env
// var purely so the test suite can exercise them without a slow real wait;
// no production caller should ever need to.
//
// Parsed rather than passed straight through `Number(...)`: `Number('abc')`
// is `NaN`, and `total > NaN` is always `false`, so a typo'd byte-cap
// override would silently disable the cap entirely rather than falling back
// to the default; `setTimeout` with a `NaN` delay coerces to ~1ms in Node,
// so a typo'd timeout override would make every read fail almost instantly
// instead.
//
// The optional `max` REJECTS a too-large override back to `fallback`, a
// DIFFERENT failure mode than the invalid-input fallback above:
// `Number.isInteger` is true for any finite whole number regardless of
// magnitude (`Number.isInteger(1e100)` is `true`), so without a ceiling a
// byte-cap override like `1e100` passes the positive-integer check yet
// effectively disables the memory bound entirely. Clamping an over-`max` value
// to `max` would be wrong too: for `RECONCILE_STDIN_TIMEOUT_MS`, it turns a
// clearly-mistaken huge value into "wait up to Node's ~24.8-day setTimeout
// ceiling" instead of the intended 30-second default, i.e. the opposite of a
// safety bound. These are protective ceilings against a misconfiguration, not a
// "use as much as is allowed" request, so out-of-range in EITHER direction (too
// small/invalid, or too large) means the override is not trustworthy and
// `fallback` is what a caller actually gets.
export function positiveIntEnv(
  name: string,
  fallback: number,
  max?: number,
): number {
  const n = Number(process.env[name]);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return max !== undefined && n > max ? fallback : n;
}
// 1 GiB: far more than any real listing could ever need (the default is
// 10MiB), but still small enough to bound memory exhaustion from a malformed
// override.
const MAX_STDIN_BYTES_CEILING = 1024 * 1024 * 1024;
const MAX_STDIN_BYTES = positiveIntEnv(
  "RECONCILE_MAX_STDIN_BYTES",
  10 * 1024 * 1024,
  MAX_STDIN_BYTES_CEILING,
);
// Node's setTimeout coerces a delay past its 32-bit signed max (2147483647ms,
// ~24.8 days) down to ~1ms instead of rejecting it, so an override above that
// ceiling would make every read fail almost instantly.
const NODE_MAX_TIMEOUT_MS = 2_147_483_647;
const STDIN_TIMEOUT_MS = positiveIntEnv(
  "RECONCILE_STDIN_TIMEOUT_MS",
  30_000,
  NODE_MAX_TIMEOUT_MS,
);

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
      fn();
    };
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_STDIN_BYTES) {
        settle(() =>
          reject(
            new Error(
              `stdin exceeded ${MAX_STDIN_BYTES} bytes without completing`,
            ),
          ),
        );
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () =>
      settle(() => resolve(Buffer.concat(chunks).toString("utf8")));
    const onError = (err: Error) => settle(() => reject(err));
    const timer = setTimeout(() => {
      settle(() =>
        reject(new Error(`stdin read exceeded ${STDIN_TIMEOUT_MS}ms`)),
      );
      process.stdin.destroy();
    }, STDIN_TIMEOUT_MS);

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
  });
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2), {
    flags: [],
    values: ["input"],
    noPositional: true,
    usage:
      "Usage: reconcile_parent_status.ts [--input <file>] (otherwise ReconcileInput JSON on stdin)",
  });
  if (!parsed.ok) {
    console.error(parsed.message);
    return 2;
  }

  const raw = await readJsonInput(parsed.args.values.get("input"), readStdin);
  if (raw === INVALID_JSON_INPUT) return 1;
  const input = isAnswersInput(raw) ? listingFromAnswers(raw) : raw;

  if (!isReconcileInputShape(input)) {
    console.error(
      "input is not a valid ReconcileInput: expected { found?, truncated?, parentLabels: [], children: [{ state?, labels?, pullRequest? }], acceptance?: { verdict, waived } }, or the tracker's answers { issue, parent, children: { <key>: answer }, complete, comments? }",
    );
    return 1;
  }

  // The overlay is required, like every other tracker script: run from the
  // wrong directory, defaults would silently miss the consumer's own
  // manual-operations label and could set a parent to done.
  let vocabulary: ReconcileVocabulary;
  let typed: boolean;
  try {
    const config = ownTrackerConfig();
    // Linear has no issue types: there `epic_types` marks nothing.
    typed = config.adapter !== "linear";
    vocabulary = {
      labels: config.labels,
      states: config.states,
      statesByType: config.adapter === "jira" ? config.jira.statesByType : {},
      postMergeState: parsePostMerge(readOverlay()).state,
    };
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const listing = isAnswersInput(raw)
    ? withEpicFact(input, vocabulary.labels, typed)
    : input;
  console.log(JSON.stringify(reconcileParentStatus(listing, vocabulary)));
  return 0;
}

if (import.meta.main) runEntry(main);
