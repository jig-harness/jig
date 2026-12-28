/**
 * `drive-state.ts` command handlers for recording per-fingerprint fix-dependent
 * summary-finding answer history and atomically parking verified re-emitted
 * findings. Pure types, validation, decision rules, and ledger helpers live in
 * `summary-answer-model.ts`.
 */
import {
  fail,
  isGitSha,
  printCliErr,
  writeCliStdout,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { currentIso } from "../../../../../../../plugin/shared/time.ts";
import { decisionDigest } from "../../../../shared/decisions/digest.ts";
import { reviewerPosition } from "../reviewer-position.ts";
import { MARKER_SAFE_FINGERPRINT } from "../../../../../../../plugin/shared/review-summary/finding-fingerprint.ts";
import {
  parkAdmissionContext,
  parkAdmissionProblem,
} from "./park-admission.ts";
import { resolveParkPerson } from "./park-person.ts";
import type { DriveState } from "./schema.ts";
import type { StateStore } from "./store.ts";
import {
  decideSummaryReemission,
  recordSummaryAnswerInHistory,
  summaryFixParkDecision,
  verifiedHeadsFor,
} from "./summary-answer-model.ts";

export {
  decideSummaryReemission,
  recordSummaryAnswerInHistory,
  summaryFixParkDecision,
  verifiedHeadsFor,
};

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
  const { fingerprint, head, verified, onlyIfMissing } = input;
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
  if (onlyIfMissing !== undefined && typeof onlyIfMissing !== "boolean")
    fail(2, "record-summary-answer: onlyIfMissing must be true or false");
  // Check for a prior record under the same lock as the write, so retrying
  // a delivered comment cannot overwrite an explicitly updated verification.
  // Write directly under the store lock without regenerating `.context/pr-drive-<PR>.md`:
  // the handoff does not render `summaryAnswers`, and creating `.context/` inside
  // a tree that does not gitignore it would dirty the checkout for the next
  // `answer-summary-finding.ts` clean-tree check.
  await store.locked(async () => {
    const { state } = store.read();
    if (
      onlyIfMissing &&
      state.summaryAnswers?.[fingerprint]?.some((entry) => entry.head === head)
    )
      return;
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

interface ParkVerifiedInput {
  fingerprint: string;
  head: string;
  verified: boolean;
  bodySourced: boolean;
  reviewedSha?: string;
  reason?: string;
  path?: string;
  backlogFingerprints?: Set<string>;
  winddownDeferred?: Set<string>;
}

function parseOptionalParkMeta(input: Record<string, unknown>) {
  const { reviewedSha, reason, path } = input;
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
  return {
    ...(reviewedSha === undefined ? {} : { reviewedSha }),
    ...(reason === undefined ? {} : { reason }),
    ...(path === undefined ? {} : { path }),
    ...(backlogFingerprints === undefined ? {} : { backlogFingerprints }),
    ...(winddownDeferred === undefined ? {} : { winddownDeferred }),
  };
}

function parseParkVerifiedInput(raw: string): ParkVerifiedInput {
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
  const { fingerprint, head, verified, bodySourced } = input;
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
  return {
    fingerprint,
    head,
    verified,
    bodySourced,
    ...parseOptionalParkMeta(input),
  };
}

/**
 * `drive-state.ts park-verified-finding [PR]`: atomically verify preconditions
 * against durable `summaryAnswers` and park a re-emitted summary finding with
 * its verification history as its reason instead of posting another answer.
 *
 * Parking skips posting an answer, so it does not append `head` to
 * `summaryAnswers`: only posted answers belong in the history that
 * `decideSummaryReemission` counts.
 */
export async function parkVerifiedFindingCommand(
  store: StateStore,
  raw: string,
  pr: string,
): Promise<number> {
  const {
    fingerprint,
    head,
    verified,
    bodySourced,
    reviewedSha,
    reason,
    path,
    backlogFingerprints,
    winddownDeferred,
  } = parseParkVerifiedInput(raw);

  const position = (sha: string) => reviewerPosition(sha, reviewedSha);
  const requireParkDecision = (state: DriveState) => {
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
    return decision;
  };

  // Pre-check before any forge lookup for person/ledger capacity.
  const preDecision = requireParkDecision(store.read().state);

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
    const decision = requireParkDecision(state);
    trigger = decision.trigger;
    const existing = state.parked.find((p) => p.key === fingerprint);
    if (existing !== undefined) {
      parkedReason = existing.reason;
      printCliErr(
        `park-verified-finding: '${fingerprint}' is already parked — keeping existing park record.`,
      );
      return state;
    }
    const framed = summaryFixParkDecision(pr, fingerprint, decision, reason);
    parkedReason = framed.call.question;
    const next: DriveState = {
      ...state,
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
