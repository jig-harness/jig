import { ok } from "../../shared/outcome.ts";
import {
  and,
  eq,
  isNull,
  type SQL,
  sql,
} from "../../shared/vendor/drizzle.mjs";
import {
  completeDueRead,
  markByHead,
  takeDueRead,
  type TargetKind,
} from "../core/world-operations.ts";
import { type HubDatabase, implement } from "./prepared.ts";
import { worldFacts, worldTargets } from "./schema.ts";
import {
  isTime,
  markedAt,
  minuteOf,
  READS_A_MINUTE,
  refuse,
} from "./world-write.ts";

const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 15 * FIRST_RETRY_MS;

export const markByHeadImpl = implement(
  markByHead,
  (db, partition, { head, now }) => {
    if (!isTime(now)) return refuse(markByHead.name, "now is no time");
    return markWhere(
      db,
      partition,
      now,
      and(
        eq(worldTargets.open, 1),
        sql`${worldTargets.target} in (select ${worldFacts.target} from ${worldFacts} where ${worldFacts.partition} = ${partition} and ${worldFacts.fact} = 'head' and ${worldFacts.value} = ${JSON.stringify(head)})`,
      ),
    );
  },
);

/** Marks to be read, at `now`, each target of `partition` that `where` holds for; `marked` lists them. */
export function markWhere(
  db: HubDatabase,
  partition: string,
  now: number,
  where: SQL | undefined,
) {
  const mark = db
    .update(worldTargets)
    .set(markedAt(now))
    .where(and(eq(worldTargets.partition, partition), where))
    .returning({ target: worldTargets.target })
    .prepare();
  return ok({
    statements: [mark],
    run: () => ({ marked: mark.all().map((row) => row.target) }),
  });
}

export const takeDueReadImpl = implement(
  takeDueRead,
  (db, partition, { now, recoverAt }) => {
    if (!isTime(now)) return refuse(takeDueRead.name, "now is no time");
    if (recoverAt !== undefined && (!isTime(recoverAt) || recoverAt <= now))
      return refuse(takeDueRead.name, "recoverAt must be after now");
    const minute = minuteOf(now);
    // A target whose minute is spent is not a candidate, so it never hides one
    // that is.
    const take = db
      .update(worldTargets)
      .set({
        readDueAt: recoverAt ?? null,
        markedAt: null,
        readsInMinute: sql`case when ${worldTargets.readMinuteAt} = ${minute} then ${worldTargets.readsInMinute} + 1 else 1 end`,
        readMinuteAt: minute,
      })
      .where(
        and(
          eq(worldTargets.partition, partition),
          sql`${worldTargets.target} = (select ${worldTargets.target} from ${worldTargets} where ${worldTargets.partition} = ${partition} and ${worldTargets.readDueAt} <= ${now} and not (${worldTargets.readMinuteAt} = ${minute} and ${worldTargets.readsInMinute} >= ${READS_A_MINUTE}) order by ${worldTargets.readDueAt}, ${worldTargets.target} limit 1)`,
        ),
      )
      .returning({ target: worldTargets.target, kind: worldTargets.kind })
      .prepare();
    return ok({
      statements: [take],
      run: () => {
        const row = take.all()[0];
        return row === undefined
          ? null
          : { target: row.target, kind: row.kind as TargetKind };
      },
    });
  },
);

export const completeDueReadImpl = implement(
  completeDueRead,
  (db, partition, { target, recoverAt, retryFrom, notBefore }) => {
    if (retryFrom !== undefined && !isTime(retryFrom))
      return refuse(completeDueRead.name, "retryFrom is no time");
    if (notBefore !== undefined && !isTime(notBefore))
      return refuse(completeDueRead.name, "notBefore is no time");
    if (retryFrom !== undefined && notBefore !== undefined)
      return refuse(
        completeDueRead.name,
        "a completion defers by retryFrom or notBefore, not both",
      );
    const delay = sql`min(${MAX_RETRY_MS}, max(${FIRST_RETRY_MS}, ${worldTargets.readRetryDelay} * 2))`;
    const clear = db
      .update(worldTargets)
      .set(
        notBefore !== undefined
          ? { readDueAt: notBefore }
          : retryFrom === undefined
            ? { readDueAt: null, readRetryDelay: 0 }
            : {
                readDueAt: sql`${retryFrom} + ${delay}`,
                readRetryDelay: delay,
              },
      )
      .where(
        and(
          eq(worldTargets.partition, partition),
          eq(worldTargets.target, target),
          // A reset deferral only moves the read later, so a delivery's mark
          // during the read does not stop it. It still settles the claim it
          // was given: a newer claim owns the read now, and its due time
          // stands. A completion or a backoff keeps both guards.
          eq(worldTargets.readDueAt, recoverAt),
          notBefore === undefined ? isNull(worldTargets.markedAt) : undefined,
        ),
      )
      .returning({ target: worldTargets.target })
      .prepare();
    return ok({
      statements: [clear],
      run: () => ({ completed: clear.all().length > 0 }),
    });
  },
);
