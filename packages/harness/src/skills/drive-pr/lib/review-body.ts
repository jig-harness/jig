/**
 * The findings a review-object reviewer (`review.reviewer_evidence:
 * review_object`) puts only in the body of its pull-request review, never in
 * a thread: CodeRabbit's "Outside diff range comments", "Nitpick comments",
 * "Duplicate comments" and "Follow-up" sections. The thread count never sees them, so
 * `summary-findings.ts` reports them as summary findings, answered with
 * `answer-summary-finding.ts` like the sticky's bullets.
 *
 * A body is read only in a format Jig knows, named by the reviewer's built-in
 * profile (`reviewer-profiles.ts`): another reviewer's body is not parsed
 * until it has a format of its own. Each format was read off that reviewer's
 * real reviews.
 *
 * A section's heading declares how many entries it holds, and CodeRabbit
 * marks each entry with its own `<!-- cr-comment:… -->` id. Fewer entries
 * read than a heading declares, or than the body has ids, means the format
 * moved under the parser, and the shortfall is reported as `unaccounted`
 * findings rather than dropped: an entry the parser cannot see must block
 * convergence, not vanish into it.
 */
import type { SummaryFinding, SummaryReport } from "../summary-findings.ts";
import { fingerprintOf } from "../../../../../../plugin/shared/review-summary/finding-fingerprint.ts";
import type { ReviewBodyFormat } from "../../../../../../plugin/shared/reviewer-profiles.ts";
import { severityOf } from "../../../../../../plugin/shared/drive/severity-formats.ts";
import {
  parseCodeRabbitBody,
  type ParsedReviewBody,
} from "../../../../../../plugin/shared/review-summary/coderabbit-body.ts";
import type { ReviewObject } from "./status/review-object.ts";

const PARSERS: Readonly<
  Record<ReviewBodyFormat, (body: string) => ParsedReviewBody>
> = {
  coderabbit: parseCodeRabbitBody,
};

/** `body` read in `format`. */
function parseReviewBody(
  format: ReviewBodyFormat,
  body: string,
): ParsedReviewBody {
  return PARSERS[format](body);
}

/**
 * The entries of `review` the parser could not read: per section, the count
 * its heading declares beyond the entries read, then every entry id no entry
 * read took. The two signals are not known to name the same entries, so each
 * keeps its own obligation. Keyed by the review,
 * so an answer to one review's unreadable entry never stands for another's.
 */
function unreadSlots(
  review: ReviewObject,
  parsed: ParsedReviewBody,
): { fingerprint: string; text: string }[] {
  const scope = `unaccounted-${review.commit.slice(0, 12)}-${review.id}`;
  const slots: { fingerprint: string; text: string }[] = [];
  for (const [kind, count] of Object.entries(parsed.declared)) {
    const read = parsed.entries.filter((e) => e.section === kind).length;
    for (let i = read; i < count; i++)
      slots.push({
        fingerprint: `${scope}-${kind}-${i + 1}`,
        text: `Review ${review.id} declares ${count} ${kind} comment(s) in its body but only ${read} could be read. Read the review and answer this slot explicitly.`,
      });
  }
  const read = new Set(parsed.entries.map((e) => e.id));
  const unread = parsed.ids.filter((id) => !read.has(id));
  for (let i = 0; i < unread.length; i++)
    slots.push({
      fingerprint: `${scope}-unread-${i + 1}`,
      text: `Review ${review.id} marks ${unread.length} comment(s) in its body that could not be read. Read the review and answer this slot explicitly.`,
    });
  return slots;
}

export interface ReviewBodyInput {
  pr: number;
  /** The reviewer's bot login, whose formats read each entry's severity. */
  login: string;
  format: ReviewBodyFormat;
  /** Every review the reviewer submitted on the pull request, oldest first. */
  reviews: ReviewObject[];
  /** The answered fingerprints, with fix-dependent answers dated against `commit`. */
  addressedAt: (commit: string) => Set<string>;
}

/**
 * The summary-finding report of the reviews' bodies. Every review is read,
 * newest first: a later review does not repeat an earlier one's entries, and
 * an entry several repeat is one finding, dated against the newest review
 * that carries it, so a fix-dependent answer holds until the reviewer raises
 * the finding again on or after the commit it names.
 */
export function reviewBodyReport(input: ReviewBodyInput): SummaryReport {
  const findings: SummaryFinding[] = [];
  const seen = new Set<string>();
  const answered = new Map<string, Set<string>>();
  let declaredTotal = 0;
  const addressedAt = (commit: string): Set<string> => {
    const known = answered.get(commit);
    if (known !== undefined) return known;
    const computed = input.addressedAt(commit);
    answered.set(commit, computed);
    return computed;
  };
  for (const review of input.reviews.toReversed()) {
    const push = (f: Omit<SummaryFinding, "addressed">) => {
      if (seen.has(f.fingerprint)) return;
      seen.add(f.fingerprint);
      const addressed = addressedAt(review.commit).has(f.fingerprint);
      findings.push({ ...f, reviewer: input.login, addressed });
    };
    const parsed = parseReviewBody(input.format, review.body);
    for (const e of parsed.entries) {
      push({
        fingerprint: fingerprintOf(e.path, e.lines, e.text),
        source: "review-body",
        path: e.path,
        line: Number.parseInt(e.lines, 10),
        severity: severityOf(e.text, input.login),
        category: "unknown",
        text: e.text,
      });
    }
    for (const slot of unreadSlots(review, parsed)) {
      push({
        ...slot,
        source: "unaccounted",
        path: "(unknown)",
        line: null,
        severity: "unknown",
        category: "unknown",
      });
    }
    declaredTotal += Object.values(parsed.declared).reduce((a, b) => a + b, 0);
  }
  return {
    pr: input.pr,
    stickyCommentId: null,
    declaredUnanchored: declaredTotal,
    total: findings.length,
    findings,
    unaddressed: findings.filter((f) => !f.addressed),
    ignoredBacklog: [],
    notBlockingBacklog: [],
  };
}
