/**
 * The answers to a reviewer's summary-only findings, as a comment carries
 * them: the marker payload grammar and the outcome vocabulary. Whose comment
 * counts, and until when an answer stands, is the reader's to decide.
 */
import {
  ADDRESSED_MARKER,
  ANSWER_VERIFIED_COMMENT,
  summaryAnswerBlocks,
} from "../summary-answer-blocks.ts";

/**
 * Marker a driver writes to record that a summary finding has been answered.
 *
 * A FIX-DEPENDENT answer carries the SHA its fix landed on, and the reviewer
 * round it was posted in (`<fingerprint>@<sha>#<round>`); a durable one carries
 * the bare fingerprint. See `collectAddressed` for why the two are not
 * interchangeable. The round records when the answer was posted; no rule
 * reads it to decide whether the answer still stands.
 */
export interface MarkerPayload {
  fingerprint: string;
  /** `''` for a durable marker, which names no head. */
  sha: string;
  /** The reviewer round the marker was posted in; null when it carries none. */
  round: number | null;
}

/**
 * Split a marker's payload into its parts — the ONE parser, shared by
 * `collectAddressed` and `findExactMarkers`.
 *
 * Shared rather than duplicated because the two ask different questions of the
 * same bytes ("is this finding still open" vs "would posting this duplicate an
 * existing comment"), and a grammar that drifts between them means a driver
 * writes markers one of them can no longer read — the finding then either never
 * retires or gets answered twice.
 *
 * Suffixes are stripped OUTSIDE-IN — round, then SHA — because that is the
 * order they were added in and the only order that keeps an older, roundless
 * marker parsing identically. A payload whose `#` suffix is not all digits is
 * NOT a round, so it stays part of the SHA and the marker simply fails to match
 * any real head: fail-closed, in the direction that costs a re-answer rather
 * than a suppressed live finding.
 *
 * A round suffix is only ever stamped on the fix-dependent `@sha` shape
 * (`answer-summary-finding.ts`'s `roundSuffix` rides along on `suffix`, which
 * is empty for a durable marker) — so an all-digit `#` suffix with no `@`
 * anywhere before it is not a round either, for the same reason a non-digit
 * one isn't: nothing produces that shape, and treating it as one would strip
 * a real trailing `#7` off a durable marker's fingerprint before the SHA check
 * ever sees it, silently mis-keying the marker.
 *
 * That `@` must also have a NONEMPTY sha after it, not merely be present
 * somewhere earlier in the payload: `abc@#7` has an `@`, but nothing between
 * it and the `#`, so stripping `#7` as a round would leave `abc@` — an EMPTY
 * sha — which the fingerprint/sha split below reads back as sha `''`, the
 * exact shape `collectAddressed` treats as a bare, DURABLE marker. That
 * silently coerces a malformed fix-dependent attempt into a permanent answer
 * for `abc`, the same mis-keying this round-suffix guard exists to prevent
 *. Requiring the last `@` before the `#`
 * to be followed by at least one character closes this the same way: the
 * round is not stripped, so `abc@#7` falls through to the ordinary fingerprint
 * fingerprint/sha split — a NONEMPTY sha `'#7'` that matches no real head,
 * fail-closed in the same direction as the non-digit case above.
 */
export function parseMarkerPayload(raw: string): MarkerPayload {
  const hash = raw.lastIndexOf("#");
  const roundPart = hash === -1 ? "" : raw.slice(hash + 1);
  const beforeHash = hash === -1 ? "" : raw.slice(0, hash);
  const at = beforeHash.lastIndexOf("@");
  const round =
    at !== -1 && at < beforeHash.length - 1 && /^\d+$/.test(roundPart)
      ? Number.parseInt(roundPart, 10)
      : null;
  const rest = round === null ? raw : beforeHash;
  const restAt = rest.lastIndexOf("@");
  return {
    fingerprint: restAt === -1 ? rest : rest.slice(0, restAt),
    sha: restAt === -1 ? "" : rest.slice(restAt + 1),
    round,
  };
}
/**
 * The closed outcome vocabulary, as `answer-summary-finding.ts` composes it and
 * `reply-to-thread.ts` enforces it: bold, lowercase, the body's literal opening.
 *
 * Anchored with no leading whitespace and with the `—` separator required,
 * because that is the exact prefix the sanctioned producer emits
 * (`**${outcome}** — ${reason}`) and the exact prefix `reply-to-thread.ts`
 * enforces on a thread reply. Tolerating indentation admitted a comment that
 * merely SHOWS the grammar — a trusted collaborator pasting an indented worked
 * example carrying both a token and a fingerprint marker — as a real answer,
 * retiring the finding from `unaddressed` with nobody having dispositioned it.
 *
 * A hand-written answer in a near-miss shape fails to match and the finding
 * stays open, which is the correct direction: it costs a re-answer through the
 * script, not a silently suppressed live finding.
 */
const OUTCOME_OPENER = /^\*\*(accepted|rejected|wont-fix|deferred|moot)\*\* —/;

/**
 * The outcome a comment opens with, or null if it is not an answer at all.
 *
 * Trust is necessary but not sufficient: the comment must also BE an answer.
 * A trusted collaborator who merely quotes or documents a marker — pasting a
 * worked example into a design note, say — would otherwise retire the finding
 * from `unaddressed` without anyone having dispositioned it, and the drive
 * converges over live work.
 *
 * Requiring the outcome opener makes the marker meaningful rather than merely
 * present, and reuses the vocabulary the replies are already scored on, so an
 * answer that counts here is exactly an answer that counts in the sample. The
 * token itself is then load-bearing a second time, in `collectAddressed`.
 */
export function outcomeOf(body: string): string | null {
  return body.match(OUTCOME_OPENER)?.[1] ?? null;
}

/**
 * Outcomes that assert something about a COMMIT rather than about the finding's
 * merit, so an answer carrying one is only as good as the head it names.
 * `answer-summary-finding.ts` refuses to post either without `--pushed-sha`;
 * this set is the consumer half of the same contract, rejecting an undated one
 * that reached the PR by hand.
 */
export const FIX_DEPENDENT_OUTCOMES = new Set(["accepted", "moot"]);

/** Every answer `body` gives. A body that opens with no outcome gives none. */
export function* answerMarkers(body: string) {
  if (outcomeOf(body) === null) return;
  const re = new RegExp(
    `<!--\\s*${ADDRESSED_MARKER}:\\s*([^\\s>]+)\\s*-->( ${ANSWER_VERIFIED_COMMENT})?`,
    "g",
  );
  for (const block of summaryAnswerBlocks(body)) {
    const outcome = outcomeOf(block);
    if (outcome === null) continue;
    for (const match of block.matchAll(re)) {
      yield {
        ...parseMarkerPayload(match[1] ?? ""),
        outcome,
        verified: match[2] !== undefined,
      };
    }
  }
}
