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
} from "../../../../../../plugin/shared/drive/finding-grounds.ts";
import {
  bandFor,
  type LadderConfig,
  type LoadResult,
} from "../../../shared/review-threads/ladder.ts";
import type { PrSample, ReviewSample, ThreadSample } from "./sample.ts";
import { structuralChurn, type ChurnTrip } from "./state/churn.ts";
import type { RoundPaths } from "./state/round-paths.ts";
import type { RoundRecord } from "./state/round-records.ts";

/** Declared before the replay is read: thresholds for acting on the grounds report. */
export const GROUNDS_REPLAY_THRESHOLDS = {
  /** The fewest severe claims a reviewer needs before its share is acted on. */
  minSevereClaims: 1,
  /** Act when a reviewer's grounded share is below this share. */
  minGroundedShare: 0.5,
} as const;

/** The threshold declaration a reader sees before the simulated replay. */
export function declareGroundsThresholds(): string {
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
}

export interface LadderReplay {
  available: boolean;
  reason: string;
  ungrounded: number;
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
  const ordered = reviews
    .filter(
      (r) => r.isBot && r.initiating && r.oid !== "" && r.submittedAt !== "",
    )
    .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  const map = new Map<string, number>();
  for (const r of ordered) if (!map.has(r.oid)) map.set(r.oid, map.size + 1);
  return map;
}

/** Whether a lowered finding would fall below a band's severity floor, given the finding's own round and category. */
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

/** The rounds whose severe fact rested only on ungrounded severe findings, lowered to non-severe. */
function loweredRounds(input: GroundsReplayInput): RoundPaths[] | null {
  if (input.roundPaths === undefined || input.roundRecords === undefined)
    return null;
  const byRound = new Map<number, RoundRecord>();
  for (const r of input.roundRecords) byRound.set(r.round, r);
  return input.roundPaths.map((e) => {
    if (e.severe !== true) return e;
    const record = byRound.get(e.round);
    if (record?.grounds === undefined) return e;
    const grounded = record.grounds.some((g) => g.status === "present");
    return grounded ? e : { ...e, severe: false };
  });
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
      wouldDecline: 0,
      changed: false,
    };
  const rounds = roundByHead(sample.reviews);
  let wouldDecline = 0;
  for (const { thread } of ungrounded) {
    const round =
      thread.reviewedHeadOid === null
        ? 0
        : (rounds.get(thread.reviewedHeadOid) ?? 0);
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
  return {
    available: true,
    reason: "",
    ungrounded: ungrounded.length,
    wouldDecline,
    changed: wouldDecline > 0,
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
  const lowered = loweredRounds(input);
  if (lowered === null)
    return {
      available: false,
      reason: "no round records with grounds were read",
      actualPark: null,
      wouldPark: null,
      changed: false,
    };
  const opts = { rounds: input.churnRounds ?? 4 };
  const base = {
    roundPaths: input.roundPaths,
    ...(input.churnAckRound === undefined
      ? {}
      : { churnAckRound: input.churnAckRound }),
  };
  const actualPark = structuralChurn(base, opts);
  const wouldPark = structuralChurn({ ...base, roundPaths: lowered }, opts);
  return {
    available: true,
    reason: "",
    actualPark,
    wouldPark,
    changed: !sameTrip(actualPark, wouldPark),
  };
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
  let severe = 0;
  let grounded = 0;
  let absent = 0;
  let unreadable = 0;
  for (const t of sample.threads) {
    if (!t.startedByBot || !isSevereSeverity(t.severity)) continue;
    const author = t.startedBy ?? "(unknown author)";
    byAuthor[author] ??= {
      severe: 0,
      grounded: 0,
      absent: 0,
      unreadable: 0,
      groundedShare: null,
    };
    const bucket = byAuthor[author];
    const reading = readFindingGrounds(t.body);
    severe += 1;
    bucket.severe += 1;
    if (reading.status === "present") {
      grounded += 1;
      bucket.grounded += 1;
    } else {
      ungrounded.push({ thread: t });
      if (reading.status === "unreadable") {
        unreadable += 1;
        bucket.unreadable += 1;
      } else {
        absent += 1;
        bucket.absent += 1;
      }
    }
  }
  for (const bucket of Object.values(byAuthor))
    bucket.groundedShare =
      bucket.severe === 0 ? null : bucket.grounded / bucket.severe;
  return {
    severe,
    grounded,
    absent,
    unreadable,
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
  if (l.wouldDecline > 0)
    return `${l.wouldDecline}/${l.ungrounded} ungrounded severe claim(s) would fall below a band's severity clause and be declined (simulated)`;
  return `no change over ${l.ungrounded} ungrounded severe claim(s) (simulated)`;
}

function describePark(trip: ChurnTrip): string {
  return `${trip.kind} on ${trip.paths.slice(0, 5).join(", ")} in rounds ${trip.rounds.join(", ")}`;
}

function renderBrakeReplay(b: BrakeReplay): string {
  if (!b.available) return `unavailable (${b.reason}) (simulated)`;
  if (!b.changed) return `no change (simulated)`;
  if (b.wouldPark !== null)
    return `would park: ${describePark(b.wouldPark)} (simulated)`;
  return `would no longer park: the recorded evidence parked (simulated)`;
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
