/**
 * Pure model, validation, verify-then-park decision rules, and takeover-ledger
 * helpers for per-fingerprint fix-dependent summary-finding answer history.
 *
 * Kept separate from `summary-answers.ts` (the `drive-state.ts` command
 * handlers) so `schema.ts`, `optional-fields.ts`, and `ledger.ts` import these
 * types and predicates without pulling in `park-admission.ts` or
 * `park-person.ts` (which import `ledger.ts` back).
 */
import type { ParkedDecision } from "../../../../../../../plugin/shared/decisions/park.ts";
import {
  isGitSha,
  short,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import type { ReviewerPosition } from "../reviewer-position.ts";
import { fixAnswerCounts } from "../summary-addressed.ts";
import { MARKER_SAFE_FINGERPRINT } from "../../../../../../../plugin/shared/review-summary/finding-fingerprint.ts";

/** One recorded fix-dependent summary-finding answer on a specific head. */
export interface SummaryAnswerRecord {
  /** Full 40-character lowercase hex SHA-1 head the answer was posted for. */
  head: string;
  /** Whether the finding's fix was verified against the working tree at `head`. */
  verified: boolean;
}

/** Per-fingerprint history of fix-dependent summary-finding answers. */
export type SummaryAnswerHistory = Record<string, SummaryAnswerRecord[]>;

/** What `cut` names when the ledger size cut dropped summary-answer history. */
export const SUMMARY_ANSWERS_CUT = "the summary-finding answer history";
export const OLDER_SUMMARY_ANSWERS_CUT =
  "the older summary-finding answer history";

/** Whether `v` is a well-formed `SummaryAnswerRecord`. */
function isSummaryAnswerRecord(v: unknown): v is SummaryAnswerRecord {
  return (
    isRecord(v) &&
    typeof v.head === "string" &&
    isGitSha(v.head) &&
    typeof v.verified === "boolean"
  );
}

/** Whether `v` is absent or a well-formed `SummaryAnswerHistory` map. */
export function isOptionalSummaryAnswers(v: unknown): boolean {
  if (v === undefined) return true;
  if (!isRecord(v)) return false;
  for (const [fp, entries] of Object.entries(v)) {
    if (!MARKER_SAFE_FINGERPRINT.test(fp)) return false;
    if (!Array.isArray(entries) || !entries.every(isSummaryAnswerRecord))
      return false;
  }
  return true;
}

/** Return a deep copy of `history` so callers never share mutable entry arrays. */
export function cloneSummaryAnswers(
  history: SummaryAnswerHistory,
): SummaryAnswerHistory {
  const out: SummaryAnswerHistory = {};
  for (const [fp, entries] of Object.entries(history)) {
    out[fp] = entries.map((e) => ({ head: e.head, verified: e.verified }));
  }
  return out;
}

/** Record `(head, verified)` for `fingerprint`, updating an existing entry for the same head in place. */
export function recordSummaryAnswerInHistory(
  history: SummaryAnswerHistory | undefined,
  fingerprint: string,
  record: SummaryAnswerRecord,
): SummaryAnswerHistory {
  const existing = history?.[fingerprint] ?? [];
  const index = existing.findIndex((entry) => entry.head === record.head);
  const nextEntries =
    index === -1
      ? [...existing, { head: record.head, verified: record.verified }]
      : existing.map((entry, i) =>
          i === index
            ? { head: record.head, verified: record.verified }
            : entry,
        );
  return {
    ...(history ?? {}),
    [fingerprint]: nextEntries,
  };
}

/** Distinct heads at which `fingerprint`'s fix was verified against the tree. */
export function verifiedHeadsFor(
  history: SummaryAnswerHistory | undefined,
  fingerprint: string,
): string[] {
  const entries = history?.[fingerprint] ?? [];
  return [...new Set(entries.filter((e) => e.verified).map((e) => e.head))];
}

export interface SummaryReemissionInput {
  fingerprint: string;
  currentHead: string;
  currentVerified: boolean;
  history: readonly SummaryAnswerRecord[];
  bodySourced: boolean;
  reviewerPosition?: (sha: string) => ReviewerPosition;
  backlogFingerprints?: ReadonlySet<string>;
  winddownDeferred?: ReadonlySet<string>;
  reviewedSha?: string;
}

export type SummaryReemissionDecision =
  | {
      action: "park";
      trigger: "twice-verified" | "body-uncountable";
      verifiedHeads: string[];
      currentHead: string;
      reason: string;
    }
  | {
      action: "actionable";
      reason: string;
    }
  | {
      action: "answer";
      reason: string;
    };

/**
 * Decide whether a re-emitted summary finding should be parked (with its
 * verification history as its reason), kept actionable (when current-tree
 * verification failed), or answered normally.
 */
export function decideSummaryReemission(
  input: SummaryReemissionInput,
): SummaryReemissionDecision {
  if (!input.currentVerified) {
    return {
      action: "actionable",
      reason: `Fix verification failed on ${short(input.currentHead)}; summary finding ${input.fingerprint} stays actionable.`,
    };
  }
  const verifiedHeads = [
    ...new Set(input.history.filter((e) => e.verified).map((e) => e.head)),
  ];
  if (verifiedHeads.length >= 2) {
    const heads = verifiedHeads.map(short).join(", ");
    return {
      action: "park",
      trigger: "twice-verified",
      verifiedHeads,
      currentHead: input.currentHead,
      reason: `Summary finding ${input.fingerprint} was verified fixed at ${verifiedHeads.length} distinct heads (${heads}) and still verifies on ${short(input.currentHead)}, yet the reviewer re-emitted it.`,
    };
  }
  if (input.bodySourced && verifiedHeads.length > 0) {
    const position: (sha: string) => ReviewerPosition =
      input.reviewerPosition ??
      ((sha) =>
        input.reviewedSha !== undefined && sha === input.reviewedSha
          ? "at"
          : "past");
    const countOpts = {
      ...(input.backlogFingerprints === undefined
        ? {}
        : { backlogFingerprints: input.backlogFingerprints }),
      ...(input.winddownDeferred === undefined
        ? {}
        : { winddownDeferred: input.winddownDeferred }),
    };
    const uncountable = verifiedHeads.filter(
      (head) =>
        position(head) === "at" &&
        !fixAnswerCounts(input.fingerprint, head, "at", countOpts),
    );
    if (uncountable.length > 0) {
      const heads = uncountable.map(short).join(", ");
      return {
        action: "park",
        trigger: "body-uncountable",
        verifiedHeads,
        currentHead: input.currentHead,
        reason: `Body-sourced summary finding ${input.fingerprint} has a verified answer at ${heads} that cannot count at its reviewed head and still verifies on ${short(input.currentHead)}.`,
      };
    }
  }
  return {
    action: "answer",
    reason: `Summary finding ${input.fingerprint} has ${verifiedHeads.length} verified head(s) and remains eligible for an answer.`,
  };
}

/** Build the `parked-decision/v1` record for a verified re-emitted summary finding. */
export function summaryFixParkDecision(
  pr: string,
  fingerprint: string,
  disposition: Extract<SummaryReemissionDecision, { action: "park" }>,
  findingReason?: string,
): ParkedDecision {
  const heads = disposition.verifiedHeads.map(short).join(", ");
  const current = short(disposition.currentHead);
  const question =
    disposition.trigger === "twice-verified"
      ? `Summary finding ${fingerprint} was verified fixed at ${disposition.verifiedHeads.length} distinct heads (${heads}) and still verifies on ${current}, yet the reviewer re-emitted it; how should PR #${pr} proceed?`
      : `Body-sourced summary finding ${fingerprint} has a verified answer at ${heads} that cannot count at its reviewed head and still verifies on ${current}; how should PR #${pr} proceed?`;
  const note =
    findingReason && findingReason.trim() !== ""
      ? ` Latest verification note: ${findingReason.trim().replace(/\s+/g, " ").slice(0, 400)}`
      : "";
  return {
    schema: "parked-decision/v1",
    class: "human-decision",
    call: {
      id: "a",
      question,
      options: [
        {
          id: "accept",
          name: "Accept verified fix",
          summary:
            "Treat the verified fix as complete and settle this summary finding as resolved by a person.",
          pay: [
            "Relies on tree verification rather than the reviewer dropping the re-emitted finding.",
          ],
        },
        {
          id: "rework",
          name: "Re-examine and rework",
          summary:
            "Re-open the finding on the next pass to change the implementation or file a follow-up.",
          pay: ["Another review round and code or scope change."],
        },
      ],
      recommended: "accept",
      why: "The fix verified against the tree across the recorded head history and still verifies on the current head, so posting another identical answer will not retire the reviewer's re-emission.",
    },
    steps: [
      "Inspect the verified fix against the summary finding, then answer this parked decision.",
    ],
    alreadyDone: `${disposition.reason}${note}`,
  };
}

/** Whether `cut` records that summary-answer history was trimmed or dropped. */
function hasSummaryAnswersCut(cut: readonly string[]): boolean {
  return cut.some(
    (c) => c === SUMMARY_ANSWERS_CUT || c === OLDER_SUMMARY_ANSWERS_CUT,
  );
}

function totalEntries(history: SummaryAnswerHistory): number {
  let n = 0;
  for (const entries of Object.values(history)) n += entries.length;
  return n;
}

/** Drop `verified: false` entries first, keeping every verified head intact when possible. */
function withoutUnverified(history: SummaryAnswerHistory): {
  next: SummaryAnswerHistory;
  changed: boolean;
} {
  const next: SummaryAnswerHistory = {};
  let changed = false;
  for (const [fp, entries] of Object.entries(history)) {
    const kept = entries.filter((e) => e.verified);
    if (kept.length !== entries.length) changed = true;
    if (kept.length > 0) next[fp] = kept;
  }
  return { next, changed };
}

/** Drop one oldest entry from the fingerprint holding the most entries. */
function dropOldestEntry(history: SummaryAnswerHistory): SummaryAnswerHistory {
  let targetFp = "";
  let maxLen = 0;
  for (const [fp, entries] of Object.entries(history)) {
    if (entries.length > maxLen) {
      maxLen = entries.length;
      targetFp = fp;
    }
  }
  const next = cloneSummaryAnswers(history);
  const entries = next[targetFp];
  if (entries === undefined || entries.length <= 1) delete next[targetFp];
  else next[targetFp] = entries.slice(1);
  return next;
}

/**
 * Trim `summaryAnswers` until the rendered ledger fits `limit`, dropping
 * unverified records first and oldest records next while disclosing every loss
 * in `cut`.
 */
export function cutSummaryAnswersToFit<
  L extends { summaryAnswers?: SummaryAnswerHistory; cut: string[] },
>(
  ledger: L,
  limit: number,
  measure: (candidate: L) => { body: string; bytes: number },
): { ledger: L; body: string } | { ledger: L } {
  const initial = ledger.summaryAnswers;
  if (initial === undefined || totalEntries(initial) === 0) return { ledger };
  const cutBefore = ledger.cut.filter(
    (c) => c !== SUMMARY_ANSWERS_CUT && c !== OLDER_SUMMARY_ANSWERS_CUT,
  );
  const candidate = (next: SummaryAnswerHistory, cutLabel: string): L => ({
    ...ledger,
    ...(totalEntries(next) === 0
      ? { summaryAnswers: undefined }
      : { summaryAnswers: next }),
    cut: [...cutBefore, cutLabel],
  });

  let history = cloneSummaryAnswers(initial);
  let current = ledger;
  const tryHistory = (
    next: SummaryAnswerHistory,
  ): { ledger: L; body: string } | null => {
    history = next;
    const label =
      totalEntries(history) === 0
        ? SUMMARY_ANSWERS_CUT
        : OLDER_SUMMARY_ANSWERS_CUT;
    current = candidate(history, label);
    const measured = measure(current);
    return measured.bytes <= limit
      ? { ledger: current, body: measured.body }
      : null;
  };
  const stripped = withoutUnverified(history);
  if (stripped.changed) {
    const fitted = tryHistory(stripped.next);
    if (fitted !== null) return fitted;
  }
  while (totalEntries(history) > 0) {
    const fitted = tryHistory(dropOldestEntry(history));
    if (fitted !== null) return fitted;
  }
  return { ledger: current };
}

/** Seed `summaryAnswers` and `summaryAnswersLost` from a takeover ledger. */
export function seedSummaryAnswers(
  local: {
    rounds: number;
    summaryAnswers?: SummaryAnswerHistory;
    summaryAnswersLost?: boolean;
  },
  ledger: {
    round: number;
    summaryAnswers?: SummaryAnswerHistory;
    cut: readonly string[];
  },
): {
  summaryAnswers?: SummaryAnswerHistory;
  summaryAnswersLost?: true;
} {
  const rewound = ledger.round < local.rounds;
  const wasCut = hasSummaryAnswersCut(ledger.cut);
  if (ledger.summaryAnswers !== undefined) {
    return {
      summaryAnswers: cloneSummaryAnswers(ledger.summaryAnswers),
      ...(wasCut ? { summaryAnswersLost: true } : {}),
    };
  }
  if (wasCut) {
    return { summaryAnswers: {}, summaryAnswersLost: true };
  }
  if (rewound) {
    return {};
  }
  // An older ledger written before `summaryAnswers` existed carries neither
  // the map nor a truncation marker: keep any clone-local history intact.
  return {
    ...(local.summaryAnswers === undefined
      ? {}
      : { summaryAnswers: cloneSummaryAnswers(local.summaryAnswers) }),
    ...(local.summaryAnswersLost === true ? { summaryAnswersLost: true } : {}),
  };
}
