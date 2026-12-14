/**
 * The one implementation of each storage operation the core names
 * (`plugin/hub/core/operations.ts`), written with Drizzle's SQLite query
 * builder over a synchronous database: `bun:sqlite` and Durable Object
 * SQLite both give one, so every adapter runs these same statements
 * ([design/control-plane.md § Storage](../../../design/control-plane.md#storage)).
 *
 * An implementation prepares every statement it will send before it sends
 * the first, and its `run` sends them with no await between them, so the
 * storage implementation (`storage.ts`) commits a change's statements in
 * one synchronous transaction. Every statement filters on, or writes, the
 * partition it was prepared for. A decision sits in a statement's
 * condition (an insert that takes a row only where it is free), never in
 * code between a read and a write: `run` reads what a conditional
 * statement returned to say whether it applied. What breaks an invariant
 * the statements keep (a row a conflict proved there that a read then
 * misses, a stored progress cell that is not JSON) is a `Defect`, thrown to
 * the unit's boundary, never answered as data.
 */
import { Defect, failed, ok } from "../../shared/outcome.ts";
import {
  and,
  eq,
  inArray,
  isNotNull,
  lt,
  lte,
  type SQL,
  type SQLWrapper,
  type SQLiteColumn,
  type SQLiteTable,
  sql,
} from "../../shared/vendor/drizzle.mjs";
import {
  finishJob,
  IN_FLIGHT_READ_MS,
  type JsonValue,
  readInFlightRead,
  readJob,
  readJobSchedules,
  releaseInFlightRead,
  removeJobSchedule,
  saveJobProgress,
  saveJobSchedule,
  takeInFlightRead,
  takeJobLease,
  trimExpired,
} from "../core/operations.ts";
import { CLAIM_IMPLEMENTATIONS } from "./claims.ts";
import { OWNER_IMPLEMENTATIONS } from "./owners.ts";
import { OWNER_UNDO_IMPLEMENTATIONS } from "./owner-undos.ts";
import { enrollmentOperations } from "./enrollment.ts";
import { FEED_TRIMMABLE, feedOperations } from "./feed.ts";
import {
  type HubDatabase,
  implement,
  type Implementation,
} from "./prepared.ts";
import { expiredStagedParts } from "./line-staging.ts";
import { reportOperations } from "./reports.ts";
import {
  hubEnrollmentAudit,
  hubJoinAttempts,
  hubJoins,
  hubReportCheckpoints,
  hubReports,
  inFlightReads,
  jobLeases,
  jobSchedules,
} from "./schema.ts";
import {
  CHANGE_IMPLEMENTATIONS,
  CHANGE_TRIMMABLE,
  trimChangeLog,
} from "./change-log.ts";
import {
  WEBHOOK_IMPLEMENTATIONS,
  WEBHOOK_TRIMMABLE,
} from "./webhook-operations.ts";
import {
  trimClosedWork,
  WORLD_IMPLEMENTATIONS,
  WORLD_TRIMMABLE,
} from "./world-operations.ts";

export type { HubDatabase, Implementation };

/** The first row a statement returned, if any. */
function first<T>(rows: readonly T[]): T | undefined {
  return rows[0];
}

/** Whether `value` is a whole number of milliseconds a time column holds. */
function isTime(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

/** A refusal for input no correct statement can be prepared from. */
function refuse(
  op: string,
  reason: string,
): { ok: false; failure: { code: "refused"; reason: string } } {
  return failed("refused", `${op}: ${reason}`);
}

/** The condition that picks the in-flight read of `target` in `partition`. */
function inFlightKey(partition: string, target: string) {
  return and(
    eq(inFlightReads.partition, partition),
    eq(inFlightReads.target, target),
  );
}

const takeInFlightReadImpl = implement(
  takeInFlightRead,
  (db, partition, { target, holder, now }) => {
    if (!isTime(now)) return refuse(takeInFlightRead.name, "now is no time");
    const deadlineAt = now + IN_FLIGHT_READ_MS;
    const take = db
      .insert(inFlightReads)
      .values({ partition, target, holder, takenAt: now, deadlineAt })
      .onConflictDoUpdate({
        target: [inFlightReads.partition, inFlightReads.target],
        set: { holder, takenAt: now, deadlineAt },
        setWhere: lte(inFlightReads.deadlineAt, now),
      })
      .returning({ deadlineAt: inFlightReads.deadlineAt })
      .prepare();
    const held = db
      .select({ holder: inFlightReads.holder, until: inFlightReads.deadlineAt })
      .from(inFlightReads)
      .where(inFlightKey(partition, target))
      .prepare();
    return ok({
      statements: [take, held],
      run: () => {
        const taken = first(take.all());
        if (taken !== undefined)
          return { taken: true, until: taken.deadlineAt } as const;
        // The row the insert conflicted with is there in this transaction.
        const row = first(held.all());
        if (row === undefined)
          throw new Defect(
            `the in-flight read of ${target} in ${partition} was neither taken nor found`,
          );
        return { taken: false, holder: row.holder, until: row.until } as const;
      },
    });
  },
);

const releaseInFlightReadImpl = implement(
  releaseInFlightRead,
  (db, partition, { target, holder }) => {
    const release = db
      .delete(inFlightReads)
      .where(
        and(
          eq(inFlightReads.partition, partition),
          eq(inFlightReads.target, target),
          eq(inFlightReads.holder, holder),
        ),
      )
      .returning({ target: inFlightReads.target })
      .prepare();
    return ok({
      statements: [release],
      run: () => ({ released: release.all().length > 0 }),
    });
  },
);

const readInFlightReadImpl = implement(
  readInFlightRead,
  (db, partition, { target }) => {
    const read = db
      .select({
        target: inFlightReads.target,
        holder: inFlightReads.holder,
        takenAt: inFlightReads.takenAt,
        deadlineAt: inFlightReads.deadlineAt,
      })
      .from(inFlightReads)
      .where(inFlightKey(partition, target))
      .prepare();
    return ok({
      statements: [read],
      run: () => first(read.all()) ?? null,
    });
  },
);

/** Whether `value` is what JSON text parses to. */
function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;
  switch (typeof value) {
    case "boolean":
    case "string":
      return true;
    case "number":
      // JSON text has no NaN or Infinity: they would be stored as null.
      return Number.isFinite(value);
    case "object":
      return Array.isArray(value)
        ? value.every(isJsonValue)
        : Object.values(value).every(isJsonValue);
    default:
      return false;
  }
}

/** Whether `value` is an array or a plain object, as JSON text parses to. */
function isPlainContainer(value: object): boolean {
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Whether `value` equals `stored`, its JSON round trip, array holes and own properties included. */
function sameJson(value: unknown, stored: unknown): boolean {
  if (value === null || typeof value !== "object") return value === stored;
  if (stored === null || typeof stored !== "object") return false;
  if (Array.isArray(value) !== Array.isArray(stored)) return false;
  if (!isPlainContainer(value)) return false;
  return sameOwnProperties(value, stored);
}

/** Whether `value` and `stored` have the same own keys, each holding the same JSON. */
function sameOwnProperties(value: object, stored: object): boolean {
  const keys = Reflect.ownKeys(value);
  if (keys.length !== Reflect.ownKeys(stored).length) return false;
  return keys.every(
    (key) =>
      Object.hasOwn(stored, key) &&
      sameJson(
        (value as Record<PropertyKey, unknown>)[key],
        (stored as Record<PropertyKey, unknown>)[key],
      ),
  );
}

/**
 * `job`'s stored progress as the value it was stored from; `null` when none
 * is stored. Progress is written as JSON, so a cell that does
 * not parse is a broken invariant: a defect, which the unit's boundary
 * reports, never progress a run would resume from.
 */
function progressOf(job: string, text: string | null): JsonValue | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Defect(`the stored progress of ${job} is not JSON`, {
      cause: error,
    });
  }
  if (!isJsonValue(parsed))
    throw new Defect(`the stored progress of ${job} is not a JSON value`);
  return parsed;
}

const takeJobLeaseImpl = implement(
  takeJobLease,
  (db, partition, { job, holder, now, leaseMs }) => {
    if (!isTime(now) || !isTime(leaseMs) || leaseMs <= 0)
      return refuse(
        takeJobLease.name,
        "now and leaseMs must be whole milliseconds, leaseMs above 0",
      );
    const until = now + leaseMs;
    const take = db
      .insert(jobLeases)
      .values({
        partition,
        job,
        holder,
        leaseUntil: until,
        startedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [jobLeases.partition, jobLeases.job],
        set: {
          holder,
          leaseUntil: until,
          updatedAt: now,
          startedAt: now,
        },
        // Free or lapsed; a live lease is never taken again, not even by
        // its own holder's id, so two runs given one id cannot both run.
        setWhere: sql`${jobLeases.holder} is null or ${jobLeases.leaseUntil} is null or ${jobLeases.leaseUntil} <= ${now}`,
      })
      .returning({ progress: jobLeases.progress })
      .prepare();
    const held = db
      .select({ holder: jobLeases.holder, until: jobLeases.leaseUntil })
      .from(jobLeases)
      .where(and(eq(jobLeases.partition, partition), eq(jobLeases.job, job)))
      .prepare();
    return ok({
      statements: [take, held],
      run: () => {
        const taken = first(take.all());
        if (taken !== undefined)
          return {
            taken: true,
            until,
            progress: progressOf(job, taken.progress),
          } as const;
        // A lease not taken is held: a holder and an unlapsed time.
        const row = first(held.all());
        if (row?.holder == null || row.until === null)
          throw new Defect(
            `the lease of ${job} in ${partition} was neither taken nor found held`,
          );
        return { taken: false, holder: row.holder, until: row.until } as const;
      },
    });
  },
);

const saveJobProgressImpl = implement(
  saveJobProgress,
  (db, partition, { job, holder, now, leaseMs, progress, release }) => {
    if (!isTime(now) || !isTime(leaseMs) || leaseMs <= 0)
      return refuse(
        saveJobProgress.name,
        "now and leaseMs must be whole milliseconds, leaseMs above 0",
      );
    const text = encodeProgress(saveJobProgress.name, progress);
    if (!text.ok) return text;
    const save = db
      .update(jobLeases)
      .set({
        progress: text.value,
        ...(release
          ? { holder: null, leaseUntil: null }
          : { leaseUntil: now + leaseMs }),
        updatedAt: now,
      })
      .where(
        and(
          eq(jobLeases.partition, partition),
          eq(jobLeases.job, job),
          eq(jobLeases.holder, holder),
          sql`${jobLeases.leaseUntil} > ${now}`,
        ),
      )
      .returning({ job: jobLeases.job })
      .prepare();
    return ok({
      statements: [save],
      run: () => ({ saved: save.all().length > 0 }),
    });
  },
);

const finishJobImpl = implement(
  finishJob,
  (db, partition, { job, holder, now, progress }) => {
    if (!isTime(now)) return refuse(finishJob.name, "now is no time");
    const text =
      progress === undefined
        ? ok(null)
        : encodeProgress(finishJob.name, progress);
    if (!text.ok) return text;
    const finish = db
      .update(jobLeases)
      .set({
        holder: null,
        leaseUntil: null,
        progress: text.value,
        finishedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(jobLeases.partition, partition),
          eq(jobLeases.job, job),
          eq(jobLeases.holder, holder),
        ),
      )
      .returning({ job: jobLeases.job })
      .prepare();
    return ok({
      statements: [finish],
      run: () => ({ finished: finish.all().length > 0 }),
    });
  },
);

function encodeProgress(operation: string, value: JsonValue) {
  if (!isJsonValue(value))
    return refuse(
      operation,
      "progress must survive JSON unchanged: no NaN, Infinity or undefined",
    );
  const text = JSON.stringify(value);
  return sameJson(value, JSON.parse(text))
    ? ok(text)
    : refuse(
        operation,
        "progress must survive JSON unchanged: no holes, toJSON or non-plain objects",
      );
}

const readJobImpl = implement(readJob, (db, partition, { job }) => {
  const read = db
    .select({
      job: jobLeases.job,
      holder: jobLeases.holder,
      leaseUntil: jobLeases.leaseUntil,
      progress: jobLeases.progress,
      startedAt: jobLeases.startedAt,
      finishedAt: jobLeases.finishedAt,
      updatedAt: jobLeases.updatedAt,
    })
    .from(jobLeases)
    .where(and(eq(jobLeases.partition, partition), eq(jobLeases.job, job)))
    .prepare();
  return ok({
    statements: [read],
    run: () => {
      const row = first(read.all());
      return row === undefined
        ? null
        : { ...row, progress: progressOf(job, row.progress) };
    },
  });
});

/** The condition that picks `job`'s schedule row in `partition`. */
function scheduleKey(partition: string, job: string) {
  return and(eq(jobSchedules.partition, partition), eq(jobSchedules.job, job));
}

const saveJobScheduleImpl = implement(
  saveJobSchedule,
  (db, partition, { job, nextRunAt, everyMs, now }) => {
    if (!isTime(now) || !isTime(nextRunAt))
      return refuse(
        saveJobSchedule.name,
        "now and nextRunAt must be whole milliseconds",
      );
    if (everyMs !== null && (!isTime(everyMs) || everyMs <= 0))
      return refuse(
        saveJobSchedule.name,
        "everyMs must be null or whole milliseconds above 0",
      );
    const save = db
      .insert(jobSchedules)
      .values({ partition, job, nextRunAt, everyMs, updatedAt: now })
      .onConflictDoUpdate({
        target: [jobSchedules.partition, jobSchedules.job],
        set: { nextRunAt, everyMs, updatedAt: now },
      })
      .prepare();
    return ok({
      statements: [save],
      run: () => {
        save.run();
        return { saved: true } as const;
      },
    });
  },
);

const readJobSchedulesImpl = implement(readJobSchedules, (db, partition) => {
  const read = db
    .select({
      job: jobSchedules.job,
      nextRunAt: jobSchedules.nextRunAt,
      everyMs: jobSchedules.everyMs,
      updatedAt: jobSchedules.updatedAt,
    })
    .from(jobSchedules)
    .where(eq(jobSchedules.partition, partition))
    .orderBy(jobSchedules.job)
    .prepare();
  return ok({ statements: [read], run: () => read.all() });
});

const removeJobScheduleImpl = implement(
  removeJobSchedule,
  (db, partition, { job }) => {
    const remove = db
      .delete(jobSchedules)
      .where(scheduleKey(partition, job))
      .returning({ job: jobSchedules.job })
      .prepare();
    return ok({
      statements: [remove],
      run: () => ({ removed: remove.all().length > 0 }),
    });
  },
);

/**
 * The tables a retention rule may trim, and the time columns it may trim
 * them by: each the second column of an index that starts with the
 * partition, so a trim finds the partition's expired rows through that
 * index alone and deletes them by row id. A column named in `only` trims
 * the rows that condition holds for, through a partial index on it.
 */
const TRIMMABLE: Readonly<
  Record<
    string,
    {
      readonly table: SQLiteTable;
      readonly partition: SQLiteColumn;
      readonly columns: Readonly<Record<string, SQLiteColumn>>;
      readonly only?: Readonly<Record<string, SQL>>;
    }
  >
> = {
  hub_joins: {
    table: hubJoins,
    partition: hubJoins.partition,
    columns: { expires_at: hubJoins.expiresAt },
  },
  hub_join_attempts: {
    table: hubJoinAttempts,
    partition: hubJoinAttempts.partition,
    columns: { received_at: hubJoinAttempts.receivedAt },
  },
  hub_enrollment_audit: {
    table: hubEnrollmentAudit,
    partition: hubEnrollmentAudit.partition,
    columns: { occurred_at: hubEnrollmentAudit.occurredAt },
  },
  hub_reports: {
    table: hubReports,
    partition: hubReports.partition,
    columns: { receipt_reported_at: hubReports.reportedAt },
    only: { receipt_reported_at: sql`${hubReports.kind} = 'receipt'` },
  },
  in_flight_reads: {
    table: inFlightReads,
    partition: inFlightReads.partition,
    columns: { deadline_at: inFlightReads.deadlineAt },
  },
  ...WEBHOOK_TRIMMABLE,
  ...WORLD_TRIMMABLE,
  ...CHANGE_TRIMMABLE,
  ...FEED_TRIMMABLE,
};

/** Expire payloads while retaining revision comparisons in the active incarnation. */
function trimReportBodies(
  db: HubDatabase,
  partition: string,
  before: number,
  limit: number,
) {
  const oldest = db
    .select({ id: sql<number>`rowid` })
    .from(hubReports)
    .where(
      and(
        eq(hubReports.partition, partition),
        lt(hubReports.reportedAt, before),
        isNotNull(hubReports.body),
      ),
    )
    .orderBy(hubReports.reportedAt)
    .limit(limit);
  const clear = db
    .update(hubReports)
    .set({ body: null })
    .where(inArray(sql`rowid`, oldest))
    .returning({ id: sql<number>`rowid` })
    .prepare();
  return ok({
    statements: [clear],
    run: () => ({ deleted: clear.all().length }),
  });
}

function trimRetiredReports(
  db: HubDatabase,
  partition: string,
  before: number,
  limit: number,
) {
  const retired = db
    .select({ incarnation: hubReportCheckpoints.incarnation })
    .from(hubReportCheckpoints)
    .where(
      and(
        eq(hubReportCheckpoints.partition, partition),
        lt(hubReportCheckpoints.retiredAt, before),
      ),
    );
  const oldest = db
    .select({ id: sql<number>`rowid` })
    .from(hubReports)
    .where(
      and(
        eq(hubReports.partition, partition),
        inArray(hubReports.incarnation, retired),
      ),
    )
    .limit(limit);
  return deleteOldest(db, hubReports, oldest);
}

function deleteOldest(db: HubDatabase, table: SQLiteTable, oldest: SQLWrapper) {
  const trim = db
    .delete(table)
    .where(inArray(sql`rowid`, oldest))
    .returning({ id: sql<number>`rowid` })
    .prepare();
  return ok({
    statements: [trim],
    run: () => ({ deleted: trim.all().length }),
  });
}

/** What a trim of `table` by `column` reads: the table, its partition and time columns, and the rows it keeps to; null when no rule may trim it. */
function trimTarget(table: string, column: string) {
  const trimmable = Object.hasOwn(TRIMMABLE, table)
    ? TRIMMABLE[table]
    : undefined;
  if (trimmable === undefined || !Object.hasOwn(trimmable.columns, column))
    return null;
  const { only } = trimmable;
  return {
    ...trimmable,
    time: trimmable.columns[column] as SQLiteColumn,
    only:
      only !== undefined && Object.hasOwn(only, column)
        ? only[column]
        : undefined,
  };
}

const trimExpiredImpl = implement(
  trimExpired,
  (db, partition, { table, column, before, limit }) => {
    if (!isTime(before) || !Number.isSafeInteger(limit) || limit <= 0)
      return refuse(
        trimExpired.name,
        "before must be whole milliseconds and limit a whole number above 0",
      );
    if (table === "hub_reports" && column === "reported_at")
      return trimReportBodies(db, partition, before, limit);
    if (table === "hub_reports" && column === "retired_at")
      return trimRetiredReports(db, partition, before, limit);
    if (table === "hub_reports" && column === "staged_reported_at")
      return deleteOldest(
        db,
        hubReports,
        expiredStagedParts(db, partition, before, limit),
      );
    if (table === "world_targets" && column === "closed_at")
      return trimClosedWork(db, partition, before, limit);
    if (table === "change_log" && column === "at")
      return trimChangeLog(db, partition, before, limit);
    const target = trimTarget(table, column);
    if (target === null)
      return refuse(
        trimExpired.name,
        `no retention rule trims ${table}.${column}`,
      );
    // The oldest expired rows of the partition, through its (partition,
    // time) index; the delete looks each up by its row id, so the subquery
    // holds the partition's filter for both.
    const { time, only } = target;
    const oldest = db
      .select({ id: sql<number>`rowid` })
      .from(target.table)
      .where(and(eq(target.partition, partition), lt(time, before), only))
      .orderBy(time)
      .limit(limit);
    return deleteOldest(db, target.table, oldest);
  },
);

/** Every operation's implementation, by its name. */
export const IMPLEMENTATIONS: ReadonlyMap<
  string,
  Implementation<unknown, unknown>
> = new Map(
  (
    [
      takeInFlightReadImpl,
      releaseInFlightReadImpl,
      readInFlightReadImpl,
      takeJobLeaseImpl,
      saveJobProgressImpl,
      finishJobImpl,
      readJobImpl,
      saveJobScheduleImpl,
      readJobSchedulesImpl,
      removeJobScheduleImpl,
      trimExpiredImpl,
      ...enrollmentOperations(),
      ...reportOperations(),
      ...feedOperations(),
      ...WEBHOOK_IMPLEMENTATIONS,
      ...WORLD_IMPLEMENTATIONS,
      ...CHANGE_IMPLEMENTATIONS,
      ...CLAIM_IMPLEMENTATIONS,
      ...OWNER_IMPLEMENTATIONS,
      ...OWNER_UNDO_IMPLEMENTATIONS,
    ] as unknown as Implementation<unknown, unknown>[]
  ).map((implementation) => [implementation.op.name, implementation]),
);
