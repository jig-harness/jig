// Scope: the attempts whose host went away. A lease that has run out by more
// than the grace, of an attempt that proposed nothing, ends the attempt, so
// another host may take the work. An attempt with a proposal ends this way only
// once a person stopped its work, or an hour after its lease when its pull
// request is open and no write of it is under way. The host that held it finds
// the attempt closed and can neither renew it nor reserve an effect for it.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  type Queries,
  safeInteger,
  storedIdentifier,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { blockingControls } from "./controls-in-force.ts";
import { openedPullEffect } from "./publication.ts";
import type { RecoveryMutation } from "./recovered.ts";

/** How long after its lease ran out an attempt is still its host's. A host
 * renews well before the end, so this is time for one that was slow. */
export const LAPSE_GRACE_MS = 60_000;
/** How long after its lease ran out a result waits for its host. Then a person
 * is told of an unpublished one, and an attempt whose pull request is open
 * ends. A shorter absence is a restart or a lost network. */
export const RESULT_AWAY_MS = 60 * 60_000;
/** How an attempt ended that its host never gave back. */
export const LAPSED = "released:lease-lapsed";
/** How an attempt on an issue ended whose host opened its pull request and went
 * away before it reported the end. */
export const PUBLISHED = "published";
const SHUTDOWN_TRY_RETURNED = "shutdown-try-returned";
const UNSETTLED =
  "status IN ('possibly-started','running','possibly-sent','escalated')";
/** An `effect` that keeps its work from going on: one that may still act, or
 * whose end only a person can say. The launch of an attempt that ended because
 * its host went away does not: that host may never settle it, and what it
 * started can reach no forge. */
export const holdsWork = sql.raw(`${UNSETTLED} AND NOT (effect_kind='launch'
  AND EXISTS (SELECT 1 FROM attempt AS lapsed WHERE lapsed.p=effect.p
    AND lapsed.work_id=effect.work_id AND lapsed.attempt_no=effect.attempt_no
    AND lapsed.terminal IN ('${LAPSED}','${PUBLISHED}')))`);
/** How a stopped attempt ends, also when its host gives it back itself. */
export const STOPPED = "released:stopped";
/** The results that may still need their host: of every open attempt, and of a
 * stopped one while a write of it is under way, which no stop settles. The
 * second part starts from the few unsettled effects, by their index. */
export const resultsOwedByHosts = sql`SELECT work_id,expires_ms FROM attempt
    WHERE p='work' AND terminal IS NULL AND proposal IS NOT NULL
  UNION SELECT a.work_id,a.expires_ms FROM effect AS unsettled
    JOIN attempt AS a ON a.p=unsettled.p AND a.work_id=unsettled.work_id
      AND a.attempt_no=unsettled.attempt_no
    WHERE unsettled.p='work' AND unsettled.effect_kind<>'launch'
      AND unsettled.${sql.raw(UNSETTLED)}
      AND a.terminal=${STOPPED} AND a.proposal IS NOT NULL`;
/** When the hosts of these results will have been away for an hour. */
export const resultAwayDeadlinesAfter = (fromMs: number) =>
  sql`SELECT expires_ms+${RESULT_AWAY_MS} AS at FROM (${resultsOwedByHosts}) AS owed
    WHERE expires_ms>${fromMs - RESULT_AWAY_MS}`;
/** The most attempts ended in one decision. */
const BATCH = 50;

export interface LapsedAttempt {
  readonly workId: string;
  readonly attempt: number;
  readonly hostId: string;
  /** Whether this lapse returned the work's one automatic retry. */
  readonly givenBack: boolean;
  /** Whether its targets are free. A write still under way holds them. */
  readonly targetsFreed: boolean;
}

/** A write of the attempt that may still act. Its isolated agent can reach no
 * forge, and a closed attempt can reserve nothing, so a launch alone holds
 * nothing back: its host settles it when it returns. */
export const writeUnderWay = (tx: Queries, workId: string, attempt: number) =>
  first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND effect_kind<>'launch' AND ${sql.raw(UNSETTLED)} LIMIT 1`,
  ) !== undefined;

/** Return one try across lapses and host shutdowns. Earlier lapse records
 * already account for their retry. Record a shutdown only if it returns one. */
export function giveBackInterruptedTry(
  tx: Queries,
  workId: string,
  attempt: number,
  shutdownAtMs?: number,
): boolean {
  if (workId.startsWith("pull:")) return false;
  const before = first(
    tx,
    sql`SELECT 1 FROM attempt WHERE p='work' AND work_id=${workId}
      AND attempt_no<>${attempt} AND terminal=${LAPSED}
      UNION ALL SELECT 1 FROM event_record
        WHERE p='work' AND family=${SHUTDOWN_TRY_RETURNED} AND entity=${workId}
      LIMIT 1`,
  );
  if (before) return false;
  const returned = first(
    tx,
    sql`UPDATE work_order SET remaining=1,next_due=coalesce(${shutdownAtMs ?? null},next_due)
      WHERE p='work' AND work_id=${workId} AND remaining=0 RETURNING remaining`,
  );
  if (returned && shutdownAtMs !== undefined)
    tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      VALUES ('work',${SHUTDOWN_TRY_RETURNED},${workId},${attempt},${workId},${shutdownAtMs},'{}')`);
  return returned !== undefined;
}

interface Due {
  readonly work_id: string;
  readonly attempt_no: bigint;
  readonly host_id: string;
}

/** Results whose host is away and whose work a person stopped. Only that host
 * holds the change, so nothing but the stop gives it up. */
const stoppedResults = (tx: Queries, endedMs: number, nowMs: number) =>
  tx
    .all<Due & { readonly target: string }>(
      sql`SELECT a.work_id,a.attempt_no,a.host_id,w.target FROM attempt AS a
        JOIN work_order AS w ON w.p=a.p AND w.work_id=a.work_id
        WHERE a.p='work' AND a.terminal IS NULL AND a.proposal IS NOT NULL
          AND a.expires_ms<=${endedMs} ORDER BY a.expires_ms,a.work_id`,
    )
    .filter(({ work_id, target }) =>
      blockingControls(tx, work_id, target, nowMs).includes("stop"),
    )
    .slice(0, BATCH);

/** Attempts whose pull request is open and whose host stayed away. Nothing of
 * them is left to publish. A write under way keeps its attempt open, so that
 * its outcome is settled first. */
const publishedResults = (tx: Queries, nowMs: number) =>
  tx.all<Due>(
    sql`SELECT a.work_id,a.attempt_no,a.host_id FROM attempt AS a
      WHERE a.p='work' AND a.terminal IS NULL AND a.proposal IS NOT NULL
        AND a.expires_ms<=${nowMs - RESULT_AWAY_MS}
        AND EXISTS (SELECT 1 FROM effect AS e WHERE ${openedPullEffect}
          AND e.work_id=a.work_id AND e.attempt_no=a.attempt_no)
        AND NOT EXISTS (SELECT 1 FROM effect AS e WHERE e.p='work'
          AND e.work_id=a.work_id AND e.attempt_no=a.attempt_no
          AND e.effect_kind<>'launch' AND e.${sql.raw(UNSETTLED)})
      ORDER BY a.expires_ms,a.work_id LIMIT ${BATCH}`,
  );

function lapse(
  tx: Queries,
  row: Due,
  terminal: typeof LAPSED | typeof STOPPED | typeof PUBLISHED,
): LapsedAttempt {
  const workId = storedIdentifier(row.work_id);
  const attempt = storedInteger(row.attempt_no, "attempt.attempt_no", 1);
  tx.run(sql`UPDATE attempt SET terminal=${terminal}
    WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt} AND terminal IS NULL`);
  const targetsFreed = !writeUnderWay(tx, workId, attempt);
  if (targetsFreed)
    tx.run(
      sql`DELETE FROM exclusive_target WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}`,
    );
  return {
    workId,
    attempt,
    hostId: storedIdentifier(row.host_id),
    givenBack:
      terminal === LAPSED && giveBackInterruptedTry(tx, workId, attempt),
    targetsFreed,
  };
}

export function lapseOperations(mutate: RecoveryMutation, now: () => number) {
  return {
    /** End the attempts whose host went away, oldest lease first. */
    lapseAttempts() {
      return mutate("work", ["directory"], (tx) => {
        const nowMs = safeInteger(now(), "Hub clock");
        const endedMs = nowMs - LAPSE_GRACE_MS;
        const due = tx.all<Due>(
          sql`SELECT work_id,attempt_no,host_id FROM attempt
            WHERE p='work' AND terminal IS NULL AND proposal IS NULL
              AND expires_ms<=${endedMs}
            ORDER BY expires_ms,work_id LIMIT ${BATCH}`,
        );
        const value = [
          ...due.map((row) => lapse(tx, row, LAPSED)),
          ...stoppedResults(tx, endedMs, nowMs).map((row) =>
            lapse(tx, row, STOPPED),
          ),
          ...publishedResults(tx, nowMs).map((row) =>
            lapse(tx, row, PUBLISHED),
          ),
        ];
        return { ...(value.length ? changed : unchanged), value };
      });
    },
  };
}
