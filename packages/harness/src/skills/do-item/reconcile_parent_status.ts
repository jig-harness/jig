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
 *     jig skill do-item reconcile_parent_status --input reconcile-input.json
 *
 * Exit codes: 0 decided, 2 usage, 1 unreadable/invalid stdin or a missing/
 * invalid consumer overlay (the state names and labels come from it).
 */

import type { TrackerLabels } from "../../../../../plugin/shared/tracker-labels.ts";
import {
  classifyChildState,
  KNOWN_STATE_TYPES,
  stateNameEquals,
} from "../../shared/pickup/child-state.ts";
import { ownTrackerConfig } from "../../../../../plugin/shared/tracker/config.ts";
import { statesForType } from "../../../../../plugin/shared/tracker/jira/state-maps.ts";
import type { StateMap } from "../../../../../plugin/shared/tracker/port.ts";
import {
  parsePostMerge,
  type PostMergeState,
} from "../../shared/pickup/post-merge.ts";
import { readOverlay } from "../../../../../plugin/shared/consumer.ts";
import {
  readJsonInput,
  INVALID_JSON_INPUT,
} from "../../../../../plugin/shared/json-input.ts";
import {
  ACCEPTANCE_VERDICTS,
  childDisposition,
  DEFAULT_VOCABULARY,
  type EpicAcceptanceFact,
  labelName,
  type LabelLike,
  nameTrustworthyForParkedCheck,
  type ParentState,
  type ReconcileChildInput,
  type ReconcileDecision,
  type ReconcileInput,
  type ReconcileVerdict,
  type ReconcileVocabulary,
  readsAsPrOpen,
} from "../../shared/pickup/epic-child.ts";
import { parseArgs } from "../../../../../plugin/shared/pickup/cli.ts";
import { LINKED_PR_STATES } from "../../shared/pickup/linked-pr.ts";
import {
  isAnswersInput,
  listingFromAnswers,
  withEpicFact,
} from "./lib/reconcile-answers.ts";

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
const PARKED_ACTIVE_STATES = ["in_review", "ops_pending"] as const;

/** Least → most advanced, for capping the parent at its least-advanced open sub-issue. */
const STATE_LADDER = ["in_progress", "in_review", "ops_pending"] as const;

function extractTailReason(
  labels: TrackerLabels,
  states: StateMap,
  postMergeState: PostMergeState,
  parentHasManualOps: boolean,
): string {
  const lead = "Every remaining incomplete sub-issue is an extractable tail";
  const sweep =
    "A person closes the epic later, with the sweep, on an ACCEPT-WITH-FOLLOWUPS verdict from /jig:accept-epic (epic-sweep.ts --settle-followups) or a recorded human waiver (its --accept): on their confirmation the sweep extracts each tail, links and comments it back to this epic, moves it to its standing destination and closes the epic.";
  if (parentHasManualOps)
    return `${lead}, but the PARENT itself carries ${labels.manualOps}. Now: leave the epic open and transition it to "${states.ops_pending}", where it stays until its own operator checklist clears or the sweep records its steps on the standing list. ${sweep}`;
  if (postMergeState !== "done")
    return `${lead}. Now: leave the epic open and transition it to do_item.post_merge_state "${states[postMergeState]}". ${sweep}`;
  return `${lead}. Now: leave the epic open. ${sweep}`;
}

/**
 * The closing path an epic with open ordinary sub-issues may already have.
 * The reconciler cannot tell whether the verdict still describes the epic, so
 * the outcome stays the sub-issues' own and the sweep checks the verdict.
 */
function settlementNote(input: ReconcileInput): string {
  return input.parentIsEpic !== false &&
    input.acceptance?.unread !== true &&
    input.acceptance?.verdict === "ACCEPT-WITH-FOLLOWUPS"
    ? " The epic's newest acceptance verdict is ACCEPT-WITH-FOLLOWUPS: a person may instead close it with epic-sweep.ts --settle-followups, which moves the open sub-issues out and refuses when the epic changed since the verdict. Report that choice."
    : "";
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
      "The epic's newest acceptance verdict is ACCEPT-WITH-FOLLOWUPS: its main promise works and follow-ups remain. A person closes it with epic-sweep.ts --settle-followups, which records what is left and closes the epic on their confirmation. Leave the epic open until then.",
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

/** Whether the parent's state, where the input carries it, is a completed one. */
const isCompletedParent = (input: ReconcileInput, states: StateMap): boolean =>
  input.parentState !== undefined &&
  classifyChildState(input.parentState, states) === "completed";

const reopenReason = (states: StateMap): string =>
  `The parent is completed while it still has open sub-issues — the merge or tracker integration closed it ahead of them. Revert it: transition the parent back to in_progress ("${states.in_progress}") and comment that it was closed while its sub-issues are still open.`;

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

  if (isCompletedParent(input, states))
    return decide("reopen_parent", "in_progress", reopenReason(states));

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
      `At least one sub-issue is still in progress/todo/blocked — keep the parent "${states.in_progress}" and continue with Step 4b.${unmerged}${settlementNote(input)}`,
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
    `All sub-issues are merged-and-parked but not all Done — capping the parent at the least-advanced sub-issue state ("${states[parentState]}").${settlementNote(input)}`,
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
  // Absent means the caller did not read it; present, it must be readable.
  const isOptionalState = (x: unknown): boolean =>
    x === undefined || (isState(x) && hasReadableState(x));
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
  if (!isOptionalState(v.parentState)) return false;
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

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    flags: [],
    values: ["input"],
    noPositional: true,
    usage:
      "Usage: jig skill do-item reconcile_parent_status [--input <file>] (otherwise ReconcileInput JSON on stdin)",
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
      "input is not a valid ReconcileInput: expected { found?, truncated?, parentLabels: [], parentState?, children: [{ state?, labels?, pullRequest? }], acceptance?: { verdict, waived } }, or the tracker's answers { issue, parent, children: { <key>: answer }, complete, comments? }",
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
