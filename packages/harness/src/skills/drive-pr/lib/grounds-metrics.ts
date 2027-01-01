/**
 * The loop-economy grounds block: how many of each reviewer's severe claims
 * (`high` or `blocker`) showed the four grounds, with unreadable counted
 * apart from absent, and a declared simulation of what the decline ladder
 * would have done had ungrounded severe claims been read one severity lower.
 * The structural-churn brake is not simulated: a round's evidence holds its
 * severity and files, not the pass's judgment of each finding, so a replay
 * could contradict the share printed above it.
 *
 * It is a REPORT and nothing acts on it: recording grounds changes no
 * triage outcome, ladder verdict, park or exit code, and no threshold is
 * applied. Thresholds for acting on it are the caller's to declare, before the
 * replay is read; it prints them above the replay, or says there are none.
 */
import {
  isSevereSeverity,
  readFindingGrounds,
  type GroundStatus,
} from "../../../../../../plugin/shared/drive/finding-grounds.ts";
import type { PrSample, ThreadSample } from "./sample.ts";
import {
  computeRulingMetrics,
  renderRulingMetrics,
  type RulingMetrics,
} from "./ruling-metrics.ts";
import type { ArbiterRuling } from "./state/rulings.ts";
import type { RecordedLadderVerdict } from "./state/ladder-verdict-model.ts";
import type { SummaryFinding } from "../summary-findings.ts";

/** The caller's own thresholds for acting on a reviewer; the report only prints them. */
export interface GroundsThresholds {
  /** Act when a reviewer's grounded share is below this percentage. */
  belowPercent: number;
  /** The fewest severe claims a reviewer needs before its share is acted on. */
  minClaims: number;
}

/** The threshold declaration a reader sees before the simulated replay. */
function declareGroundsThresholds(t: GroundsThresholds | null): string {
  return t === null
    ? "thresholds none declared: a measurement only (--grounds-act-below and --grounds-min-claims declare them)"
    : `thresholds declared before the replay is read: act on a reviewer with ${t.minClaims}+ severe claim(s) whose grounded share is below ${t.belowPercent}%`;
}

export interface ReviewerGrounds {
  severe: number;
  grounded: number;
  absent: number;
  unreadable: number;
  groundedShare: number | null;
  passJudged: number;
}

/** A summary-only finding as far as this report reads it. */
export type SummaryClaim = Pick<
  SummaryFinding,
  "fingerprint" | "source" | "reviewer" | "path" | "line" | "severity" | "text"
>;

export interface GroundsReplayInput {
  /** Verdicts and their comparisons from the policy that decided each finding. */
  ladderVerdicts?: readonly RecordedLadderVerdict[];
  /** The arbiter's rulings this clone holds; absent when the drive state could not be read. */
  rulings?: readonly ArbiterRuling[];
  /** The reviewers' summary-only findings, which have no thread. */
  summaryFindings?: readonly SummaryClaim[];
  /** Why the summary-only findings could not be read; the report then says so. */
  summaryProblem?: string;
  /** The action thresholds the caller declared, when it declared any. */
  thresholds?: GroundsThresholds | undefined;
}

export interface LadderReplay {
  available: boolean;
  reason: string;
  ungrounded: number;
  /** Ungrounded claims with no comparison from their triage round. */
  unattributed: number;
  wouldDecline: number;
  changed: boolean;
}

export interface GroundsReplay {
  ladder: LadderReplay;
}

export interface GroundsMetrics {
  /** What the share and the replay read: bot-started inline review threads, and summary-only findings when they were read. */
  scope: "inline-threads" | "inline-threads-and-summary";
  /** Why the summary-only findings are not counted; `null` when they are. */
  summaryProblem: string | null;
  severe: number;
  grounded: number;
  absent: number;
  unreadable: number;
  groundedShare: number | null;
  passJudged: number;
  /** The caller's declared action thresholds; `null` when it declared none. */
  thresholds: GroundsThresholds | null;
  byAuthor: Record<string, ReviewerGrounds>;
  replay: GroundsReplay;
  /** The rulings on those severe claims (`ruling-metrics.ts`); absent when none could be read. */
  rulings?: RulingMetrics;
}

function ladderReplayOf(
  ungrounded: readonly (RecordedLadderVerdict | undefined)[],
): LadderReplay {
  const compared = ungrounded.filter((v) => v?.loweredStance !== undefined);
  const wouldDecline = compared.filter(
    (v) => v?.stance === "accepted" && v.loweredStance === "declined",
  ).length;
  const available = compared.length > 0 || ungrounded.length === 0;
  return {
    available,
    reason: available
      ? ""
      : "no comparisons were recorded with these findings' ladder verdicts",
    ungrounded: ungrounded.length,
    unattributed: ungrounded.length - compared.length,
    wouldDecline,
    changed: wouldDecline > 0,
  };
}

/** One reviewer's severe-claim counts, before any reading is folded in. */
function emptyGrounds(): ReviewerGrounds {
  return {
    severe: 0,
    grounded: 0,
    absent: 0,
    unreadable: 0,
    groundedShare: null,
    passJudged: 0,
  };
}

/** Fold one severe finding's grounds reading into its reviewer's counts. */
function tallyGrounds(bucket: ReviewerGrounds, status: GroundStatus): void {
  bucket.severe += 1;
  if (status === "present") bucket.grounded += 1;
  else if (status === "unreadable") bucket.unreadable += 1;
  else bucket.absent += 1;
}

/** A count summed over each reviewer's counts, so a total is never kept twice. */
function total(
  buckets: readonly ReviewerGrounds[],
  pick: (bucket: ReviewerGrounds) => number,
): number {
  return buckets.reduce((n, bucket) => n + pick(bucket), 0);
}

/** One severe claim, inline or summary-only. */
interface SevereClaim {
  key: string;
  reviewer: string;
  severity: string;
  text: string | null | undefined;
}

/** GraphQL names a bot without the `[bot]` that REST appends. */
const reviewerName = (login: string | null | undefined): string =>
  login ? login.replace(/\[bot\]$/, "") : "(unknown author)";

/** Whether a carried summary finding restates the finding of `thread`. */
function restates(finding: SummaryClaim, thread: ThreadSample): boolean {
  return (
    finding.line !== null &&
    (thread.line === finding.line || thread.originalLine === finding.line) &&
    thread.path === finding.path &&
    thread.severity === finding.severity &&
    reviewerName(thread.startedBy) === reviewerName(finding.reviewer)
  );
}

/**
 * The summary findings with no inline thread of their own. The reader already
 * leaves out a fresh entry that has one; a carried backlog entry can restate
 * an earlier round's thread, and each thread accounts for one such entry.
 */
function withoutThreads(
  findings: readonly SummaryClaim[],
  threads: readonly ThreadSample[],
): SummaryClaim[] {
  const unmatched = [...threads];
  return findings.filter((finding) => {
    if (finding.source !== "backlog") return true;
    const at = unmatched.findIndex((thread) => restates(finding, thread));
    if (at >= 0) unmatched.splice(at, 1);
    return at < 0;
  });
}

function severeClaims(
  sample: PrSample,
  summary: readonly SummaryClaim[],
): SevereClaim[] {
  const threads = sample.threads.filter((thread) => thread.startedByBot);
  return [
    ...threads.map((thread) => ({
      key: thread.threadId,
      reviewer: reviewerName(thread.startedBy),
      severity: thread.severity,
      text: thread.body,
    })),
    ...withoutThreads(summary, threads).map((finding) => ({
      key: finding.fingerprint,
      reviewer: reviewerName(finding.reviewer),
      severity: finding.severity,
      text: finding.text,
    })),
  ].filter((claim) => isSevereSeverity(claim.severity));
}

function readBotGrounds(sample: PrSample, input: GroundsReplayInput) {
  const byAuthor: Record<string, ReviewerGrounds> = Object.create(null);
  const verdicts = new Map(input.ladderVerdicts?.map((v) => [v.key, v]));
  const ungrounded: (RecordedLadderVerdict | undefined)[] = [];
  for (const claim of severeClaims(sample, input.summaryFindings ?? [])) {
    const bucket = byAuthor[claim.reviewer] ?? emptyGrounds();
    byAuthor[claim.reviewer] = bucket;
    // A recorded judgment applies only to the severity it was made for.
    const recorded = verdicts.get(claim.key);
    const verdict =
      recorded?.severity === claim.severity ? recorded : undefined;
    const pass = verdict?.passGrounds;
    const status = pass ?? readFindingGrounds(claim.text).status;
    bucket.passJudged += Number(pass !== undefined);
    tallyGrounds(bucket, status);
    if (status !== "present")
      ungrounded.push(status === "absent" ? verdict : undefined);
  }
  return { byAuthor, ungrounded };
}

/** Read the grounds share per reviewer and the simulated ladder replay. */
export function computeGroundsMetrics(
  sample: PrSample,
  input: GroundsReplayInput = {},
): GroundsMetrics {
  const { byAuthor, ungrounded } = readBotGrounds(sample, input);
  const buckets = Object.values(byAuthor);
  for (const bucket of buckets)
    bucket.groundedShare = bucket.grounded / bucket.severe;
  const severe = total(buckets, (b) => b.severe);
  const summaryProblem =
    input.summaryFindings === undefined
      ? (input.summaryProblem ?? "summary findings not read")
      : null;
  const grounded = total(buckets, (b) => b.grounded);
  const claims = severeClaims(sample, input.summaryFindings ?? []);
  return {
    scope:
      summaryProblem === null ? "inline-threads-and-summary" : "inline-threads",
    summaryProblem,
    severe,
    grounded,
    absent: total(buckets, (b) => b.absent),
    unreadable: total(buckets, (b) => b.unreadable),
    groundedShare: severe === 0 ? null : grounded / severe,
    passJudged: total(buckets, (b) => b.passJudged),
    thresholds: input.thresholds ?? null,
    byAuthor,
    replay: {
      ladder: ladderReplayOf(ungrounded),
    },
    ...(input.rulings === undefined
      ? {}
      : {
          rulings: computeRulingMetrics(
            input.rulings,
            new Set(claims.map((claim) => claim.key)),
          ),
        }),
  };
}

function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`;
}

function renderLadderReplay(l: LadderReplay): string {
  const missing =
    l.unattributed > 0
      ? `; ${l.unattributed} without a recorded comparison`
      : "";
  if (!l.available) return `unavailable (${l.reason}${missing}) (simulated)`;
  const replayed = l.ungrounded - l.unattributed;
  return `${l.wouldDecline}/${replayed} compared ungrounded severe claim(s) would switch from accepted to declined${missing} (simulated)`;
}

/** Render the grounds share per reviewer and the declared, simulated replay. */
export function renderGroundsMetrics(m: GroundsMetrics): string[] {
  const lines: string[] = [];
  const share =
    m.severe === 0
      ? "no severe bot findings to read"
      : `${m.grounded}/${m.severe} severe bot findings grounded (${pct(m.groundedShare)}) · ${m.unreadable} unreadable · ${m.absent} absent · ${m.passJudged} judged by the pass`;
  lines.push(`  grounds    ${share}`);
  lines.push(
    `             (severe = high or blocker; grounds = where, what, when and so what; ${m.summaryProblem === null ? "inline threads and summary-only findings" : `inline threads only: ${m.summaryProblem}`})`,
  );
  const authors = Object.entries(m.byAuthor).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  for (const [author, b] of authors)
    lines.push(
      `             ${author} — ${b.grounded}/${b.severe} severe claims grounded (${pct(b.groundedShare)}) · ${b.unreadable} unreadable · ${b.absent} absent · ${b.passJudged} judged by the pass`,
    );
  lines.push(`             ${declareGroundsThresholds(m.thresholds)}`);
  lines.push(
    "  simulation (NOT applied — what the ladder would have done had ungrounded severe claims been read one severity lower):",
  );
  lines.push(`    ladder   ${renderLadderReplay(m.replay.ladder)}`);
  if (m.rulings !== undefined) lines.push(renderRulingMetrics(m.rulings));
  return lines;
}
