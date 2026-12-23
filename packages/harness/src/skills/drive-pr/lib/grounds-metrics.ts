/**
 * The loop-economy grounds block: how many of each reviewer's severe claims
 * (`high` or `blocker`) showed the four grounds, with unreadable counted
 * apart from absent, and a declared simulation of what the decline ladder and
 * the structural-churn brake would have done had ungrounded severe claims
 * been read one severity lower.
 *
 * It is a REPORT and nothing acts on it: recording grounds changes no
 * triage outcome, ladder verdict, park or exit code, and no threshold below
 * is applied. The thresholds are declared HERE, before the replay is read,
 * so a reader cannot choose them after seeing its result.
 */
import {
  isSevereSeverity,
  readFindingGrounds,
  type GroundStatus,
} from "../../../../../../plugin/shared/drive/finding-grounds.ts";
import type { PrSample, ThreadSample } from "./sample.ts";
import { structuralChurn, type ChurnTrip } from "./state/churn.ts";
import type { RecordedLadderVerdict } from "./state/ladder-verdict-model.ts";
import { ROUND_PATHS_WINDOW, type RoundPaths } from "./state/round-paths.ts";

/** Declared before the replay is read: thresholds for acting on the grounds report. */
const GROUNDS_REPLAY_THRESHOLDS = {
  /** The fewest severe claims a reviewer needs before its share is acted on. */
  minSevereClaims: 1,
  /** Act when a reviewer's grounded share is below this share. */
  minGroundedShare: 0.5,
} as const;

/** The threshold declaration a reader sees before the simulated replay. */
function declareGroundsThresholds(): string {
  return `thresholds declared before the replay is read: act on a reviewer with ${GROUNDS_REPLAY_THRESHOLDS.minSevereClaims}+ severe claim(s) whose grounded share is below ${(GROUNDS_REPLAY_THRESHOLDS.minGroundedShare * 100).toFixed(1)}%, or when the simulated ladder or churn-brake outcome changes`;
}

export interface ReviewerGrounds {
  severe: number;
  grounded: number;
  absent: number;
  unreadable: number;
  groundedShare: number | null;
  passJudged: number;
}

export interface GroundsReplayInput {
  /** Verdicts and their comparisons from the policy that decided each finding. */
  ladderVerdicts?: readonly RecordedLadderVerdict[];
  /** The durable per-round anchor evidence, for the churn-brake replay. */
  roundPaths?: readonly RoundPaths[];
  churnAckRound?: number;
  churnRounds?: number;
  /** Why the churn-brake setting could not be read; the brake replay is then unavailable with this reason. */
  churnRoundsProblem?: string;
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

export interface BrakeReplay {
  available: boolean;
  reason: string;
  actualPark: ChurnTrip | null;
  wouldPark: ChurnTrip | null;
  changed: boolean;
}

export interface GroundsReplay {
  ladder: LadderReplay;
  brake: BrakeReplay;
}

export interface GroundsMetrics {
  /** What the share and the replay read: bot-started inline review threads only, never summary findings. */
  scope: "inline-threads";
  severe: number;
  grounded: number;
  absent: number;
  unreadable: number;
  groundedShare: number | null;
  passJudged: number;
  byAuthor: Record<string, ReviewerGrounds>;
  replay: GroundsReplay;
}

function sameTrip(a: ChurnTrip | null, b: ChurnTrip | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.kind === b.kind &&
    JSON.stringify(a.paths) === JSON.stringify(b.paths) &&
    JSON.stringify(a.rounds) === JSON.stringify(b.rounds)
  );
}

/** Replace severity only with a comparison published alongside the same facts. */
function loweredRounds(roundPaths: readonly RoundPaths[]): {
  rounds: RoundPaths[];
  missing: number;
} {
  let missing = 0;
  const rounds = roundPaths.map((entry) => {
    if (entry.severe === false) return entry;
    if (entry.loweredSevere === undefined) {
      missing += 1;
      return entry;
    }
    return { ...entry, severe: entry.loweredSevere };
  });
  return { rounds, missing };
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

function brakeReplayOf(input: GroundsReplayInput): BrakeReplay {
  const unavailable = (reason: string): BrakeReplay => ({
    available: false,
    reason,
    actualPark: null,
    wouldPark: null,
    changed: false,
  });
  if (input.churnRoundsProblem !== undefined)
    return unavailable(
      `the churn-brake setting could not be read: ${input.churnRoundsProblem}`,
    );
  const opts = { rounds: input.churnRounds ?? 4 };
  const ack = input.churnAckRound ?? 0;
  const paths = (input.roundPaths?.filter((p) => p.round > ack) ?? []).slice(
    -ROUND_PATHS_WINDOW,
  );
  if (paths.length === 0)
    return unavailable("no durable round evidence was read");
  const lowered = loweredRounds(paths);
  if (opts.rounds !== 0 && lowered.missing > 0)
    return unavailable(
      `${lowered.missing} round(s) carry no matching grounds comparison`,
    );
  const base = { roundPaths: paths };
  const actualPark = structuralChurn(base, opts);
  const wouldPark = structuralChurn(
    { ...base, roundPaths: lowered.rounds },
    opts,
  );
  return {
    available: true,
    reason: "",
    actualPark,
    wouldPark,
    changed: !sameTrip(actualPark, wouldPark),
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

/** A recorded judgment applies only to the same finding and claimed severity. */
function verdictFor(
  thread: ThreadSample,
  verdicts: ReadonlyMap<string, RecordedLadderVerdict>,
): RecordedLadderVerdict | undefined {
  const verdict = verdicts.get(thread.threadId);
  return verdict?.severity === thread.severity ? verdict : undefined;
}

function readBotGrounds(
  sample: PrSample,
  records: GroundsReplayInput["ladderVerdicts"],
) {
  const byAuthor: Record<string, ReviewerGrounds> = Object.create(null);
  const verdicts = new Map(records?.map((record) => [record.key, record]));
  const ungrounded: (RecordedLadderVerdict | undefined)[] = [];
  const severe = sample.threads.filter(
    (thread) => thread.startedByBot && isSevereSeverity(thread.severity),
  );
  for (const thread of severe) {
    const author = thread.startedBy ?? "(unknown author)";
    byAuthor[author] ??= emptyGrounds();
    const bucket = byAuthor[author];
    const verdict = verdictFor(thread, verdicts);
    const pass = verdict?.passGrounds;
    const status = pass ?? readFindingGrounds(thread.body).status;
    bucket.passJudged += Number(pass !== undefined);
    tallyGrounds(bucket, status);
    if (status !== "present")
      ungrounded.push(status === "absent" ? verdict : undefined);
  }
  return { byAuthor, ungrounded };
}

/** Read the grounds share per reviewer and the simulated ladder and brake replay. */
export function computeGroundsMetrics(
  sample: PrSample,
  input: GroundsReplayInput = {},
): GroundsMetrics {
  const { byAuthor, ungrounded } = readBotGrounds(sample, input.ladderVerdicts);
  const buckets = Object.values(byAuthor);
  for (const bucket of buckets)
    bucket.groundedShare = bucket.grounded / bucket.severe;
  const severe = total(buckets, (b) => b.severe);
  const grounded = total(buckets, (b) => b.grounded);
  return {
    scope: "inline-threads",
    severe,
    grounded,
    absent: total(buckets, (b) => b.absent),
    unreadable: total(buckets, (b) => b.unreadable),
    groundedShare: severe === 0 ? null : grounded / severe,
    passJudged: total(buckets, (b) => b.passJudged),
    byAuthor,
    replay: {
      ladder: ladderReplayOf(ungrounded),
      brake: brakeReplayOf(input),
    },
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

function describePark(trip: ChurnTrip): string {
  return `${trip.kind} on ${trip.paths.slice(0, 5).join(", ")} in rounds ${trip.rounds.join(", ")}`;
}

/**
 * The brake replay compares the churn predicate over the final retained
 * window, not the gate's decision at each round: a trip is the predicate's
 * result, which the live gate may still have withheld (lost evidence, an
 * unmeasured newest round, an unchanged head or base).
 */
function renderBrakeReplay(b: BrakeReplay): string {
  if (!b.available) return `unavailable (${b.reason}) (simulated)`;
  if (!b.changed)
    return `no predicate change over the final retained window (simulated)`;
  if (b.wouldPark !== null)
    return `churn predicate would trip over the final retained window: ${describePark(b.wouldPark)} (simulated)`;
  return `churn predicate would no longer trip over the final retained window (simulated)`;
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
    "             (severe = high or blocker; grounds = where, what, when and so what; inline threads only)",
  );
  const authors = Object.entries(m.byAuthor).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  for (const [author, b] of authors)
    lines.push(
      `             ${author} — ${b.grounded}/${b.severe} severe claims grounded (${pct(b.groundedShare)}) · ${b.unreadable} unreadable · ${b.absent} absent · ${b.passJudged} judged by the pass`,
    );
  lines.push(`             ${declareGroundsThresholds()}`);
  lines.push(
    "  simulation (NOT applied — what the ladder and the churn brake would have done had ungrounded severe claims been read one severity lower):",
  );
  lines.push(`    ladder   ${renderLadderReplay(m.replay.ladder)}`);
  lines.push(`    brake    ${renderBrakeReplay(m.replay.brake)}`);
  return lines;
}
