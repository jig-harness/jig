/**
 * The answer markers that retire a summary-only finding: the marker
 * payload grammar, the outcome vocabulary, and which findings the trusted
 * answer comments address — with no network access.
 *
 * Split from `summary-findings.ts`, which reads the PR's GitHub evidence
 * and prints the report; `collectAddressed` holds the marker rules in full.
 */
import {
  ADDRESSED_MARKER,
  ANSWER_VERIFIED_COMMENT,
  summaryAnswerBlocks,
} from "../../../../../../plugin/shared/summary-answer-blocks.ts";
import type { VerifiedAuthor } from "../../../shared/trusted-authors.ts";
import type { ReviewerPosition } from "./reviewer-position.ts";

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

export interface AddressedSource extends VerifiedAuthor {
  body: string;
  authorAssociation: string;
}

/**
 * Outcomes that assert something about a COMMIT rather than about the finding's
 * merit, so an answer carrying one is only as good as the head it names.
 * `answer-summary-finding.ts` refuses to post either without `--pushed-sha`;
 * this set is the consumer half of the same contract, rejecting an undated one
 * that reached the PR by hand.
 */
const FIX_DEPENDENT_OUTCOMES = new Set(["accepted", "moot"]);

export interface AddressedOptions {
  /**
   * Where the reviewer's own review sits relative to `sha`. Supplied by the CLI
   * from git ancestry against the sticky's reviewed SHA. ABSENT MEANS `past`:
   * an accepted marker we cannot date is one we cannot trust, and blocking
   * convergence is the safe direction.
   */
  reviewerPosition?: (sha: string) => ReviewerPosition;
  /**
   * The carried-forward fingerprints eligible for the same-head answer
   * grace. See `backlogFingerprintsOf` for the fresh evidence that excludes a
   * fingerprint. If absent, no marker receives the grace.
   */
  backlogFingerprints?: Set<string>;
  /**
   * Fingerprints the reviewer's own backlog carries with
   * `reason: "winddown-deferred"` and without `blocking: true`. A
   * fix-dependent marker for one of these is exempt from the position expiry
   * for as long as the reviewer keeps carrying the entry — never from the
   * dating requirement, which `collectAddressed` enforces by refusing the
   * exemption outright at position `unknown` (a marker SHA git cannot resolve
   * to a commit). Absent means empty: no exemption. Build it with
   * `winddownFingerprintsOf`, which applies the same body-bullet exclusion as
   * `backlogFingerprintsOf`. See `collectAddressed` for why re-emission
   * carries no falsification signal for exactly this set.
   */
  winddownDeferred?: Set<string>;
}

export interface AddressedOutcome {
  outcome: string;
  sha?: string;
}

/**
 * An answer is durable or FIX-DEPENDENT, and the marker itself says which: a
 * bare `<fingerprint>` claims something about the finding that stays true on
 * every later head, while `<fingerprint>@<sha>` claims only "answered as of the
 * head I named".
 *
 * A fix-dependent answer stops counting once the reviewer's own review has
 * caught up to that head, because the reviewer re-emitting the same finding
 * there FALSIFIES it. An incomplete fix, a revert, or a regression from a later
 * round's own edit all reproduce the finding verbatim, so its content
 * fingerprint is unchanged and a durable marker would suppress the live
 * occurrence forever — false convergence by the same mechanism as the
 * zero-thread case in this file's header, one layer down.
 *
 * "Caught up" is a POSITION, not a boolean (`reviewerPosition`), because that
 * falsification premise holds for one of the two ways a review can be caught up
 * and not the other. A marker naming `sha` is honoured only here:
 *
 *   behind  the reviewed head is a strict ancestor of `sha`, so the review
 *           predates the fix and cannot have judged it. Every finding.
 *   at      the reviewer reviewed `sha` itself — and only for a fingerprint in
 *           `opts.backlogFingerprints`.
 *
 * The `at` grace applies when the sticky carries the finding forward. A
 * same-head re-detection or a fresh body bullet falsifies the earlier fix
 * answer. Both exemption sets exclude those fresh judgments before the
 * marker is read, including when a fingerprint appears in both forms.
 *
 * Without that grace a fix-dependent marker was inert on arrival. SKILL.md § 6
 * mandates push → `stamp-held` → `drive-status.ts --no-count` → answer, so by
 * the time the marker is posted the reviewer has already reviewed that exact
 * head: the position is `at` at answer time, every time. Measured across five
 * drives — up to six re-answers of one verified-fixed finding, with one drive
 * terminating `HITL_PARKED` instead of `CONVERGED` solely because of it.
 *
 * The grace is exactly ONE HEAD wide, and that bound is what makes it safe. Any
 * later push — a revert, a regression, a rebase — moves the reviewed SHA off the
 * marked one, the position becomes `past`, and the finding is re-asked.
 *
 * Past that one head, a THIRD clause keeps a narrower set alive, bounded along
 * a different axis. The position rule expires at the first later PUSH, and a
 * carry-forward survives pushes — measured: three consecutive rounds each
 * re-answering the same verified-fixed finding, and a second drive's
 * carry-forward. So the winddown clause below stands alongside it, bounded by
 * the reviewer's own disposition of the entry rather than by heads or rounds.
 *
 * That clause covers non-blocking `winddown-deferred` backlog entries. The
 * reviewer carries those forward UNCONDITIONALLY by their original firstRound —
 * it does not re-verify them against the current diff — so re-emission at a
 * later head says nothing about the fix, and expiring the marker turns a
 * correctly-fixed, correctly-answered finding into a loop the driver cannot
 * win (measured, as above). A fix-dependent marker whose fingerprint is in
 * `opts.winddownDeferred` therefore survives a `past` position on every later
 * round: answered once, it stays answered. It does NOT survive an `unknown`
 * one. The SHA is still required, and "required" means datable, not merely
 * present: `past` and `unknown` are both non-answers about the reviewer, yet
 * only `unknown` says the marker names no commit this repository has, so
 * ignoring position (which is this clause's whole point) must not extend to
 * ignoring that — a hand-written `@deadbeef…` marker earns nothing. Every
 * non-winddown finding keeps the full expiry — the reviewer DOES re-verify
 * those, so there re-emission still falsifies.
 *
 * Standing indefinitely suppresses nothing that holds the PR. The reviewer
 * itself declares these entries non-blocking, and `classify` reports them as
 * `ignoredBacklog`, work that needs no answer. A regression the reviewer
 * judges to block arrives as `blocking: true`, as a body bullet or as an inline
 * thread, and each of those is outside `winddownFingerprintsOf`'s set, so the
 * finding is asked again however long ago it was answered. The marker's
 * `#<round>` is not read here: it records when the answer was posted, and a
 * roundless marker is honoured on the same terms.
 *
 * Which outcomes are fix-dependent is NOT decided here, because it is not a
 * property of the word. `accepted` always is. `moot` usually is — a finding is
 * moot because the code it describes is gone, and this round is usually what
 * removed it, so a later round that reintroduces the code reintroduces the
 * finding. `rejected` / `wont-fix` / `deferred` are claims about the finding's
 * merit, which no later commit changes. `answer-summary-finding.ts` decides at
 * the point of answering, where the reason is known, and encodes the decision
 * in the marker; reading it back off the marker keeps one rule here instead of
 * a second copy of that taxonomy to drift.
 *
 * The outcome NAME is read only to reject the degenerate case: an `accepted` or
 * `moot` marker with no SHA cannot be dated, so it cannot be checked, and a
 * marker that cannot be checked must not retire a finding. Those are the two
 * outcomes that cannot be durable — one claims a fix landed, the other claims
 * code was removed, and both are assertions about a commit. A marker in that
 * shape is hand-written (the script always stamps them), so refusing it costs a
 * re-answer and buys back the suppression it would otherwise make permanent.
 *
 * Re-answering a finding the reviewer keeps re-emitting costs one round and can
 * land on a durable outcome. Failing the other way costs a live finding,
 * silently.
 */
export function collectAddressed(
  sources: AddressedSource[],
  opts: AddressedOptions = {},
): Set<string> {
  return new Set(collectAddressedOutcomes(sources, opts).keys());
}

/**
 * The honoured answer outcome for every fingerprint. A durable deferred
 * decision wins over any fix-dependent marker for the same finding.
 */
export function collectAddressedOutcomes(
  sources: AddressedSource[],
  opts: AddressedOptions = {},
): Map<string, AddressedOutcome> {
  const out = new Map<string, AddressedOutcome>();
  const resolvePosition =
    opts.reviewerPosition ?? ((): ReviewerPosition => "past");
  // `resolvePosition` shells out to git (`reviewerPosition`, below) against a
  // SHA that only ever names one of a small handful of past heads, while this
  // loop revisits it once per marker across every trusted comment — memoizing
  // per call turns N marker occurrences of the same SHA into one subprocess
  // pair rather than N.
  const positionCache = new Map<string, ReviewerPosition>();
  const position = (sha: string): ReviewerPosition => {
    const cached = positionCache.get(sha);
    if (cached !== undefined) return cached;
    const computed = resolvePosition(sha);
    positionCache.set(sha, computed);
    return computed;
  };
  for (const { fingerprint, sha, outcome } of addressedMarkers(sources)) {
    const answer = honouredAnswer(fingerprint, sha, outcome, opts, position);
    if (answer !== undefined) recordAddressedOutcome(out, fingerprint, answer);
  }
  return out;
}

/**
 * Whether a fix-dependent answer (`accepted` or `moot`) posted at `sha` counts
 * under the reviewer's position relative to `sha` and the sticky's backlog
 * sets. Shared by `honouredAnswer` (which decides whether a comment retires a
 * finding) and summary-answer disposition (which detects a body-sourced answer
 * that cannot count at its reviewed head).
 */
export function fixAnswerCounts(
  fingerprint: string,
  sha: string,
  where: ReviewerPosition,
  opts: {
    backlogFingerprints?: ReadonlySet<string>;
    winddownDeferred?: ReadonlySet<string>;
  } = {},
): boolean {
  if (sha === "") return false;
  return (
    where === "behind" ||
    (where === "at" && opts.backlogFingerprints?.has(fingerprint) === true) ||
    (where !== "unknown" && opts.winddownDeferred?.has(fingerprint) === true)
  );
}

function honouredAnswer(
  fingerprint: string,
  sha: string,
  outcome: string,
  opts: AddressedOptions,
  position: (sha: string) => ReviewerPosition,
): AddressedOutcome | undefined {
  if (sha === "")
    return FIX_DEPENDENT_OUTCOMES.has(outcome) ? undefined : { outcome };
  return fixAnswerCounts(fingerprint, sha, position(sha), opts)
    ? { outcome, sha }
    : undefined;
}

function recordAddressedOutcome(
  outcomes: Map<string, AddressedOutcome>,
  fingerprint: string,
  answer: AddressedOutcome,
): void {
  if (
    outcomes.get(fingerprint)?.outcome !== "deferred" ||
    answer.outcome === "deferred"
  )
    outcomes.set(fingerprint, answer);
}

function trustedAnswerBlocks(sources: AddressedSource[]): string[] {
  return sources
    .filter(
      (source) =>
        source.authorRepositoryWriter === true &&
        outcomeOf(source.body) !== null,
    )
    .flatMap((source) => summaryAnswerBlocks(source.body));
}

function* addressedMarkers(sources: AddressedSource[]) {
  const re = new RegExp(
    `<!--\\s*${ADDRESSED_MARKER}:\\s*([^\\s>]+)\\s*-->( ${ANSWER_VERIFIED_COMMENT})?`,
    "g",
  );
  for (const body of trustedAnswerBlocks(sources)) {
    const outcome = outcomeOf(body);
    if (outcome === null) continue;
    for (const match of body.matchAll(re)) {
      yield {
        ...parseMarkerPayload(match[1] ?? ""),
        outcome,
        verified: match[2] !== undefined,
      };
    }
  }
}

/**
 * Was a SPECIFIC marker — this exact fingerprint, with this exact `@sha`
 * suffix (or no suffix at all, for a durable outcome) — already posted?
 *
 * Deliberately NOT `collectAddressed` + `reviewerPosition`: that pairing
 * answers a different question ("is this finding still open, given how far the
 * reviewer has read"), which expires a marker once the reviewer's review has
 * caught up to its SHA. Reusing it here — as an earlier version of the
 * `--check-addressed` CLI mode did — reintroduced the exact duplicate-post
 * bug this function exists to close: a
 * driver reconciling moments after its OWN successful post, once the
 * reviewer has simply caught up to that same SHA, would see its own marker
 * as expired and post a second one. Whether the reviewer has read a marker
 * is irrelevant to whether posting it again would duplicate it — that is a
 * fact about whether the exact comment already exists, full stop.
 *
 * The marker's ROUND is deliberately not compared. It records WHEN the answer
 * was posted, not what the answer claims, so comparing it would make a
 * reclaiming pass whose sticky has since advanced a round miss its own
 * predecessor's marker at the same SHA and post a duplicate — the same bug
 * again, reached through the round field. That holds for a winddown-deferred
 * fingerprint too: its answer stands on every later round (`collectAddressed`),
 * so a same-SHA marker from any earlier round is the answer already given, and
 * posting again would only duplicate it.
 */
export function findExactMarkers(
  sources: AddressedSource[],
  fingerprints: Set<string>,
  markerSha: string | undefined,
): Set<string> {
  return findExactAnswers(sources, fingerprints, markerSha).found;
}

/** Read delivery and explicit verification from the same trusted answer block. */
export function findExactAnswers(
  sources: AddressedSource[],
  fingerprints: Set<string>,
  markerSha: string | undefined,
): { found: Set<string>; verified: Set<string> } {
  const found = new Set<string>();
  const verified = new Set<string>();
  for (const marker of addressedMarkers(sources)) {
    const { fingerprint, sha, outcome } = marker;
    if (!fingerprints.has(fingerprint) || sha !== (markerSha ?? "")) continue;
    found.add(fingerprint);
    if (sha && marker.verified && FIX_DEPENDENT_OUTCOMES.has(outcome))
      verified.add(fingerprint);
  }
  return { found, verified };
}
