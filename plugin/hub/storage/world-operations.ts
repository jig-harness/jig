/**
 * The one implementation of each world-view operation the core names
 * (`plugin/hub/core/world-operations.ts`), written as the rest of the
 * storage operations are (`operations.ts`): every statement prepared
 * before the first is sent, each filtering on or writing the partition it
 * was prepared for, and run in one synchronous transaction, so what a
 * statement read is still true when the next one writes.
 */
import { failed, ok } from "../../shared/outcome.ts";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "../../shared/vendor/drizzle.mjs";
import type { JsonValue } from "../core/operations.ts";
import {
  type FactWrite,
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
  type TargetWrite,
  writeWorld,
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

/** A marked target is read this long after its first mark. */
const READ_DELAY_MS = 10_000;
/** The most reads of one target in one minute. */
const READS_A_MINUTE = 3;
const MINUTE_MS = 60_000;
/** The most targets, or facts of one target, one operation takes. */
const MOST = 500;

const isTime = (value: unknown): value is number => Number.isSafeInteger(value);
const refuse = (op: string, reason: string) =>
  failed("refused", `${op}: ${reason}`);
const minuteOf = (now: number) => Math.floor(now / MINUTE_MS) * MINUTE_MS;

/** A fact's value as the table keeps it. */
const stored = (value: JsonValue | null) =>
  value === null ? null : JSON.stringify(value);

/** The due time a mark at `now` sets on a target with no read due yet. */
function dueOnMark(now: number): SQL {
  const minute = minuteOf(now);
  return sql`coalesce(${worldTargets.readDueAt}, max(${now + READ_DELAY_MS}, case when ${worldTargets.readMinuteAt} = ${minute} and ${worldTargets.readsInMinute} >= ${READS_A_MINUTE} then ${minute + MINUTE_MS} else 0 end))`;
}

const ofTarget = (partition: string, target: string) =>
  and(eq(worldTargets.partition, partition), eq(worldTargets.target, target));

/** The statements of one target's write. */
function targetStatements(
  db: HubDatabase,
  partition: string,
  write: TargetWrite,
  now: number,
  read: { at: number; swept: boolean } | null,
) {
  const { target } = write;
  const facts = and(
    eq(worldFacts.partition, partition),
    eq(worldFacts.target, target),
  );
  const put = (fact: FactWrite) =>
    db
      .insert(worldFacts)
      .values({
        partition,
        target,
        fact: fact.fact,
        value: stored(fact.value),
        version: fact.version,
        copiedAt: now,
        confirmedAt: read?.at ?? null,
      })
      .onConflictDoUpdate({
        target: [worldFacts.partition, worldFacts.target, worldFacts.fact],
        set: {
          value: stored(fact.value),
          version: fact.version,
          copiedAt: now,
          ...(read === null ? {} : { confirmedAt: read.at }),
        },
      })
      .prepare();
  const kept = write.facts.map((fact) => fact.fact);
  const replaced = (write.replaces ?? []).map(
    (prefix) =>
      sql`(substr(${worldFacts.fact}, 1, ${prefix.length}) = ${prefix}${
        kept.length === 0
          ? sql``
          : sql` and ${worldFacts.fact} not in (${sql.join(
              kept.map((name) => sql`${name}`),
              sql`, `,
            )})`
      })`,
  );
  const settled = {
    ...(write.open === undefined ? {} : { open: write.open ? 1 : 0 }),
    ...(write.driveLabel === undefined
      ? {}
      : { driveLabel: write.driveLabel ? 1 : 0 }),
    ...(write.departed === undefined
      ? {}
      : { departed: write.departed ? 1 : 0 }),
  };
  return {
    held: db
      .select({
        fact: worldFacts.fact,
        value: worldFacts.value,
        version: worldFacts.version,
      })
      .from(worldFacts)
      .where(facts)
      .prepare(),
    ensure: db
      .insert(worldTargets)
      .values({
        partition,
        target,
        kind: write.kind,
        scope: write.scope ?? null,
        open: write.open === false ? 0 : 1,
        driveLabel: write.driveLabel === true ? 1 : 0,
        departed: write.departed === true ? 1 : 0,
        readMinuteAt: 0,
        readsInMinute: 0,
        copiedAt: now,
      })
      .onConflictDoNothing()
      .prepare(),
    puts: write.facts.map(put),
    confirm:
      read === null
        ? null
        : db
            .update(worldFacts)
            .set({ confirmedAt: read.at })
            .where(and(facts, inArray(worldFacts.fact, ["", ...kept])))
            .prepare(),
    drop:
      replaced.length === 0
        ? null
        : db
            .delete(worldFacts)
            .where(and(facts, or(...replaced)))
            .returning({ fact: worldFacts.fact })
            .prepare(),
    settle: db
      .update(worldTargets)
      .set({
        ...settled,
        ...(write.scope == null ? {} : { scope: write.scope }),
        ...(read === null
          ? {}
          : {
              confirmedAt: read.at,
              ...(read.swept ? { sweptAt: read.at } : {}),
            }),
      })
      .where(ofTarget(partition, target))
      .prepare(),
    copied: db
      .update(worldTargets)
      .set({ copiedAt: now })
      .where(ofTarget(partition, target))
      .prepare(),
    mark: db
      .update(worldTargets)
      .set({
        readDueAt: dueOnMark(now),
        markedAt: sql`coalesce(${worldTargets.markedAt}, ${now})`,
      })
      .where(ofTarget(partition, target))
      .prepare(),
    hasSettled: Object.keys(settled).length > 0 || write.scope != null,
  };
}

type TargetStatements = ReturnType<typeof targetStatements>;

/** Runs one target's write: which facts moved, and whether it met a conflict. */
function runTarget(
  statements: TargetStatements,
  write: TargetWrite,
  read: { at: number } | null,
): { changed: string[]; conflict: boolean } {
  statements.ensure.run();
  const held = new Map(
    statements.held.all().map((row) => [row.fact, row] as const),
  );
  const changed: string[] = [];
  let conflict = false;
  write.facts.forEach((fact, at) => {
    const was = held.get(fact.fact);
    const value = stored(fact.value);
    const moves = was === undefined || was.value !== value;
    // A delivery applies only what is newer than the fact held; a read
    // applies all but what is newer than itself.
    const newer =
      was === undefined ||
      (read === null
        ? fact.version > was.version
        : fact.version >= was.version);
    if (read === null && was !== undefined && fact.version === was.version)
      conflict ||= moves;
    if (!newer || (!moves && read === null)) return;
    if (moves) changed.push(fact.fact);
    statements.puts[at]?.run();
  });
  statements.confirm?.run();
  for (const row of statements.drop?.all() ?? []) changed.push(row.fact);
  if (read !== null || changed.length > 0) {
    if (statements.hasSettled || read !== null) statements.settle.run();
    if (changed.length > 0) statements.copied.run();
  }
  if (write.mark === true || conflict) statements.mark.run();
  return { changed, conflict };
}

const writeWorldImpl = implement(
  writeWorld,
  (db, partition, { writes, now, read, applied }) => {
    if (!isTime(now) || (read !== null && !isTime(read.at)))
      return refuse(
        writeWorld.name,
        "now and read.at must be whole milliseconds",
      );
    if (writes.length > MOST || applied.length > MOST)
      return refuse(
        writeWorld.name,
        `at most ${MOST} writes and ${MOST} deliveries`,
      );
    const prepared = writes.map((write) =>
      targetStatements(db, partition, write, now, read),
    );
    const applies = applied.map(({ source, deliveryId }) =>
      db
        .update(webhookBodies)
        .set({ appliedAt: now })
        .where(
          and(
            eq(webhookBodies.partition, partition),
            eq(webhookBodies.source, source),
            eq(webhookBodies.deliveryId, deliveryId),
            isNull(webhookBodies.appliedAt),
          ),
        )
        .prepare(),
    );
    return ok({
      statements: [
        ...prepared.flatMap((s) => [
          s.held,
          s.ensure,
          ...s.puts,
          ...(s.confirm === null ? [] : [s.confirm]),
          ...(s.drop === null ? [] : [s.drop]),
          s.settle,
          s.copied,
          s.mark,
        ]),
        ...applies,
      ],
      run: () => {
        const changed: { target: string; facts: string[] }[] = [];
        const conflicts: string[] = [];
        prepared.forEach((statements, at) => {
          const write = writes[at] as TargetWrite;
          const result = runTarget(statements, write, read);
          if (result.changed.length > 0)
            changed.push({ target: write.target, facts: result.changed });
          if (result.conflict) conflicts.push(write.target);
        });
        for (const apply of applies) apply.run();
        return { changed, conflicts };
      },
    });
  },
);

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

/** The most due targets one take passes over to the next minute before it gives up. */
const MOST_DEFERRED = 50;

const takeDueReadImpl = implement(takeDueRead, (db, partition, { now }) => {
  if (!isTime(now)) return refuse(takeDueRead.name, "now is no time");
  const minute = minuteOf(now);
  const spent = sql`${worldTargets.readMinuteAt} = ${minute} and ${worldTargets.readsInMinute} >= ${READS_A_MINUTE}`;
  const take = db
    .update(worldTargets)
    .set({
      readDueAt: sql`case when ${spent} then ${minute + MINUTE_MS} else null end`,
      markedAt: sql`case when ${spent} then ${worldTargets.markedAt} else null end`,
      readsInMinute: sql`case when ${worldTargets.readMinuteAt} = ${minute} then min(${worldTargets.readsInMinute} + 1, ${READS_A_MINUTE}) else 1 end`,
      readMinuteAt: minute,
    })
    .where(
      and(
        eq(worldTargets.partition, partition),
        sql`${worldTargets.target} = (select ${worldTargets.target} from ${worldTargets} where ${worldTargets.partition} = ${partition} and ${worldTargets.readDueAt} <= ${now} order by ${worldTargets.readDueAt}, ${worldTargets.target} limit 1)`,
      ),
    )
    .returning({
      target: worldTargets.target,
      kind: worldTargets.kind,
      due: worldTargets.readDueAt,
    })
    .prepare();
  return ok({
    statements: [take],
    run: () => {
      for (let pass = 0; pass < MOST_DEFERRED; pass++) {
        const row = take.all()[0];
        if (row === undefined) return null;
        if (row.due === null)
          return { target: row.target, kind: row.kind as TargetKind };
      }
      return null;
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
          driveLabel: 0,
          reportedAt: at,
          departed: 0,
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
  (db, partition, { since }) => {
    if (!isTime(since))
      return refuse(readDriveReports.name, "since is no time");
    const read = db
      .select({ repository: hubReports.repository, key: hubReports.key })
      .from(hubReports)
      .where(
        and(
          eq(hubReports.partition, partition),
          eq(hubReports.kind, "drive-ledger"),
          isNotNull(hubReports.body),
          sql`${hubReports.reportedAt} >= ${since}`,
        ),
      )
      .prepare();
    return ok({
      statements: [read],
      run: () =>
        read
          .all()
          .map((row) => ({ repository: row.repository, pull: Number(row.key) }))
          .filter((row) => Number.isSafeInteger(row.pull) && row.pull > 0),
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
          if (target === undefined) continue;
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

export { lte };
