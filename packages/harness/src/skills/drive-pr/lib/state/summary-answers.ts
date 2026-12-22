/**
 * Per-fingerprint history of fix-dependent summary-finding answers and the
 * verify-then-park terminal rule for re-emitted findings.
 *
 * A fix-dependent answer (`accepted` or `moot`) expires once the reviewer moves
 * past its head, and a body-sourced finding (outside `backlogFingerprints`)
 * answered at the reviewed head never counts at all. Recording each answer's
 * head and whether its fix was verified against the tree gives a re-emitted
 * finding a terminal path: once verified at two distinct heads — or body-sourced
 * with a verified answer that cannot count at its reviewed head — a finding
 * whose fix still verifies on the current tree is parked with that history as
 * its reason instead of answered again. One whose verification fails stays
 * actionable.
 */
import type { ParkedDecision } from "../../../../../../../plugin/shared/decisions/park.ts";
import {
  fail,
  isGitSha,
  printCliErr,
  short,
  writeCliStdout,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { currentIso } from "../../../../../../../plugin/shared/time.ts";
import { decisionDigest } from "../../../../shared/decisions/digest.ts";
import {
  reviewerPosition,
  type ReviewerPosition,
} from "../reviewer-position.ts";
import { fixAnswerCounts } from "../summary-addressed.ts";
import { MARKER_SAFE_FINGERPRINT } from "../summary-answer.ts";
import {
  parkAdmissionContext,
  parkAdmissionProblem,
} from "./park-admission.ts";
import { resolveParkPerson } from "./park-person.ts";
import type { DriveState } from "./schema.ts";
import type { StateStore } from "./store.ts";

/** One recorded fix-dependent summary-finding answer on a specific head. */
export interface SummaryAnswerRecord {
  /** Full 40-character lowercase hex SHA-1 head the answer was posted for. */
  head: string;
  /** Whether the finding's fix was verified against the working tree at `head`. */
  verified: boolean;
}

/** Per-fingerprint history of fix-dependent summary-finding answers. */
export type SummaryAnswerHistory = Record<string, SummaryAnswerRecord[]>;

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

interface SummaryReemissionInput {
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

/** `drive-state.ts record-summary-answer [PR]`: record one answer's head and verification flag. */
export async function recordSummaryAnswerCommand(
  store: StateStore,
  raw: string,
): Promise<number> {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    fail(
      2,
      'record-summary-answer reads JSON on stdin: {"fingerprint", "head", "verified"}',
    );
  }
  if (!isRecord(input))
    fail(2, "record-summary-answer: stdin is not a JSON object");
  const { fingerprint, head, verified } = input;
  if (
    typeof fingerprint !== "string" ||
    !MARKER_SAFE_FINGERPRINT.test(fingerprint)
  )
    fail(
      2,
      "record-summary-answer: fingerprint must match MARKER_SAFE_FINGERPRINT",
    );
  if (typeof head !== "string" || !isGitSha(head))
    fail(
      2,
      "record-summary-answer: head must be a 40-character lowercase hex SHA-1",
    );
  if (typeof verified !== "boolean")
    fail(2, "record-summary-answer: verified must be true or false");
  // Write directly under the store lock without regenerating `.context/pr-drive-<PR>.md`:
  // the handoff does not render `summaryAnswers`, and creating `.context/` inside
  // a tree that does not gitignore it would dirty the checkout for the next
  // `answer-summary-finding.ts` clean-tree check.
  await store.locked(async () => {
    const { state } = store.read();
    store.write({
      ...state,
      summaryAnswers: recordSummaryAnswerInHistory(
        state.summaryAnswers,
        fingerprint,
        { head, verified },
      ),
    });
  });
  return 0;
}

function optionalShaList(raw: unknown, field: string): Set<string> | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every((x) => typeof x === "string"))
    fail(
      2,
      `park-verified-finding: ${field} must be a string array when given`,
    );
  return new Set(raw);
}

/**
 * `drive-state.ts park-verified-finding [PR]`: atomically verify preconditions
 * against durable `summaryAnswers` and park a re-emitted summary finding with
 * its verification history as its reason instead of posting another answer.
 */
export async function parkVerifiedFindingCommand(
  store: StateStore,
  raw: string,
  pr: string,
): Promise<number> {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    fail(
      2,
      'park-verified-finding reads JSON on stdin: {"fingerprint", "head", "verified", "bodySourced", ...}',
    );
  }
  if (!isRecord(input))
    fail(2, "park-verified-finding: stdin is not a JSON object");
  const {
    fingerprint,
    head,
    verified,
    bodySourced,
    reviewedSha,
    reason,
    path,
  } = input;
  if (
    typeof fingerprint !== "string" ||
    !MARKER_SAFE_FINGERPRINT.test(fingerprint)
  )
    fail(
      2,
      "park-verified-finding: fingerprint must match MARKER_SAFE_FINGERPRINT",
    );
  if (typeof head !== "string" || !isGitSha(head))
    fail(
      2,
      "park-verified-finding: head must be a 40-character lowercase hex SHA-1",
    );
  if (typeof verified !== "boolean")
    fail(2, "park-verified-finding: verified must be true or false");
  if (typeof bodySourced !== "boolean")
    fail(2, "park-verified-finding: bodySourced must be true or false");
  if (
    reviewedSha !== undefined &&
    (typeof reviewedSha !== "string" || !/^[0-9a-f]{7,40}$/.test(reviewedSha))
  )
    fail(
      2,
      "park-verified-finding: reviewedSha must be a 7- to 40-character lowercase hex SHA when given",
    );
  if (reason !== undefined && typeof reason !== "string")
    fail(2, "park-verified-finding: reason must be a string when given");
  if (path !== undefined && typeof path !== "string")
    fail(2, "park-verified-finding: path must be a string when given");
  const backlogFingerprints = optionalShaList(
    input.backlogFingerprints,
    "backlogFingerprints",
  );
  const winddownDeferred = optionalShaList(
    input.winddownDeferred,
    "winddownDeferred",
  );

  const position = (sha: string) => reviewerPosition(sha, reviewedSha);

  // Pre-check before any forge lookup for person/ledger capacity.
  const preState = store.read().state;
  const preDecision = decideSummaryReemission({
    fingerprint,
    currentHead: head,
    currentVerified: verified,
    history: preState.summaryAnswers?.[fingerprint] ?? [],
    bodySourced,
    reviewerPosition: position,
    ...(reviewedSha === undefined ? {} : { reviewedSha }),
    ...(backlogFingerprints === undefined ? {} : { backlogFingerprints }),
    ...(winddownDeferred === undefined ? {} : { winddownDeferred }),
  });
  if (preDecision.action !== "park") {
    fail(2, `park-verified-finding: ${preDecision.reason}`);
  }

  const person = await resolveParkPerson(
    pr,
    fingerprint,
    "finding",
    path ?? "",
  );
  const capacity = await parkAdmissionContext(pr, store.stateDir);
  let parkedReason = "";
  let trigger: "twice-verified" | "body-uncountable" = preDecision.trigger;

  await store.update((state: DriveState) => {
    const decision = decideSummaryReemission({
      fingerprint,
      currentHead: head,
      currentVerified: verified,
      history: state.summaryAnswers?.[fingerprint] ?? [],
      bodySourced,
      reviewerPosition: position,
      ...(reviewedSha === undefined ? {} : { reviewedSha }),
      ...(backlogFingerprints === undefined ? {} : { backlogFingerprints }),
      ...(winddownDeferred === undefined ? {} : { winddownDeferred }),
    });
    if (decision.action !== "park") {
      fail(2, `park-verified-finding: ${decision.reason}`);
    }
    trigger = decision.trigger;
    const summaryAnswers = recordSummaryAnswerInHistory(
      state.summaryAnswers,
      fingerprint,
      { head, verified: true },
    );
    const existing = state.parked.find((p) => p.key === fingerprint);
    if (existing !== undefined) {
      parkedReason = existing.reason;
      printCliErr(
        `park-verified-finding: '${fingerprint}' is already parked — keeping existing park record.`,
      );
      return { ...state, summaryAnswers };
    }
    const framed = summaryFixParkDecision(pr, fingerprint, decision, reason);
    parkedReason = framed.call.question;
    const next: DriveState = {
      ...state,
      summaryAnswers,
      parked: [
        ...state.parked,
        {
          key: fingerprint,
          person,
          kind: "finding",
          reason: framed.call.question,
          class: "human-decision",
          decision: framed,
          digest: decisionDigest(framed),
          round: state.rounds,
          at: currentIso(),
        },
      ],
    };
    const admission = parkAdmissionProblem(next, framed, capacity);
    if (admission !== null) fail(2, `park-verified-finding: ${admission}`);
    return next;
  });

  writeCliStdout(
    `${JSON.stringify({ parked: true, key: fingerprint, trigger, reason: parkedReason })}\n`,
  );
  return 0;
}
