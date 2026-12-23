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
  lowerSeverity,
  readFindingGrounds,
  type GroundStatus,
  type SevereFindingGrounds,
} from "../../../../../../plugin/shared/drive/finding-grounds.ts";
import {
  bandFor,
  type LadderConfig,
  type LoadResult,
} from "../../../shared/review-threads/ladder.ts";
import type { PrSample, ReviewSample, ThreadSample } from "./sample.ts";
import { initiatingBotReviews } from "./sample.ts";
import { structuralChurn, type ChurnTrip } from "./state/churn.ts";
import type { RoundPaths } from "./state/round-paths.ts";
import type { RoundRecord } from "./state/round-records.ts";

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
}

export interface GroundsReplayInput {
  /** The decline-ladder config read best-effort; `null` or absent leaves the ladder replay unavailable. */
  ladder?: LoadResult | null;
  /** The durable per-round anchor evidence, for the churn-brake replay. */
  roundPaths?: readonly RoundPaths[];
  /** The round records holding each round's grounds reading. */
  roundRecords?: readonly RoundRecord[];
  churnAckRound?: number;
  churnRounds?: number;
  /** Why the churn-brake setting could not be read; the brake replay is then unavailable with this reason. */
  churnRoundsProblem?: string;
}

export interface LadderReplay {
  available: boolean;
  reason: string;
  ungrounded: number;
  /** Ungrounded findings whose round could not be attributed: left out of the replay, not counted as unchanged. */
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
  byAuthor: Record<string, ReviewerGrounds>;
  replay: GroundsReplay;
}

/** The round each distinct bot-reviewed head was: its order among initiating bot reviews. */
function roundByHead(reviews: readonly ReviewSample[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const r of initiatingBotReviews(reviews))
    if (!map.has(r.oid)) map.set(r.oid, map.size + 1);
  return map;
}

/**
 * Whether a lowered finding would fall below a band's severity clause, given
 * the finding's own round and category. This is the severity clause alone:
 * the full stance (`max_tier`, `self_inflicted`, the fail-open rule) is not
 * replayed, so a loss of this clause's admission is not a decline.
 */
function severityFloorDeclines(
  config: LadderConfig,
  round: number,
  severity: string,
  category: string,
): boolean {
  const band = bandFor(config, round);
  if (band === null) return false;
  const accept = band.accept;
  if (accept.unconditional || accept.minSeverity === undefined) return false;
  const rank = config.severityOrder.indexOf(severity);
  const floor = config.severityOrder.indexOf(accept.minSeverity);
  if (rank === -1 || floor === -1 || rank >= floor) return false;
  if (accept.categories?.includes(category) === true) return false;
  return true;
}

function sameTrip(a: ChurnTrip | null, b: ChurnTrip | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.kind === b.kind &&
    JSON.stringify(a.paths) === JSON.stringify(b.paths) &&
    JSON.stringify(a.rounds) === JSON.stringify(b.rounds)
  );
}

/** Whether a finding is still severe once an ungrounded one is read one severity lower. */
function severeAfterLowering(g: SevereFindingGrounds): boolean {
  return g.status === "present" || isSevereSeverity(lowerSeverity(g.severity));
}

/**
 * The round evidence with each severe round's fact recomputed from its
 * findings after the one-step lowering, or the count of severe rounds whose
 * grounds reading is missing or empty: a replay over partial evidence would
 * report an outcome the evidence cannot support.
 */
function loweredRounds(
  roundPaths: readonly RoundPaths[],
  roundRecords: readonly RoundRecord[],
): { ok: true; rounds: RoundPaths[] } | { ok: false; missing: number } {
  const byRound = new Map<number, RoundRecord>();
  for (const r of roundRecords) byRound.set(r.round, r);
  let missing = 0;
  const rounds = roundPaths.map((e) => {
    if (e.severe !== true) return e;
    const grounds = byRound.get(e.round)?.grounds;
    if (grounds === undefined || grounds.length === 0) {
      missing += 1;
      return e;
    }
    return grounds.some(severeAfterLowering) ? e : { ...e, severe: false };
  });
  return missing === 0 ? { ok: true, rounds } : { ok: false, missing };
}

/** Where the ladder's severity clause alone would change over the ungrounded findings. */
interface LadderCounts {
  wouldDecline: number;
  /** Ungrounded findings whose round could not be attributed: left out, not counted as unchanged. */
  unattributed: number;
}

function ladderDeclines(
  config: LadderConfig,
  ungrounded: ReadonlyArray<{ thread: ThreadSample }>,
  rounds: ReadonlyMap<string, number>,
): LadderCounts {
  let wouldDecline = 0;
  let unattributed = 0;
  for (const { thread } of ungrounded) {
    const round =
      thread.reviewedHeadOid === null
        ? undefined
        : rounds.get(thread.reviewedHeadOid);
    if (round === undefined) {
      unattributed += 1;
      continue;
    }
    const category = thread.category;
    if (
      !severityFloorDeclines(config, round, thread.severity, category) &&
      severityFloorDeclines(
        config,
        round,
        lowerSeverity(thread.severity),
        category,
      )
    )
      wouldDecline += 1;
  }
  return { wouldDecline, unattributed };
}

function ladderReplayOf(
  sample: PrSample,
  ungrounded: ReadonlyArray<{ thread: ThreadSample }>,
  loaded: LoadResult | null | undefined,
): LadderReplay {
  const config = loaded?.config ?? null;
  if (config === null)
    return {
      available: false,
      reason: loaded?.anomaly || "no decline-ladder config was read",
      ungrounded: ungrounded.length,
      unattributed: 0,
      wouldDecline: 0,
      changed: false,
    };
  const counts = ladderDeclines(
    config,
    ungrounded,
    roundByHead(sample.reviews),
  );
  return {
    available: true,
    reason: "",
    ungrounded: ungrounded.length,
    ...counts,
    changed: counts.wouldDecline > 0,
  };
}

function brakeReplayOf(input: GroundsReplayInput): BrakeReplay {
  if (input.roundPaths === undefined || input.roundPaths.length === 0)
    return {
      available: false,
      reason: "no durable round evidence was read",
      actualPark: null,
      wouldPark: null,
      changed: false,
    };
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
  if (input.roundRecords === undefined)
    return unavailable("no round records with grounds were read");
  const lowered = loweredRounds(input.roundPaths, input.roundRecords);
  if (!lowered.ok)
    return unavailable(
      `${lowered.missing} severe round(s) carry no grounds reading`,
    );
  const opts = { rounds: input.churnRounds ?? 4 };
  const base = {
    roundPaths: input.roundPaths,
    ...(input.churnAckRound === undefined
      ? {}
      : { churnAckRound: input.churnAckRound }),
  };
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

/** Read the grounds share per reviewer and the simulated ladder and brake replay. */
export function computeGroundsMetrics(
  sample: PrSample,
  input: GroundsReplayInput = {},
): GroundsMetrics {
  const byAuthor: Record<string, ReviewerGrounds> = Object.create(
    null,
  ) as Record<string, ReviewerGrounds>;
  const ungrounded: Array<{ thread: ThreadSample }> = [];
  for (const t of sample.threads) {
    if (!t.startedByBot || !isSevereSeverity(t.severity)) continue;
    const author = t.startedBy ?? "(unknown author)";
    byAuthor[author] ??= emptyGrounds();
    const reading = readFindingGrounds(t.body);
    tallyGrounds(byAuthor[author], reading.status);
    if (reading.status !== "present") ungrounded.push({ thread: t });
  }
  const buckets = Object.values(byAuthor);
  for (const bucket of buckets)
    bucket.groundedShare =
      bucket.severe === 0 ? null : bucket.grounded / bucket.severe;
  const severe = total(buckets, (b) => b.severe);
  const grounded = total(buckets, (b) => b.grounded);
  return {
    scope: "inline-threads",
    severe,
    grounded,
    absent: total(buckets, (b) => b.absent),
    unreadable: total(buckets, (b) => b.unreadable),
    groundedShare: severe === 0 ? null : grounded / severe,
    byAuthor,
    replay: {
      ladder: ladderReplayOf(sample, ungrounded, input.ladder),
      brake: brakeReplayOf(input),
    },
  };
}

function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`;
}

function renderLadderReplay(l: LadderReplay): string {
  if (!l.available) return `unavailable (${l.reason}) (simulated)`;
  const unattributed =
    l.unattributed > 0
      ? `; ${l.unattributed} left out, their round unattributed`
      : "";
  const replayed = l.ungrounded - l.unattributed;
  if (l.wouldDecline > 0)
    return `${l.wouldDecline}/${replayed} ungrounded severe claim(s) would lose a band's severity-clause admission; the full stance is not replayed${unattributed} (simulated)`;
  return `no severity-clause change over ${replayed} ungrounded severe claim(s)${unattributed} (simulated)`;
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
      : `${m.grounded}/${m.severe} severe bot findings grounded (${pct(m.groundedShare)}) · ${m.unreadable} unreadable · ${m.absent} absent`;
  lines.push(`  grounds    ${share}`);
  lines.push(
    "             (severe = high or blocker; grounds = where, what, when and so what; inline threads only)",
  );
  const authors = Object.entries(m.byAuthor).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  for (const [author, b] of authors)
    lines.push(
      `             ${author} — ${b.grounded}/${b.severe} severe claims grounded (${pct(b.groundedShare)}) · ${b.unreadable} unreadable · ${b.absent} absent`,
    );
  lines.push(`             ${declareGroundsThresholds()}`);
  lines.push(
    "  simulation (NOT applied — what the ladder and the churn brake would have done had ungrounded severe claims been read one severity lower):",
  );
  lines.push(`    ladder   ${renderLadderReplay(m.replay.ladder)}`);
  lines.push(`    brake    ${renderBrakeReplay(m.replay.brake)}`);
  return lines;
}
