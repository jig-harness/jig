// Scope: the attempts whose host went away. A lease that has run out by more
// than the grace, of an attempt that proposed nothing, ends the attempt, so
// another host may take the work. The host that held it finds the attempt
// closed and can neither renew it nor reserve an effect for it.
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
import type { RecoveryMutation } from "./recovered.ts";

/** How long after its lease ran out an attempt is still its host's. A host
 * renews well before the end, so this is time for one that was slow. */
export const LAPSE_GRACE_MS = 60_000;
/** How an attempt ended that its host never gave back. */
const LAPSED = "released:lease-lapsed";
const UNSETTLED =
  "status IN ('possibly-started','running','possibly-sent','escalated')";
/** An `effect` that keeps its work from going on: one that may still act, or
 * whose end only a person can say. The launch of a lapsed attempt does not:
 * its host may never settle it, and what it started can reach no forge. */
export const holdsWork = sql.raw(`${UNSETTLED} AND NOT (effect_kind='launch'
  AND EXISTS (SELECT 1 FROM attempt AS lapsed WHERE lapsed.p=effect.p
    AND lapsed.work_id=effect.work_id AND lapsed.attempt_no=effect.attempt_no
    AND lapsed.terminal='${LAPSED}'))`);
/** The most attempts ended in one decision. */
const BATCH = 50;

export interface LapsedAttempt {
  readonly workId: string;
  readonly attempt: number;
  readonly hostId: string;
  /** The work's spent try was given back: its first lapse only. */
  readonly givenBack: boolean;
  /** Whether its targets are free. A write still under way holds them. */
  readonly targetsFreed: boolean;
}

/** A write of the attempt that may still act. Its isolated agent can reach no
 * forge, and a closed attempt can reserve nothing, so a launch alone holds
 * nothing back: its host settles it when it returns. */
const writeUnderWay = (tx: Queries, workId: string, attempt: number) =>
  first(
    tx,
    sql`SELECT 1 FROM effect WHERE p='work' AND work_id=${workId} AND attempt_no=${attempt}
      AND effect_kind<>'launch' AND ${sql.raw(UNSETTLED)} LIMIT 1`,
  ) !== undefined;

/** A pull request's rounds and follow-up are offered by their own rules. Other
 * work gets its try back once, so a second lapse waits for a person. */
function giveBack(tx: Queries, workId: string, attempt: number): boolean {
  if (workId.startsWith("pull:")) return false;
  const before = first(
    tx,
    sql`SELECT 1 FROM attempt WHERE p='work' AND work_id=${workId}
      AND attempt_no<>${attempt} AND terminal=${LAPSED} LIMIT 1`,
  );
  if (before) return false;
  tx.run(
    sql`UPDATE work_order SET remaining=1 WHERE p='work' AND work_id=${workId} AND remaining=0`,
  );
  return true;
}

function lapse(
  tx: Queries,
  row: { work_id: string; attempt_no: bigint; host_id: string },
): LapsedAttempt {
  const workId = storedIdentifier(row.work_id);
  const attempt = storedInteger(row.attempt_no, "attempt.attempt_no", 1);
  tx.run(sql`UPDATE attempt SET terminal=${LAPSED}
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
    givenBack: giveBack(tx, workId, attempt),
    targetsFreed,
  };
}

export function lapseOperations(mutate: RecoveryMutation, now: () => number) {
  return {
    /** End the attempts whose host went away, oldest lease first. */
    lapseAttempts() {
      return mutate("work", ["directory"], (tx) => {
        const nowMs = safeInteger(now(), "Hub clock");
        const due = tx.all<{
          work_id: string;
          attempt_no: bigint;
          host_id: string;
        }>(
          sql`SELECT work_id,attempt_no,host_id FROM attempt
            WHERE p='work' AND terminal IS NULL AND proposal IS NULL
              AND expires_ms<=${nowMs - LAPSE_GRACE_MS}
            ORDER BY expires_ms,work_id LIMIT ${BATCH}`,
        );
        const value = due.map((row) => lapse(tx, row));
        return { ...(value.length ? changed : unchanged), value };
      });
    },
  };
}
