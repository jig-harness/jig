/**
 * The one implementation of each world-view operation the core names
 * (`plugin/hub/core/world-operations.ts`), written as the rest of the
 * storage operations are (`operations.ts`): every statement prepared
 * before the first is sent, each filtering on or writing the partition it
 * was prepared for, and run in one synchronous transaction, so what a
 * statement read is still true when the next one writes. The write path is
 * `world-write.ts`.
 */
import { ok } from "../../shared/outcome.ts";
import {
  and,
  eq,
  inArray,
  isNotNull,
  gt,
  gte,
  isNull,
  lt,
  or,
  sql,
} from "../../shared/vendor/drizzle.mjs";
import {
  type HeldTarget,
  listTargets,
  markByHead,
  noteDriveReports,
  readDriveReports,
  readUnapplied,
  readWorldTargets,
  removeUnswept,
  takeDueRead,
  takeWorldRate,
  type TargetKind,
} from "../core/world-operations.ts";
import {
  type HubDatabase,
  implement,
  type Implementation,
} from "./prepared.ts";
import {
  hubReports,
  webhookBodies,
  webhookDeliveries,
  worldFacts,
  worldRates,
  worldTargets,
} from "./schema.ts";
import {
  dueOnMark,
  isTime,
  minuteOf,
  MOST,
  READS_A_MINUTE,
  refuse,
  writeWorldImpl,
} from "./world-write.ts";

const readUnappliedImpl = implement(
  readUnapplied,
  (db, partition, { limit }) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOST)
      return refuse(readUnapplied.name, `limit must be 1 to ${MOST}`);
    const read = db
      .select({
        source: webhookBodies.source,
        deliveryId: webhookBodies.deliveryId,
        event: webhookDeliveries.event,
        receivedAt: webhookBodies.receivedAt,
        body: webhookBodies.body,
        reread: webhookBodies.reread,
        departure: webhookDeliveries.departure,
        issue: webhookBodies.issue,
      })
      .from(webhookBodies)
      .innerJoin(
        webhookDeliveries,
        and(
          eq(webhookDeliveries.partition, webhookBodies.partition),
          eq(webhookDeliveries.source, webhookBodies.source),
          eq(webhookDeliveries.deliveryId, webhookBodies.deliveryId),
        ),
      )
      .where(
        and(
          eq(webhookBodies.partition, partition),
          isNull(webhookBodies.appliedAt),
        ),
      )
      .orderBy(webhookBodies.receivedAt, webhookBodies.deliveryId)
      .limit(limit)
      .prepare();
    return ok({
      statements: [read],
      run: () =>
        read.all().map((row) => ({
          ...row,
          reread: row.reread === 1,
          departure: row.departure === 1,
        })),
    });
  },
);

const markByHeadImpl = implement(markByHead, (db, partition, { head, now }) => {
  if (!isTime(now)) return refuse(markByHead.name, "now is no time");
  const mark = db
    .update(worldTargets)
    .set({
      readDueAt: dueOnMark(now),
      markedAt: sql`coalesce(${worldTargets.markedAt}, ${now})`,
    })
    .where(
      and(
        eq(worldTargets.partition, partition),
        eq(worldTargets.open, 1),
        sql`${worldTargets.target} in (select ${worldFacts.target} from ${worldFacts} where ${worldFacts.partition} = ${partition} and ${worldFacts.fact} = 'head' and ${worldFacts.value} = ${JSON.stringify(head)})`,
      ),
    )
    .returning({ target: worldTargets.target })
    .prepare();
  return ok({
    statements: [mark],
    run: () => ({ marked: mark.all().map((row) => row.target) }),
  });
});

const takeDueReadImpl = implement(takeDueRead, (db, partition, { now }) => {
  if (!isTime(now)) return refuse(takeDueRead.name, "now is no time");
  const minute = minuteOf(now);
  // A target whose minute is spent is not a candidate, so it never hides one
  // that is.
  const take = db
    .update(worldTargets)
    .set({
      readDueAt: null,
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
});

const listTargetsImpl = implement(
  listTargets,
  (db, partition, { kind, after, limit, openOnly, activeSince }) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOST)
      return refuse(listTargets.name, `limit must be 1 to ${MOST}`);
    const active = sql<number>`(${worldTargets.open} = 1 and (${worldTargets.driveLabel} = 1 or coalesce(${worldTargets.reportedAt}, 0) >= ${activeSince}))`;
    const read = db
      .select({
        target: worldTargets.target,
        kind: worldTargets.kind,
        open: worldTargets.open,
        active,
      })
      .from(worldTargets)
      .where(
        and(
          eq(worldTargets.partition, partition),
          eq(worldTargets.kind, kind),
          sql`${worldTargets.target} > ${after}`,
          ...(openOnly ? [eq(worldTargets.open, 1)] : []),
        ),
      )
      .orderBy(worldTargets.target)
      .limit(limit)
      .prepare();
    return ok({
      statements: [read],
      run: () =>
        read.all().map((row) => ({
          target: row.target,
          kind: row.kind as TargetKind,
          open: row.open === 1,
          active: Number(row.active) === 1,
        })),
    });
  },
);

const noteDriveReportsImpl = implement(
  noteDriveReports,
  (db, partition, { targets, at }) => {
    if (!isTime(at) || targets.length > MOST)
      return refuse(
        noteDriveReports.name,
        `at most ${MOST} targets, at a time`,
      );
    const notes = targets.map((target) =>
      db
        .insert(worldTargets)
        .values({
          partition,
          target,
          kind: "pull",
          open: 1,
          openVersion: 0,
          driveLabel: 0,
          driveLabelVersion: 0,
          reportedAt: at,
          departed: 0,
          placementVersion: 0,
          readMinuteAt: 0,
          readsInMinute: 0,
          copiedAt: at,
        })
        .onConflictDoUpdate({
          target: [worldTargets.partition, worldTargets.target],
          set: {
            reportedAt: sql`max(coalesce(${worldTargets.reportedAt}, 0), ${at})`,
          },
        })
        .prepare(),
    );
    return ok({
      statements: notes,
      run: () => {
        for (const note of notes) note.run();
        return { noted: notes.length };
      },
    });
  },
);

const readDriveReportsImpl = implement(
  readDriveReports,
  (db, partition, { since, after, limit }) => {
    if (!isTime(since))
      return refuse(readDriveReports.name, "since is no time");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOST)
      return refuse(readDriveReports.name, `limit must be 1 to ${MOST}`);
    const row = sql<number>`rowid`;
    const read = db
      .select({
        repository: hubReports.repository,
        key: hubReports.key,
        at: hubReports.reportedAt,
        row,
      })
      .from(hubReports)
      .where(
        and(
          eq(hubReports.partition, partition),
          eq(hubReports.kind, "drive-ledger"),
          isNotNull(hubReports.body),
          gte(hubReports.reportedAt, Math.max(since, after?.at ?? since)),
          after === null
            ? undefined
            : or(gt(hubReports.reportedAt, after.at), gt(row, after.row)),
        ),
      )
      .orderBy(hubReports.reportedAt, row)
      .limit(limit)
      .prepare();
    return ok({
      statements: [read],
      run: () => {
        const rows = read.all();
        const last = rows.length < limit ? undefined : rows.at(-1);
        return {
          drives: rows
            .map(({ repository, key }) => ({ repository, pull: Number(key) }))
            .filter(({ pull }) => Number.isSafeInteger(pull) && pull > 0),
          next: last === undefined ? null : { at: last.at, row: last.row },
        };
      },
    });
  },
);

const removeUnsweptImpl = implement(
  removeUnswept,
  (db, partition, { scope, before }) => {
    if (!isTime(before)) return refuse(removeUnswept.name, "before is no time");
    const unswept = and(
      eq(worldTargets.partition, partition),
      eq(worldTargets.kind, "linear"),
      eq(worldTargets.scope, scope),
      or(isNull(worldTargets.sweptAt), lt(worldTargets.sweptAt, before)),
      // One written or placed since the inventory began may be newer than it,
      // and one marked still owes its read.
      lt(worldTargets.copiedAt, before),
      isNull(worldTargets.readDueAt),
    );
    const facts = db
      .delete(worldFacts)
      .where(
        and(
          eq(worldFacts.partition, partition),
          sql`${worldFacts.target} in (select ${worldTargets.target} from ${worldTargets} where ${unswept})`,
        ),
      )
      .prepare();
    const targets = db
      .delete(worldTargets)
      .where(unswept)
      .returning({ target: worldTargets.target })
      .prepare();
    return ok({
      statements: [facts, targets],
      run: () => {
        facts.run();
        return { removed: targets.all().map((row) => row.target) };
      },
    });
  },
);

const readWorldTargetsImpl = implement(
  readWorldTargets,
  (db, partition, { targets }) => {
    if (targets.length > MOST)
      return refuse(readWorldTargets.name, `at most ${MOST} targets a read`);
    const names = ["", ...targets];
    const rows = db
      .select()
      .from(worldTargets)
      .where(
        and(
          eq(worldTargets.partition, partition),
          inArray(worldTargets.target, names),
        ),
      )
      .prepare();
    const facts = db
      .select()
      .from(worldFacts)
      .where(
        and(
          eq(worldFacts.partition, partition),
          inArray(worldFacts.target, names),
        ),
      )
      .prepare();
    return ok({
      statements: [rows, facts],
      run: () => {
        const held = new Map<string, HeldTarget>();
        for (const row of rows.all())
          held.set(row.target, {
            target: row.target,
            kind: row.kind as TargetKind,
            open: row.open === 1,
            departed: row.departed === 1,
            copiedAt: row.copiedAt,
            confirmedAt: row.confirmedAt,
            facts: {},
          });
        for (const fact of facts.all()) {
          const target = held.get(fact.target);
          if (target === undefined || fact.droppedAt !== null) continue;
          (target.facts as Record<string, unknown>)[fact.fact] = {
            value: fact.value === null ? null : JSON.parse(fact.value),
            version: fact.version,
            copiedAt: fact.copiedAt,
            confirmedAt: fact.confirmedAt,
          };
        }
        return targets.flatMap((target) => {
          const found = held.get(target);
          return found === undefined ? [] : [found];
        });
      },
    });
  },
);

const takeWorldRateImpl = implement(
  takeWorldRate,
  (db, partition, { key, windowAt, cap }) => {
    if (!isTime(windowAt) || !Number.isSafeInteger(cap) || cap < 1)
      return refuse(
        takeWorldRate.name,
        "windowAt must be a time and cap above 0",
      );
    const take = db
      .insert(worldRates)
      .values({ partition, key, windowAt, count: 1 })
      .onConflictDoUpdate({
        target: [worldRates.partition, worldRates.key, worldRates.windowAt],
        set: { count: sql`${worldRates.count} + 1` },
        setWhere: lt(worldRates.count, cap),
      })
      .returning({ count: worldRates.count })
      .prepare();
    return ok({
      statements: [take],
      run: () => ({ taken: take.all().length > 0 }),
    });
  },
);

/**
 * Deletes at most `limit` targets whose work closed before `before`, oldest
 * first, with their facts: `trimExpired` of `world_targets.closed_at`.
 */
export function trimClosedWork(
  db: HubDatabase,
  partition: string,
  before: number,
  limit: number,
) {
  const expired = db
    .select({ target: worldTargets.target })
    .from(worldTargets)
    .where(
      and(
        eq(worldTargets.partition, partition),
        lt(worldTargets.closedAt, before),
      ),
    )
    .orderBy(worldTargets.closedAt, worldTargets.target)
    .limit(limit);
  const facts = db
    .delete(worldFacts)
    .where(
      and(
        eq(worldFacts.partition, partition),
        inArray(worldFacts.target, expired),
      ),
    )
    .prepare();
  const targets = db
    .delete(worldTargets)
    .where(
      and(
        eq(worldTargets.partition, partition),
        inArray(worldTargets.target, expired),
      ),
    )
    .returning({ target: worldTargets.target })
    .prepare();
  return ok({
    statements: [facts, targets],
    run: () => {
      facts.run();
      return { deleted: targets.all().length };
    },
  });
}

/** The world view's implementations. */
export const WORLD_IMPLEMENTATIONS = [
  writeWorldImpl,
  readUnappliedImpl,
  markByHeadImpl,
  takeDueReadImpl,
  listTargetsImpl,
  noteDriveReportsImpl,
  readDriveReportsImpl,
  removeUnsweptImpl,
  readWorldTargetsImpl,
  takeWorldRateImpl,
] as unknown as Implementation<unknown, unknown>[];

/** The world tables a retention rule may trim, and the time column of each. */
export const WORLD_TRIMMABLE = {
  world_rates: {
    table: worldRates,
    partition: worldRates.partition,
    columns: { window_at: worldRates.windowAt },
  },
} as const;
