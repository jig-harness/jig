/**
 * The tick's scheduled progress review (`progress-review.ts`), on the host
 * that owns the repository and only when the machine file enables
 * `progress_review`. It runs after the ranking, from what the tick already
 * holds: the tracker snapshot and the priorities record the ranking read,
 * the ranking it kept, and the line's own records in the state database
 * (launches, the outcome log's last row, open needs). It sends no outside
 * call for them. Past its gate (due, the hour's starts not spent) it reads
 * the epics in progress and closed in the trailing 28 days through the
 * tracker port (`progress-review-epics.ts`).
 */
import type { Database } from "bun:sqlite";
import { currentIso, currentMs } from "../../shared/time.ts";
import { latestRanking } from "./allocation-store.ts";
import type { ProgressReviewSettings } from "./progress-review-config.ts";
import type { DigestInput, DigestNeed } from "./progress-review-digest.ts";
import {
  reviewProgress,
  type ReviewStatus,
  scheduledGate,
  urgentLine,
} from "./progress-review.ts";
import { readEpics } from "./progress-review-epics.ts";
import { amendReceipt, takeReviewLock, type TickReceipt } from "../receipts.ts";
import { lastReviewed } from "./progress-review-store.ts";
import { stateDb } from "./state.ts";
import { failureText } from "../../shared/failure-text.ts";
import type { PreparedPriorities } from "./tick-priorities.ts";

/** The progress review's part of a repository's report. */
export interface ProgressReviewPart {
  status: ReviewStatus["status"] | "failed-to-run" | "held";
  reason?: string;
  run?: string;
  urgent?: string;
  proposals?: number;
}

/** The line's records the review reads for `repo` (its slug and checkout path), from the state database. */
export function lineInputs(
  db: Database,
  repo: { slug: string; path?: string },
): Pick<DigestInput, "launches" | "outcomeLog" | "needs"> {
  const readAt = currentIso();
  const keys = [repo.slug, repo.path ?? repo.slug];
  const launches = db
    .query<{ item: string; at: string }, [string, string]>(
      "SELECT item, MAX(created_at) AS at FROM launches WHERE repo IN (?, ?) AND item IS NOT NULL GROUP BY item",
    )
    .all(keys[0] as string, keys[1] as string);
  const last = db
    .query<{ seq: number | null }, [string, string]>(
      "SELECT MAX(seq) AS seq FROM log WHERE repo IN (?, ?)",
    )
    .get(keys[0] as string, keys[1] as string);
  const needs = db
    .query<DigestNeed, [string, string]>(
      "SELECT target, cause, opened_at AS since FROM need_open WHERE repo IN (?, ?) AND absent_at IS NULL ORDER BY target, cause",
    )
    .all(keys[0] as string, keys[1] as string);
  return {
    launches: {
      complete: true,
      readAt,
      lastByItem: Object.fromEntries(launches.map((l) => [l.item, l.at])),
    },
    outcomeLog: { complete: true, readAt, lastSeq: last?.seq ?? null },
    needs: { complete: true, readAt, rows: needs },
  };
}

/** The review's input for one prepared repository: the tick's snapshot and record read, the kept ranking, the line's records. */
function preparedInput(
  db: Database,
  p: PreparedPriorities,
  settings: ProgressReviewSettings,
  nowMs: number,
): Omit<DigestInput, "previous"> {
  const kept = latestRanking(db, p.slug);
  // A tick that ran meanwhile may have kept a newer ranking, which is not this snapshot's.
  const ranking =
    kept?.input.snapshot.readAt === p.snapshot.readAt ? kept : null;
  return {
    repo: p.slug,
    nowMs,
    policy: settings.policy,
    tracker: {
      items: p.snapshot.items,
      readAt: p.snapshot.readAt,
      complete: p.trackerComplete,
      population: "pickups",
    },
    priorities: {
      revision: p.read.record?.revision ?? null,
      complete: p.read.complete,
      readAt: p.snapshot.readAt,
    },
    ranking: {
      inputHash: ranking?.inputHash ?? null,
      readAt: ranking === null ? null : currentIso(),
      objectives: Object.fromEntries(
        Object.entries(ranking?.classes ?? {}).map(([k, c]) => [
          k,
          c.objective,
        ]),
      ),
    },
    ...lineInputs(db, { slug: p.slug, path: p.report.path }),
    epics: null,
  };
}

/**
 * The scheduled reviews of a tick whose receipt is written and whose locks
 * are given up, so a slow reading holds back no tick's launches; the
 * receipt is written again with their parts.
 */
export async function reviewAfterAct(
  receipt: TickReceipt,
  context: {
    priorities?: readonly PreparedPriorities[];
    options: { machine?: { progressReview?: ProgressReviewSettings } | null };
    nowMs: number;
  },
): Promise<void> {
  if (receipt.defect !== undefined) return;
  const { priorities, options, nowMs } = context;
  if (await reviewPrepared(priorities, options.machine, nowMs))
    amendReceipt(receipt);
}

/**
 * Run each prepared repository's scheduled review when the host enables
 * it, putting its part on the repository's report; whether any part was
 * put. One process at a time reviews on a host. The epics are read only for
 * a review past its gate (due, the hour's starts not spent). A failure is
 * the repository's part, never the tick's.
 */
export async function reviewPrepared(
  prepared: readonly PreparedPriorities[] | undefined,
  machine: { progressReview?: ProgressReviewSettings } | null | undefined,
  nowMs: number,
  clock: () => number = currentMs,
): Promise<boolean> {
  const settings = machine?.progressReview;
  const first = prepared?.[0];
  if (settings?.enabled !== true || first === undefined) return false;
  const lock = takeReviewLock(first.stateRoot);
  if ("heldBy" in lock) {
    for (const p of prepared ?? [])
      p.report.progressReview = {
        status: "held",
        reason: `another process is reviewing: ${lock.heldBy}`,
      };
    return true;
  }
  try {
    await reviewEach(prepared ?? [], settings, nowMs, clock);
  } finally {
    lock.release();
  }
  return true;
}

async function reviewEach(
  prepared: readonly PreparedPriorities[],
  settings: ProgressReviewSettings,
  nowMs: number,
  clock: () => number,
): Promise<void> {
  for (const p of prepared) {
    try {
      p.report.progressReview = partOf(
        await reviewOne(p, settings, nowMs, clock),
      );
    } catch (error) {
      p.report.progressReview = {
        status: "failed-to-run",
        reason: `the progress review failed: ${failureText(error)}`,
      };
    }
  }
}

/** One repository's scheduled review: past its gate, read the epics, then review. */
async function reviewOne(
  p: PreparedPriorities,
  settings: ProgressReviewSettings,
  nowMs: number,
  clock: () => number,
): Promise<ReviewStatus> {
  const db = stateDb(p.stateRoot);
  const held = scheduledGate(db, p.slug, nowMs, settings.everyMs);
  if (held !== null) return held;
  const previous = lastReviewed(db, p.slug)?.digest?.epics;
  const epics = await readEpics(p.epics, nowMs, previous);
  return reviewProgress(
    db,
    { ...preparedInput(db, p, settings, nowMs), epics: epics.reading },
    { trigger: "scheduled", everyMs: settings.everyMs, clock },
  );
}

function partOf(status: ReviewStatus): ProgressReviewPart {
  if (status.status === "not-due" || status.status === "budget")
    return { status: status.status, reason: status.reason };
  return {
    status: status.status,
    run: status.run,
    urgent: urgentLine(status.report.urgent),
    proposals: status.report.proposals.length,
    ...(status.report.failureClass === null
      ? {}
      : { reason: `failure class ${status.report.failureClass}` }),
  };
}
