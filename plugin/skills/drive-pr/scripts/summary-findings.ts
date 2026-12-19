#!/usr/bin/env bun
import { printCliErr, printCliOut } from "../../../shared/drive/cli.ts";
import { MARKER_SAFE_FINGERPRINT } from "./lib/summary-answer.ts";
export { MARKER_SAFE_FINGERPRINT } from "./lib/summary-answer.ts";
import { definedFields } from "../../../shared/defined-fields.ts";
import { swallow } from "../../../shared/errors.ts";
import {
  repositoryAuthorTrust,
  verifyGitHubComments,
  type VerifiedAuthor,
} from "../../../shared/trusted-authors.ts";
import { formatJson, isPrettyJson } from "../../../shared/json-out.ts";
import {
  compactSummaryReport,
  separateProbeArgs,
} from "../../../shared/summary-compact.ts";
import { resolveLogin } from "./lib/state/ledger-forge.ts";
import { announcePolicyBaseForCaller } from "./lib/driver/policy-base.ts";
/**
 * Enumerate the review findings that exist ONLY in the reviewer's summary
 * comment — the ones that create no diff-anchorable thread — and say which of
 * them have been answered.
 *
 * This closes false-convergence mode 1. `list-unresolved-threads.ts` counts
 * review THREADS; a finding the reviewer could not anchor to a diff line never
 * becomes one. Measured: that produced a thread count of zero while a real
 * medium finding sat live in the summary, and the loop reported converged.
 * There is also no `threadId`, so `reply-to-thread.ts` / `resolve-thread.ts`
 * cannot be used at all — the answer has to be a top-level comment, which is
 * what `answer-summary-finding.ts` posts.
 *
 * The reviewer surfaces unanchored findings through these sources:
 *
 *   backlog     the `ai-review-backlog` base64 blob — findings deliberately
 *               held out of the inline threads ("Beyond this PR", wind-down
 *               deferrals). Authoritative: it carries the reviewer's OWN
 *               stable fingerprints. Explicitly non-blocking entries are
 *               reported separately and require no answer.
 *   body        a finding bullet in the summary whose path never received an
 *               inline review comment from the reviewer. Fingerprinted from
 *               its content so the key is stable while the finding is.
 *   unaccounted the reviewer declares "N finding(s) without a diff-anchorable
 *               line"; if fewer than N were classified above, the shortfall is
 *               reported rather than rounded down. Fail closed — an
 *               unexplained gap must block convergence, not vanish into it.
 *   review-body a review-object reviewer writes no sticky: its findings are
 *               the entries in every one of its reviews' bodies
 *               (`lib/review-body.ts`), with an `unaccounted` slot for each
 *               entry the parser cannot read.
 *
 * "Answered" is mechanical, never inferred from prose: a top-level comment
 * carrying `<!-- drive-pr-addressed: <fingerprint> -->`. `answer-summary-finding.ts`
 * writes that marker alongside an outcome token, so the harvesting contract
 * holds for summary findings exactly as it does for threads. A FIX-DEPENDENT
 * answer carries `<fingerprint>@<sha>#<round>` instead, and is scoped to where
 * the reviewer's own review sits relative to that head: honoured while the
 * review is BEHIND it, for one further head where the review sits exactly AT it
 * and the fingerprint is carried forward without a fresh judgment. See
 * `collectAddressed` for the marker rules.
 *
 * Usage:
 *   bun summary-findings.ts [PR] [--json] [--configured-reviewer-only]
 *
 * `--configured-reviewer-only` reads no sticky unless the repository names an
 * AI reviewer (`reviewerExpected`), and without one reports no findings before
 * reading the PR's comments at all — unless a named draft-skipping reviewer
 * has review-body summary-only findings, which it still reads; drive-pr's gate
 * and its round enumeration (SKILL.md § 2) pass it.
 *
 * A standalone run resolves the pull request's base-branch policy commit
 * itself (a driver pass inherits its driver's in `$DRIVE_PR_POLICY_BASE`), so
 * `review.draft_skipping_reviewers` is read from the pull request's base
 * rather than failing closed on a missing commit.
 *
 * Exits 0 with the report on stdout; 1 if the PR's comments cannot be read.
 */

import { categoryOf } from "./lib/finding-category.ts";
import { fingerprintOf } from "./lib/finding-fingerprint.ts";
import { cachedRepoView } from "./lib/gh-conditional.ts";
import {
  DEFAULT_REVIEWED_SHA_MARKER,
  DEFAULT_STICKY_MARKER,
  draftSkippingReviewersFor,
  isReviewerLogin,
  lastReadDraftSkippingReviewers,
  reviewedShaMarker,
  reviewerApp,
  reviewerEvidence,
  reviewerExpected,
  stickyMarker,
} from "../../../shared/drive/overlay.ts";
import { ghCall } from "../../../shared/drive/proc.ts";
import { type PagedRead, slurpPages } from "./lib/paged-read.ts";
import {
  type BacklogEntry,
  type BodyFinding,
  decodeBacklog,
  parseBodyFindings,
  partitionBacklog,
} from "./lib/backlog.ts";
import {
  backlogEvidence,
  carriedForwardFingerprints,
  type BacklogEvidence,
} from "./lib/backlog-evidence.ts";
import { reviewBodyReport } from "./lib/review-body.ts";
import {
  type ReviewerPosition,
  reviewerPosition,
} from "./lib/reviewer-position.ts";
import {
  type ReviewBodyFormat,
  reviewerBotLogin,
  reviewerProfile,
} from "../../../shared/reviewer-profiles.ts";
import { reviewsBy } from "./lib/status/review-object.ts";
import {
  parseReviewRound,
  reviewerStickyBody,
  reviewedShaIn,
} from "./lib/status/reviewer-sticky.ts";
import {
  parseDeclaredUnanchored,
  selectReviewerSticky,
} from "./lib/status/summary-sticky.ts";

export { parseDeclaredUnanchored };
import {
  severityOf,
  stickySeverityOf,
} from "../../../shared/drive/severity-formats.ts";

export {
  categoryOf,
  fingerprintOf,
  type ReviewerPosition,
  reviewerPosition,
  severityOf,
};

export {
  type BacklogEntry,
  type BodyFinding,
  decodeBacklog,
  parseBodyFindings,
};

import {
  type AddressedOutcome,
  type AddressedSource,
  collectAddressed,
  collectAddressedOutcomes,
  findExactMarkers,
  outcomeOf,
} from "./lib/summary-addressed.ts";

export {
  ADDRESSED_MARKER,
  type AddressedOptions,
  type AddressedSource,
  FIX_DEPENDENT_OUTCOMES,
  type MarkerPayload,
  collectAddressed,
  collectAddressedOutcomes,
  findExactMarkers,
  outcomeOf,
  parseMarkerPayload,
} from "./lib/summary-addressed.ts";

// ── Pure parsing (unit-tested directly; no network) ─────────────────────────

export interface SummaryFinding {
  fingerprint: string;
  source: "backlog" | "body" | "review-body" | "unaccounted";
  path: string;
  line: number | null;
  severity: string;
  /** A `categories` token from `.config/review-triage.yaml`, or `unknown` — see `categoryOf`. */
  category: string;
  text: string;
  addressed: boolean;
  backlogEvidence?: BacklogEvidence;
  answerOutcome?: string;
  answerSha?: string;
}

export interface SummaryReport {
  pr: number;
  stickyCommentId: number | null;
  declaredUnanchored: number;
  total: number;
  findings: SummaryFinding[];
  unaddressed: SummaryFinding[];
  ignoredBacklog: BacklogEntry[];
  /**
   * Fingerprints of the backlog entries still counted as open work that the
   * reviewer renders in its not-blocking section (`renderedNotBlocking` in `lib/backlog.ts`). The
   * divergence stop leaves them out of its count; convergence still counts
   * them.
   */
  notBlockingBacklog: string[];
}

/**
 * The reviewer's sticky comment is marked; every other bot comment is not.
 *
 * Read from the SAME setting `drive-status.ts` uses (`review.sticky_marker`
 * or `DRIVE_PR_STICKY_MARKER`), because this parser and that script have to
 * be looking at the same comment. Hard-coding the default here means a
 * configured marker sends `drive-status.ts` to a custom sticky while this
 * parser finds no sticky at all — and "no sticky" is read as zero summary
 * findings, so a custom-marker repo converges over every unanchored finding
 * the reviewer ever posted.
 */
// Configuration can be malformed while the auditor imports this parser to
// validate it. Read its override only while parsing a review response.
export const STICKY_MARKER = DEFAULT_STICKY_MARKER;

/**
 * The marker the reviewer stamps its reviewed SHA into. Same override, same
 * reason: the reviewed SHA scopes the unaccounted-slot keys, so failing to read
 * it silently degrades every slot to the shared `nohead` scope, where an answer
 * given on one head marks a *different* finding addressed on the next.
 */
export const SHA_MARKER = DEFAULT_REVIEWED_SHA_MARKER;

/** Extract the reviewed SHA the reviewer stamped, under whatever marker name. */
export function reviewedShaFrom(body: string): string | undefined {
  return reviewedShaIn(body, reviewedShaMarker()) || undefined;
}

/**
 * The identifier grammar a fingerprint MUST obey, because the marker is the
 * only channel it ever travels through and that channel is lossy:
 *
 *   whitespace  the marker regex captures `[^\s>]+`, so a fingerprint with a
 *               space (or tab, or any other `\s` character) is truncated at it;
 *   `>`         the same capture stops there too, ending the HTML comment
 *               early and truncating the fingerprint identically;
 *   `@`         `parseMarkerPayload` splits the captured value at its LAST `@`
 *               and reads the suffix as a landed SHA, so `abc@def` is written
 *               whole and read back as `abc`.
 *
 * Any of those keys the answer to a fingerprint that is not the finding's,
 * so the finding stays unaddressed on every later head and the drive can never
 * converge. That is a LIVENESS failure, and the only place to catch it is where
 * the identifier enters — a consumer-side special case for `@` would just move
 * the ambiguity, since a real SHA suffix and a fingerprint containing `@` are
 * indistinguishable once written.
 *
 * `#` is EXCLUDED here too, but no longer for a round-trip ambiguity: since
 * `parseMarkerPayload` only reads a trailing `#<digits>` as a round when an
 * `@` precedes it (the shape `answer-summary-finding.ts` actually stamps), a
 * `#` with no preceding `@` — durable or embedded inside a fix-dependent
 * fingerprint before its own `@sha` — now round-trips exactly (see
 * `parseMarkerPayload`'s test cases). It stays out of the allowlist anyway:
 * no current producer (the reviewer's hex digests, `fingerprintOf`'s, or
 * `unaccounted-<sha12>-<n>`) ever emits one, and admitting it buys nothing
 * while adding one more character whose safety depends on this parser's
 * exact splitting order rather than being unconditionally safe on its own.
 *
 * Deliberately an allowlist, not a denylist of the specific characters known
 * to hurt the marker channel today: it is the format every producer already
 * emits, so anything outside it means the identifier we key everything on
 * moved under us.
 */

/**
 * Every fingerprint the sticky's own BODY bullets carry — the findings the
 * reviewer judged freshly on this head, as opposed to carrying forward.
 *
 * Computed over ALL bullets, not just the ones `classify` reports as
 * summary-only: a bullet that found an inline anchor is a fresh judgment too,
 * and this set is only ever SUBTRACTED from an exemption, so the wider read is
 * the fail-closed one.
 */
function bodyFingerprintsOf(stickyBody: string): Set<string> {
  return new Set(
    parseBodyFindings(stickyBody).map((f) =>
      fingerprintOf(f.path, f.line, f.text),
    ),
  );
}

/**
 * A carried-forward sticky entry gets one head of answer grace. A confirmation
 * at the sticky's reviewed SHA or a body bullet of the same fingerprint is
 * fresh reviewer evidence and takes that fingerprint out of the set. Both
 * forms share the same answer marker, so the fresh judgment takes precedence.
 */
export function backlogFingerprintsOf(
  stickyBody: string,
  reviewedSha?: string,
): Set<string> {
  const body = bodyFingerprintsOf(stickyBody);
  return carriedForwardFingerprints(
    decodeBacklog(stickyBody).filter((entry) => !body.has(entry.fingerprint)),
    reviewedSha,
  );
}

export function winddownFingerprintsOf(
  stickyBody: string,
  reviewedSha?: string,
): Set<string> {
  const body = bodyFingerprintsOf(stickyBody);
  return carriedForwardFingerprints(
    decodeBacklog(stickyBody).filter(
      (entry) =>
        entry.reason === "winddown-deferred" &&
        entry.blocking !== true &&
        !body.has(entry.fingerprint),
    ),
    reviewedSha,
  );
}

export interface ClassifyInput {
  pr: number;
  stickyCommentId: number | null;
  stickyBody: string;
  /**
   * The sticky's author login. Its bullets are read with that reviewer's
   * severity formats plus Jig's own; absent, with Jig's own alone.
   */
  stickyAuthor?: string | null;
  /**
   * Keys of findings that DID receive an inline reviewer comment in the round
   * this sticky describes — `path:line`, or bare `path` for a comment whose
   * anchor has gone outdated.
   *
   * Every property of this key was learned the hard way. It is scoped to the
   * ROUND, so a thread on `a.ts` in round 1 does not hide every later
   * summary-only finding on `a.ts` forever. And it is keyed per FINDING, not
   * per path, so when two findings target `a.ts` and only one gets a thread,
   * the other still counts as open work instead of being suppressed by its
   * neighbour.
   */
  /**
   * One entry per inline comment the reviewer anchored THIS round, duplicates
   * preserved. A Set here would be the bug: `path:line` is a position, not an
   * identity, so deduplicating it makes one comment stand for any number of
   * findings sharing that position.
   */
  anchoredKeys: string[];
  addressedFingerprints: Set<string>;
  addressedOutcomes?: ReadonlyMap<string, AddressedOutcome>;
  /**
   * The head the sticky says it reviewed. Scopes the `unaccounted` slot keys —
   * see below.
   */
  reviewedSha?: string;
  /** The PR head this report is deciding about. */
  currentHead?: string;
}

/** `path:line`, or bare `path` when the finding carries no line. */
export function anchorKey(path: string, line: number | null): string {
  return line == null ? path : `${path}:${line}`;
}

export function classify(input: ClassifyInput): SummaryReport {
  const { stickyBody, anchoredKeys, addressedFingerprints } = input;
  const findings: SummaryFinding[] = [];
  const seen = new Set<string>();

  const push = (f: Omit<SummaryFinding, "addressed">) => {
    if (seen.has(f.fingerprint)) return;
    seen.add(f.fingerprint);
    const answer = input.addressedOutcomes?.get(f.fingerprint);
    findings.push({
      ...f,
      addressed: addressedFingerprints.has(f.fingerprint),
      ...(answer !== undefined
        ? {
            answerOutcome: answer.outcome,
            ...(answer.sha === undefined ? {} : { answerSha: answer.sha }),
          }
        : {}),
    });
  };

  const bullets = parseBodyFindings(stickyBody);
  const freshFingerprints = new Set(
    bullets.map((bullet) =>
      fingerprintOf(bullet.path, bullet.line, bullet.text),
    ),
  );
  const { blockingBacklog, ignoredBacklog, notBlockingBacklog } =
    partitionBacklog(stickyBody, bullets);
  for (const e of blockingBacklog) {
    const fromBody = freshFingerprints.has(e.fingerprint);
    push({
      fingerprint: e.fingerprint,
      source: "backlog",
      path: e.path,
      line: e.line ?? null,
      severity: e.severity ?? "unknown",
      category: e.category ?? "unknown",
      text: e.comment ?? "",
      ...(input.currentHead !== undefined &&
      (!fromBody || input.reviewedSha === input.currentHead)
        ? {
            backlogEvidence: fromBody
              ? "re-detected"
              : backlogEvidence(e, input.reviewedSha, input.currentHead),
          }
        : {}),
    });
  }

  // A bullet with no matching inline comment IN THIS ROUND had nowhere to
  // anchor. `path:line` is a POSITION, not an identity, so the reviewer's
  // inline comments cannot be matched to bullets one-for-one: two bullets can
  // share a position, and an inline comment whose anchor went OUTDATED reports
  // no line at all, leaving only the bare path.
  //
  // The comments therefore anchor a GROUP of bullets or none of it — never a
  // subset chosen by document order. Order-based consumption looks like the
  // careful answer and is the worse one: with two bullets on `a.ts:40` and a
  // single inline comment there, it declares the FIRST bullet anchored and
  // reports the second as summary-only. If the comment was in fact the second
  // one's, the genuinely unthreaded first bullet has vanished, while the
  // already-threaded second is duplicated as summary work — and resolving that
  // thread plus answering the duplicate drives both counts to zero without
  // anyone ever dispositioning the finding that had no thread.
  //
  // Nothing available distinguishes the two: the sticky's bullet text is a
  // condensed restatement of the inline comment's, not a copy, and the bullets
  // carry no fingerprint of their own. So an incomplete cover is treated as
  // what it is — unresolved ambiguity — and every bullet in the group stays
  // open work. That is the fail-closed direction: at worst it asks for an
  // answer that already has a thread, which costs one comment; the other
  // direction costs a live finding, silently.
  const slots = new Map<string, number>();
  for (const k of anchoredKeys) slots.set(k, (slots.get(k) ?? 0) + 1);
  const byExactKey = new Map<string, BodyFinding[]>();
  for (const f of bullets) {
    const key = anchorKey(f.path, f.line);
    const group = byExactKey.get(key);
    if (group) group.push(f);
    else byExactKey.set(key, [f]);
  }
  // The pools below differ in which bullets may draw from them, and that is
  // what decides the shape:
  //
  //   EXACT (`path:line`)  usable only by bullets at that position, so spending
  //                        it is never a choice between candidates;
  //   BARE (`path`)        left by an inline comment whose anchor went OUTDATED,
  //                        so it names a file and nothing finer — ANY bullet on
  //                        that file could be the one it belongs to.
  //
  // Exact slots are therefore spent first, per group. Whatever a group cannot
  // cover that way becomes the FILE's leftover demand, and the bare pool clears
  // that demand only if it covers ALL of it. A partial bare cover cannot say
  // which bullet it belongs to, and picking one hides a genuinely unthreaded
  // finding while duplicating a threaded one as summary work — the failure
  // order-based consumption produced. So it stays ambiguous and every leftover
  // bullet on the file stays open.
  //
  // Counting the pools together per group (rather than exact-then-bare-per-file)
  // is what makes the MIXED case work: two bullets on `a.ts:40`, one with an
  // exact comment and one whose anchor went outdated, are two real inline
  // comments, and asking each pool to cover the group alone rejects them both —
  // leaving the driver demanding answers for findings that already have threads,
  // which it can never converge past.
  const open = new Set<BodyFinding>();
  /** Per file: how many bare slots the short groups need, and who is at stake. */
  const leftoverByPath = new Map<
    string,
    { demand: number; bullets: BodyFinding[] }
  >();
  for (const [key, group] of byExactKey) {
    const first = group[0];
    if (first === undefined) continue;
    const path = first.path;
    // A bullet with no line keys on the bare path already (`anchorKey`), so its
    // "exact" pool IS the bare pool; it has no unambiguous slots of its own.
    const exact = key === path ? 0 : (slots.get(key) ?? 0);
    const fromExact = Math.min(exact, group.length);
    if (fromExact > 0) slots.set(key, exact - fromExact);
    const short = group.length - fromExact;
    if (short === 0) continue;
    const pending = leftoverByPath.get(path) ?? { demand: 0, bullets: [] };
    pending.demand += short;
    // Only the SHORTFALL is demanded, but the whole group is at stake: if the
    // file's bare pool cannot meet the demand, there is no telling which
    // bullets the exact slots already spoke for either.
    pending.bullets.push(...group);
    leftoverByPath.set(path, pending);
  }
  for (const [path, { demand, bullets }] of leftoverByPath) {
    // Demand is summed across the whole FILE, because one bare slot cannot
    // stand for a bullet on line 40 and another on line 99 at once.
    const bare = slots.get(path) ?? 0;
    if (bare >= demand) {
      slots.set(path, bare - demand);
      continue;
    }
    for (const f of bullets) open.add(f);
  }
  // Reported in the sticky's own bullet order, so an operator reading the
  // report can follow it down the comment.
  const bodyOnly = bullets.filter((f) => open.has(f));
  for (const f of bodyOnly) {
    push({
      fingerprint: fingerprintOf(f.path, f.line, f.text),
      source: "body",
      path: f.path,
      line: f.line,
      // Every body bullet is a line of the sticky, found by its author's
      // login (`reviewerSticky`), so it is read in that author's formats.
      severity: stickySeverityOf(f.text, input.stickyAuthor),
      category: categoryOf(f.text),
      text: f.text,
    });
  }

  const declared = parseDeclaredUnanchored(stickyBody);
  // The declaration describes findings in the summary above the backlog.
  // Blocking backlog entries can account for slots as well. Informational
  // carry-forwards belong to a separate cohort and cannot explain a shortfall.
  // The declaration is about unanchored summary bullets, not separately
  // carried backlog entries. A backlog finding must not consume its slot.
  const classified = new Set(
    bodyOnly.map((f) => fingerprintOf(f.path, f.line, f.text)),
  ).size;
  const shortfall = Math.max(0, declared - classified);
  // Scoped to the reviewed HEAD, not to the sticky comment id. The sticky is
  // upserted, so its id is stable across every round — keying a slot on it means
  // slot 2 of round 5 inherits the answer given to a completely different,
  // unidentifiable finding that occupied slot 2 in round 2. These slots exist
  // precisely because we could NOT identify their content, so they get the most
  // volatile key available and are re-asked whenever the head moves. Content-
  // fingerprinted findings keep their stable keys: re-asking a standing
  // wont-fix every push is churn, but re-asking an unidentifiable finding is
  // the only honest option.
  const slotScope = (input.reviewedSha ?? "").slice(0, 12) || "nohead";
  for (let i = 0; i < shortfall; i++) {
    push({
      fingerprint: `unaccounted-${slotScope}-${i + 1}`,
      source: "unaccounted",
      path: "(unknown)",
      line: null,
      severity: "unknown",
      category: "unknown",
      // Report the count the shortfall was actually computed from — captured
      // BEFORE this loop, since `findings` grows as slots are pushed. `bodyOnly`
      // is only one of the sources feeding it, so quoting that could claim zero
      // were classified while several backlog findings sit right above, and the
      // operator inspecting the unexplained slot is misdirected by the one line
      // that exists to direct them.
      text: `The reviewer declared ${declared} unanchored finding(s) but only ${classified} could be classified. Read the summary comment and answer this slot explicitly.`,
    });
  }

  return {
    pr: input.pr,
    stickyCommentId: input.stickyCommentId,
    declaredUnanchored: declared,
    total: findings.length,
    findings,
    unaddressed: findings.filter((f) => !f.addressed),
    ignoredBacklog,
    notBlockingBacklog,
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

interface IssueComment extends VerifiedAuthor {
  id: number;
  body: string;
  user: { login: string };
  author_association: string;
}
interface ReviewComment {
  path: string;
  /** Null once the anchor goes outdated; falls back to a bare-path match. */
  line: number | null;
  body: string;
  user: { login: string };
}

/**
 * Every outbound call is bounded. `drive-status.ts`'s poll `--timeout` only
 * measures BETWEEN calls, so an accepted-but-never-completed connection here
 * would hang the unattended driver past every deadline it advertises.
 *
 * The call goes through `shared/drive/proc.ts` like every other `gh` call, so there is
 * one deadline implementation, and the raw-gh sweep covers this file too.
 */
async function gh(args: string[], answer = ghCall(args)): Promise<string> {
  const r = await answer;
  if (r.code !== 0) {
    throw new Error(
      `gh ${args.join(" ")} failed: ${
        r.stderr.trim() ||
        (r.timedOut
          ? "killed by the GH_CALL_TIMEOUT deadline"
          : `exit ${r.code}`)
      }`,
    );
  }
  return r.stdout;
}

/** Every page of `path` (`gh api --paginate --slurp`), read as `read` says. */
function slurp(path: string, read: PagedRead): Promise<string> {
  const args = ["api", "--paginate", "--slurp", path];
  return gh(args, slurpPages(path, read));
}

/** A report observes comments; checking a marker before posting a reply guards the post. */
async function issueCommentsFor(
  repo: string,
  prNumber: number,
  checkFingerprintsArg: string | undefined,
): Promise<IssueComment[]> {
  const comments: IssueComment[] = JSON.parse(
    await slurp(
      `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
      checkFingerprintsArg === undefined ? "observed" : "guarding",
    ),
  ).flat();
  const possibleAnswer = (c: IssueComment) =>
    !isReviewerLogin(c.user?.login ?? "") && outcomeOf(c.body ?? "") !== null;
  if (!comments.some(possibleAnswer)) return comments;
  return verifyGitHubComments(
    comments,
    repositoryAuthorTrust(repo),
    possibleAnswer,
    await resolveLogin(10),
  );
}

/**
 * The reviewer's sticky summary comment, if any. With `configuredOnly` (the
 * drive's gate, `--configured-reviewer-only`), a repository that names no AI
 * reviewer has none to read; see `selectReviewerSticky` for the selection.
 */
export function reviewerSticky(
  comments: IssueComment[],
  configuredOnly: boolean,
): IssueComment | undefined {
  if (configuredOnly && !reviewerExpected()) return undefined;
  return selectReviewerSticky(
    comments,
    (body) =>
      decodeBacklog(body).length > 0 ||
      parseBodyFindings(body).length > 0 ||
      parseDeclaredUnanchored(body) > 0,
  );
}

function structuralStickyEvidence(sticky: IssueComment | undefined): {
  body: string | null;
  round: number | null;
  winddownDeferred: Set<string>;
} {
  const body = sticky
    ? reviewerStickyBody(sticky, isReviewerLogin, stickyMarker())
    : null;
  return {
    body,
    round: body ? parseReviewRound(body) : null,
    winddownDeferred: body ? winddownFingerprintsOf(body) : new Set<string>(),
  };
}

/** The PR number from `argv`, else the current branch's PR. */
async function resolvePrNumber(argv: string[]): Promise<number | undefined> {
  const pr =
    argv.find((a) => /^\d+$/.test(a)) ??
    (await gh(["pr", "view", "--json", "number", "-q", ".number"])).trim();
  const prNumber = Number.parseInt(pr, 10);
  return Number.isFinite(prNumber) ? prNumber : undefined;
}

/**
 * Whether this run has nothing to read on the PR: the drive's gate
 * (`configuredOnly`) where no AI reviewer is named, outside
 * `--check-addressed`.
 */
function readsNoComments(
  configuredOnly: boolean,
  checkFingerprints: string | undefined,
): boolean {
  return (
    configuredOnly && !reviewerExpected() && checkFingerprints === undefined
  );
}

/** The report for a PR with no reviewer summary to read. */
function emptyReport(pr: number): SummaryReport {
  return {
    pr,
    stickyCommentId: null,
    declaredUnanchored: 0,
    total: 0,
    findings: [],
    unaddressed: [],
    ignoredBacklog: [],
    notBlockingBacklog: [],
  };
}

/** The comments that may carry an answer marker: every non-reviewer comment. */
function markerSourcesOf(comments: IssueComment[]): AddressedSource[] {
  return comments
    .filter((c) => !isReviewerLogin(c.user?.login ?? ""))
    .map((c) => ({
      body: c.body ?? "",
      authorAssociation: c.author_association ?? "",
      authorRepositoryWriter: c.authorRepositoryWriter === true,
    }));
}

/**
 * The format of the review-object reviewer's review bodies, whose entries are
 * its summary-only findings; none for a reviewer that writes a sticky, or
 * whose profile names no format.
 */
function reviewBodyFormat(): ReviewBodyFormat | undefined {
  if (reviewerEvidence() !== "review_object") return undefined;
  return reviewerProfile(reviewerApp())?.bodyFormat;
}

/**
 * Print the report of a review-object reviewer, which writes no sticky: its
 * summary-only findings are the entries in the bodies of its reviews
 * (`lib/review-body.ts`), each dated against the newest review that carries
 * it. `null` when its reviews cannot be read.
 */
async function reviewBodyReportFor(
  pr: number,
  repo: string,
  comments: IssueComment[],
  app: string,
  format: ReviewBodyFormat,
): Promise<SummaryReport | null> {
  const login = reviewerBotLogin(app);
  const [owner = "", name = ""] = repo.split("/");
  const reviews = await reviewsBy(owner, name, String(pr), login);
  if (reviews === null) return null;
  const sources = markerSourcesOf(comments);
  const addressedAt = (commit: string) =>
    collectAddressed(sources, {
      reviewerPosition: (sha) => reviewerPosition(sha, commit),
    });
  const report = { pr, login, format, reviews, addressedAt };
  return reviewBodyReport(report);
}

interface ReviewBodySource {
  app: string;
  format: ReviewBodyFormat;
}

/** The review-body format a named reviewer's built-in profile supports, if any. */
function namedReviewBodyFormat(app: string): ReviewBodyFormat | undefined {
  const profile = reviewerProfile(app);
  if (profile?.evidence !== "review_object") return undefined;
  return profile.bodyFormat;
}

type NamedReviewBodySources =
  | { sources: ReviewBodySource[]; refusal: null }
  | { sources: null; refusal: string };

/**
 * The named draft-skipping reviewers apart from the configured reviewer
 * whose review bodies Jig supports reading: a reviewer Ready summons whose
 * summary-only findings the configured reviewer's gate would not read. A
 * standalone caller (a person's status gate, the summary CLI) resolves the
 * pull request's base-branch policy commit first — a driver pass for this
 * pull request already inherited its driver's — so the list is read from
 * the pull request's base rather than failing closed on a missing
 * `$DRIVE_PR_POLICY_BASE`. An unreadable base policy is answered by the
 * list last read whole for this repository and pull request, or a trusted
 * user or environment layer; when neither names the reviewers it fails
 * closed, returning the refusal rather than pass for a policy that names
 * nobody, since a named reviewer's review-body findings could then go
 * unread.
 */
async function namedReviewBodySources(
  prNumber: number,
): Promise<NamedReviewBodySources> {
  await announcePolicyBaseForCaller(String(prNumber));
  const configured = reviewerApp();
  const { apps, unreadable, trusted } = draftSkippingReviewersFor(
    lastReadDraftSkippingReviewers(prNumber),
    prNumber,
  );
  if (!trusted) {
    return {
      sources: null,
      refusal: `review.draft_skipping_reviewers cannot be read: ${unreadable}; no list has been read from the base branch for this repository and policy commits and no user or environment layer names the reviewers to wait for, so the summary reader fails closed (a named reviewer's review-body findings cannot be ruled out)`,
    };
  }
  const out: ReviewBodySource[] = [];
  for (const app of apps) {
    if (app === configured) continue;
    const format = namedReviewBodyFormat(app);
    if (format === undefined) continue;
    out.push({ app, format });
  }
  return { sources: out, refusal: null };
}

/** Two summary reports' findings and totals as one, de-duplicated by fingerprint. */
function mergeSummaryReports(
  first: SummaryReport,
  second: SummaryReport,
): SummaryReport {
  const byFingerprint = new Map<string, SummaryFinding>();
  for (const finding of [...first.findings, ...second.findings]) {
    const previous = byFingerprint.get(finding.fingerprint);
    if (previous === undefined || (previous.addressed && !finding.addressed))
      byFingerprint.set(finding.fingerprint, finding);
  }
  const findings = [...byFingerprint.values()];
  return {
    pr: first.pr,
    stickyCommentId: first.stickyCommentId,
    declaredUnanchored: first.declaredUnanchored + second.declaredUnanchored,
    total: findings.length,
    findings,
    unaddressed: findings.filter((f) => !f.addressed),
    ignoredBacklog: [...first.ignoredBacklog, ...second.ignoredBacklog],
    notBlockingBacklog: [
      ...first.notBlockingBacklog,
      ...second.notBlockingBacklog,
    ],
  };
}

/** The summary-only findings a sticky-writing configured reviewer reports. */
async function stickySummaryReport(
  prNumber: number,
  repo: string,
  issueComments: IssueComment[],
  configuredReviewerOnly: boolean,
  currentHead: string | undefined,
): Promise<SummaryReport> {
  const sticky = reviewerSticky(issueComments, configuredReviewerOnly);
  // Selection is deliberately based on the structural body. Keep using that
  // exact body below: parsing the raw comment after selection would let a
  // fenced or quoted example alter the selected summary's evidence.
  const { body: stickyBody, round: stickyRound } =
    structuralStickyEvidence(sticky);
  if (!sticky || stickyBody === null) return emptyReport(prNumber);

  const reviewComments: ReviewComment[] = JSON.parse(
    await slurp(
      `repos/${repo}/pulls/${prNumber}/comments?per_page=100`,
      "observed",
    ),
  ).flat();
  const anchoredKeys =
    stickyRound === null
      ? []
      : reviewComments
          .filter((c) => isReviewerLogin(c.user?.login ?? ""))
          .filter((c) => parseReviewRound(c.body ?? "") === stickyRound)
          .map((c) => anchorKey(c.path, c.line ?? null));
  const reviewedSha = reviewedShaFrom(stickyBody);
  const addressedOptions = {
    reviewerPosition: (sha: string) => reviewerPosition(sha, reviewedSha),
    backlogFingerprints: backlogFingerprintsOf(stickyBody, reviewedSha),
  };
  const addressedOutcomes = collectAddressedOutcomes(
    markerSourcesOf(issueComments),
    addressedOptions,
  );
  return classify({
    pr: prNumber,
    stickyCommentId: sticky.id,
    stickyBody,
    stickyAuthor: sticky.user.login,
    anchoredKeys,
    addressedFingerprints: new Set(addressedOutcomes.keys()),
    addressedOutcomes,
    ...definedFields({ reviewedSha }),
    ...definedFields({ currentHead }),
  });
}

/** The summary report a read produced, or why it produced none. */
export type SummaryReportRead =
  | { report: SummaryReport; failure: null }
  | { report: null; failure: string };

/**
 * Read the normal summary-only finding report in this process, keeping the
 * reason a failure failed with. Callers inside a status evaluation share
 * its observed issue-comment and review reads with the other evidence
 * gathered for that evaluation. A named draft-skipping reviewer whose review
 * bodies Jig can read is read beside the configured reviewer, and a review
 * that cannot be read fails (refusing convergence) rather than converging
 * over findings that were not read.
 */
export async function readSummaryReport(
  prNumber: number,
  repo: string,
  configuredReviewerOnly: boolean,
  comments?: IssueComment[],
  currentHead?: string,
  knownNamed?: NamedReviewBodySources,
): Promise<SummaryReportRead> {
  const reviewsFailure = (app: string) =>
    `cannot read ${app}[bot]'s reviews of #${prNumber}`;
  try {
    const configured = reviewerApp();
    const named = knownNamed ?? (await namedReviewBodySources(prNumber));
    if (named.refusal !== null) return { report: null, failure: named.refusal };
    if (
      readsNoComments(configuredReviewerOnly, undefined) &&
      named.sources.length === 0
    )
      return { report: emptyReport(prNumber), failure: null };

    const issueComments =
      comments ?? (await issueCommentsFor(repo, prNumber, undefined));
    const bodyFormat = reviewBodyFormat();
    let report: SummaryReport | null;
    if (bodyFormat !== undefined)
      report = await reviewBodyReportFor(
        prNumber,
        repo,
        issueComments,
        configured,
        bodyFormat,
      );
    else
      report = await stickySummaryReport(
        prNumber,
        repo,
        issueComments,
        configuredReviewerOnly,
        currentHead,
      );
    if (report === null)
      return { report: null, failure: reviewsFailure(configured) };
    for (const source of named.sources) {
      const extra = await reviewBodyReportFor(
        prNumber,
        repo,
        issueComments,
        source.app,
        source.format,
      );
      if (extra === null)
        return { report: null, failure: reviewsFailure(source.app) };
      report = mergeSummaryReports(report, extra);
    }
    return { report, failure: null };
  } catch (error) {
    // This boundary is evidence only: an unreadable response, reviewer
    // payload or configuration must reach evaluate() as INDETERMINATE, not
    // reject its promise.
    swallow(error, "summary finding evidence is indeterminate");
    return {
      report: null,
      failure: `cannot read the summary-only findings of #${prNumber}`,
    };
  }
}

/**
 * Read the normal summary-only finding report in this process; `null` when
 * it cannot be read (refusing convergence).
 */
export async function summaryReport(
  prNumber: number,
  repo: string,
  configuredReviewerOnly: boolean,
  comments?: IssueComment[],
  currentHead?: string,
): Promise<SummaryReport | null> {
  return (
    await readSummaryReport(
      prNumber,
      repo,
      configuredReviewerOnly,
      comments,
      currentHead,
    )
  ).report;
}

function printAddressProbe(
  pr: number,
  issueComments: IssueComment[],
  primaryArg: string,
  durableArg: string | undefined,
  markerSha: string | undefined,
  sticky: IssueComment | undefined,
): number {
  const round = sticky ? parseReviewRound(sticky.body) : null;
  const primary = primaryArg.split(",").filter(Boolean);
  const durable = durableArg?.split(",").filter(Boolean) ?? [];
  const requested = [...primary, ...durable];
  for (const fp of requested) {
    if (!MARKER_SAFE_FINGERPRINT.test(fp)) {
      printCliErr(
        `summary-findings: --check-addressed fingerprint '${fp}' is not MARKER_SAFE_FINGERPRINT-shaped`,
      );
      return 1;
    }
  }
  const sources = markerSourcesOf(issueComments);
  const found = findExactMarkers(sources, new Set(primary), markerSha);
  if (durable.length > 0) {
    for (const fp of findExactMarkers(sources, new Set(durable), undefined))
      found.add(fp);
  }
  printCliOut(
    JSON.stringify({
      pr,
      unaddressed: requested.filter((fp) => !found.has(fp)),
      round,
    }),
  );
  return 0;
}

export async function executeSummaryFindings(
  inputArgv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const pretty = isPrettyJson();
  const rawArgv = inputArgv.filter(
    (a) => !["--json", "--pretty", "--configured-reviewer-only"].includes(a),
  );
  const configuredReviewerOnly = inputArgv.includes(
    "--configured-reviewer-only",
  );

  // `--check-addressed fp1,fp2,... [--marker-sha SHA]` checks whether the
  // exact reply a caller is about to post already exists. Retrying after a
  // held-batch owner posted but stopped before releasing its claim must not
  // post a duplicate.
  //
  // Match the fingerprint and its `@sha` suffix exactly, or the bare
  // fingerprint for a durable outcome. Ignore marker expiry: the reviewer
  // reaching a fix may expire its suppression, but cannot undo its posting.
  // A later round answering a new fix supplies that fix's SHA, so the older
  // reply does not satisfy it. The report's `collectAddressed` and
  // `reviewerPosition` answer whether a finding remains suppressed and
  // therefore cannot serve this duplicate check.
  //
  const { argv, checkFingerprintsArg, durableFingerprintsArg, markerShaArg } =
    separateProbeArgs(rawArgv);
  if (
    durableFingerprintsArg !== undefined &&
    (!checkFingerprintsArg || !markerShaArg)
  ) {
    printCliErr(
      "summary-findings: --check-durable-addressed needs --check-addressed and --marker-sha",
    );
    return 1;
  }
  const prNumber = await resolvePrNumber(argv);
  if (prNumber === undefined) {
    printCliErr("summary-findings: could not resolve a PR number");
    return 1;
  }

  // The drive with no AI reviewer named reads no sticky, so it has no reason to
  // read the PR's comments either: a failed read here would hold back a
  // convergence that does not depend on them. `--check-addressed` matches
  // answer markers, which it still has to read. A named draft-skipping
  // reviewer with summary-only findings still has to be read, so the same
  // secondary-source check `readSummaryReport` applies runs before this early
  // return.
  let named: NamedReviewBodySources | undefined;
  if (readsNoComments(configuredReviewerOnly, checkFingerprintsArg)) {
    named = await namedReviewBodySources(prNumber);
    if (named.refusal !== null) {
      printCliErr(`summary-findings: ${named.refusal}`);
      return 1;
    }
    if (named.sources.length === 0) {
      printCliOut(
        formatJson(compactSummaryReport(emptyReport(prNumber)), pretty),
      );
      return 0;
    }
  }

  const repoView = await cachedRepoView([
    "--json",
    "owner,name",
    "-q",
    '.owner.login + "/" + .name',
  ]);
  if (repoView.code !== 0) {
    throw new Error(
      `gh repo view failed: ${
        repoView.stderr.trim() ||
        (repoView.timedOut
          ? "killed by the GH_CALL_TIMEOUT deadline"
          : `exit ${repoView.code}`)
      }`,
    );
  }
  const repo = repoView.stdout.trim();

  const issueComments = await issueCommentsFor(
    repo,
    prNumber,
    checkFingerprintsArg,
  );

  // Preserve the legacy round-qualified marker behavior for manual retries.
  if (checkFingerprintsArg !== undefined) {
    return printAddressProbe(
      prNumber,
      issueComments,
      checkFingerprintsArg,
      durableFingerprintsArg,
      markerShaArg,
      reviewerSticky(issueComments, configuredReviewerOnly),
    );
  }

  const summary = await readSummaryReport(
    prNumber,
    repo,
    configuredReviewerOnly,
    issueComments,
    undefined,
    named,
  );
  if (summary.report === null) {
    printCliErr(`summary-findings: ${summary.failure}`);
    return 1;
  }
  printCliOut(formatJson(compactSummaryReport(summary.report), pretty));
  return 0;
}

// Run only as a script: the tests import this module for its helpers.
if (import.meta.main) {
  try {
    process.exit(await executeSummaryFindings());
  } catch (e) {
    console.error(
      `summary-findings: ${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }
}
