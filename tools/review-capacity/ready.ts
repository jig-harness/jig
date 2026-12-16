/**
 * Pull requests ready for a person to approve or merge, as waits. The log
 * has no row for a pull request becoming ready or leaving that state (the
 * dispatch board's ready episodes are designed, not written), so the study
 * reads what the log does keep:
 *
 * - a wait begins when a drive ends converged, or when a `ready` notice is
 *   delivered (which also names its lane, merge now or approve first);
 * - it ends exactly at a forge fact's merge or close, or at a delegated
 *   merge (which no person waited on); otherwise no later than a follow-up's
 *   start (a merge), or a new drive's start on the pull request (readiness
 *   lost, with the re-drive's cause: a conflict with its base, its head moved
 *   past the verified head, or a re-arm). A merge during a drive ends no
 *   ready wait: the drive's start already did.
 *
 * A notice delivered after the pull request merged or closed opens no wait.
 * A wait with no end seen is only known to have begun: a merge with no
 * follow-up and no forge fact leaves no row, so unless a forge fact says the
 * pull request is still open, it counts in the upper bound only.
 *
 * A merge that ends no wait the rows showed is still a wait nobody saw
 * begin: it is kept as an unseen wait, which began no earlier than the
 * last moment the rows show its pull request was not ready (a drive's
 * start, which lost readiness), or than `unseenWaitMs` before the merge
 * when the study assumes a limit, so an upper bound on the queue includes
 * it and the observed queue does not. A merge or close the forge reports
 * for a pull request no row names is an unseen wait too.
 */
import type { ClosedBy, Episode, LostCause } from "./episodes.ts";
import { type ForgeFact, launchMs, prNumber, type TimedRow } from "./rows.ts";

type Lane = "merge-now" | "approve-first" | "lane unrecorded";

interface Entry {
  ms: number;
  kind: "entry";
  lane: Lane;
}

interface Exit {
  ms: number;
  kind: "exit";
  closedBy: ClosedBy;
  bounded: boolean;
  lostCause?: LostCause;
  redriveMs?: number;
}

type Move = Entry | Exit;

const DRIVES: ReadonlySet<string> = new Set(["rearm", "takeover"]);
const MERGES: ReadonlySet<ClosedBy> = new Set(["merged", "delegated merge"]);
/** Exits that end a pull request for good: after the first, the rest (a follow-up started again, a forge fact after a delegated merge) are the same end. */
const FINAL: ReadonlySet<ClosedBy> = new Set([...MERGES, "closed"]);

/** Why a drive started on a pull request that was ready: its re-drive cause. */
export function lostCause(reason: string): LostCause {
  const at = reason.indexOf("re-drive of ");
  if (at < 0) return "re-armed";
  const why = reason.slice(at);
  if (why.includes("past the verified head")) return "head moved";
  if (why.includes("conflict")) return "conflict";
  return "other";
}

function laneOf(reason: string): Lane {
  const found = /ready to merge, (merge-now|approve-first)/.exec(reason);
  return (found?.[1] as Lane | undefined) ?? "lane unrecorded";
}

const merge = (ms: number, bounded: boolean): Exit => ({
  ms,
  kind: "exit",
  closedBy: "merged",
  bounded,
});

function driveMoves(row: TimedRow): Move[] {
  if (row.kind !== "ended") return [];
  const moves: Move[] = [
    {
      ms: launchMs(row),
      kind: "exit",
      closedBy: "lost readiness",
      bounded: true,
      lostCause: lostCause(row.reason),
      ...(row.durationMs === null ? {} : { redriveMs: row.durationMs }),
    },
  ];
  if (row.class === "converged")
    moves.push({ ms: row.ms, kind: "entry", lane: "lane unrecorded" });
  return moves;
}

function movesOf(row: TimedRow, forged: boolean): Move[] {
  if (row.kind === "event") {
    if (row.event === "ready")
      return [{ ms: row.ms, kind: "entry", lane: laneOf(row.reason) }];
    if (row.event === "delegated merge merged")
      return [
        {
          ms: row.ms,
          kind: "exit",
          closedBy: "delegated merge",
          bounded: false,
        },
      ];
    return [];
  }
  if (DRIVES.has(row.stage)) return driveMoves(row);
  if (row.stage === "followup" && !forged) return [merge(launchMs(row), true)];
  return [];
}

function forgeMoves(fact: ForgeFact | undefined): Move[] {
  if (fact === undefined || fact.closedMs === null) return [];
  if (fact.mergedMs !== null) return [merge(fact.mergedMs, false)];
  return [
    { ms: fact.closedMs, kind: "exit", closedBy: "closed", bounded: false },
  ];
}

/** Exits before entries at the same moment: a run's start ends the wait before its own end begins the next. */
const byTime = (a: Move, b: Move) =>
  a.ms - b.ms || (a.kind === b.kind ? 0 : a.kind === "exit" ? -1 : 1);

interface Work {
  repo: string;
  target: string;
  rows: TimedRow[];
}

function opened(work: Work, entry: Entry): Episode {
  return {
    source: "ready",
    repo: work.repo,
    target: work.target,
    cause: entry.lane,
    family: "review",
    openMs: entry.ms,
    closeMs: null,
    closedBy: null,
    earliestOpenMs: entry.ms,
    closeBounded: false,
    reopens: 0,
  };
}

function close(episode: Episode, exit: Exit): Episode {
  return {
    ...episode,
    closeMs: exit.ms,
    closedBy: exit.closedBy,
    closeBounded: exit.bounded,
    family:
      exit.closedBy === "delegated merge" ? "self-clearing" : episode.family,
    ...(exit.lostCause === undefined ? {} : { lostCause: exit.lostCause }),
    ...(exit.redriveMs === undefined ? {} : { redriveMs: exit.redriveMs }),
  };
}

/** The latest moment before `exit` at which the rows show the pull request not ready: a drive's start. */
function notReadyAt(work: Work, exit: Exit): number | null {
  let at: number | null = null;
  for (const row of work.rows) {
    if (row.kind !== "ended" || !DRIVES.has(row.stage)) continue;
    const launch = launchMs(row);
    if (launch < exit.ms && (at === null || launch > at)) at = launch;
  }
  return at;
}

/** A merge no seen wait led to: it began no earlier than the last proof of non-readiness before it, nor than the assumed limit. */
function unseen(work: Work, exit: Exit, unseenWaitMs: number | null): Episode {
  const before = notReadyAt(work, exit);
  const limit = unseenWaitMs === null ? null : exit.ms - unseenWaitMs;
  const earliest =
    before === null ? limit : limit === null ? before : Math.max(before, limit);
  const seen = close(
    opened(work, { ms: exit.ms, kind: "entry", lane: "lane unrecorded" }),
    exit,
  );
  return { ...seen, earliestOpenMs: earliest, unseen: true };
}

/** One pull request's moves, in order, as waits. */
class Sweep {
  readonly out: Episode[] = [];
  private open: Episode | null = null;
  private finished = false;

  private readonly work: Work;
  private readonly unseenWaitMs: number | null;

  constructor(work: Work, unseenWaitMs: number | null) {
    this.work = work;
    this.unseenWaitMs = unseenWaitMs;
  }

  entry(move: Entry): void {
    if (this.open === null) {
      if (!this.finished) this.open = opened(this.work, move);
    } else if (this.open.cause === "lane unrecorded")
      this.open.cause = move.lane;
  }

  exit(move: Exit): void {
    if (FINAL.has(move.closedBy)) {
      if (this.finished) return;
      this.finished = true;
    }
    if (this.open !== null) this.out.push(close(this.open, move));
    else if (MERGES.has(move.closedBy))
      this.out.push(unseen(this.work, move, this.unseenWaitMs));
    this.open = null;
  }

  /** The waits, the last one still open: affirmed when the forge says the pull request is open, else with no end seen. */
  end(stillOpen: boolean): Episode[] {
    const last = this.open;
    if (last !== null)
      this.out.push(stillOpen ? last : { ...last, endUnseen: true });
    return this.out;
  }
}

function sweep(
  work: Work,
  moves: Move[],
  unseenWaitMs: number | null,
  stillOpen: boolean,
): Episode[] {
  const state = new Sweep(work, unseenWaitMs);
  for (const move of moves.sort(byTime)) {
    if (move.kind === "entry") state.entry(move);
    else state.exit(move);
  }
  return state.end(stillOpen);
}

const prKey = (repo: string, number: number) => `${repo} PR #${number}`;

/** One pull request's rows, and a work entry for each forge fact whose pull request holds none. */
function workOf(
  rows: readonly TimedRow[],
  facts: readonly ForgeFact[],
): Map<string, Work> {
  const byWork = new Map<string, Work>();
  for (const row of rows) {
    const number = prNumber(row.target);
    if (number === null) continue;
    const key = prKey(row.repo, number);
    const work = byWork.get(key) ?? {
      repo: row.repo,
      target: row.target,
      rows: [],
    };
    work.rows.push(row);
    byWork.set(key, work);
  }
  for (const fact of facts) {
    const key = prKey(fact.repo, fact.number);
    if (!byWork.has(key))
      byWork.set(key, {
        repo: fact.repo,
        target: `PR #${fact.number}`,
        rows: [],
      });
  }
  return byWork;
}

/** Every ready pull request in `rows` (and every forge fact) as a wait, with the merges no seen wait led to. */
export function readyEpisodes(
  rows: readonly TimedRow[],
  facts: readonly ForgeFact[],
  unseenWaitMs: number | null,
): Episode[] {
  const forge = new Map(facts.map((f) => [prKey(f.repo, f.number), f]));
  const out: Episode[] = [];
  for (const [key, work] of workOf(rows, facts)) {
    const fact = forge.get(key);
    const moves = work.rows.flatMap((row) => movesOf(row, fact !== undefined));
    const stillOpen = fact !== undefined && fact.closedMs === null;
    out.push(
      ...sweep(work, [...moves, ...forgeMoves(fact)], unseenWaitMs, stillOpen),
    );
  }
  return out;
}
