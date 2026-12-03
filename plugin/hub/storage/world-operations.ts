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
  gt,
  gte,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  type SQLiteColumn,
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
/** The most prefixes one target's read lists in full. */
const MOST_PREFIXES = 20;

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

/** The updates of a write's flags and placement, each gated by its own version. */
function flagStatements(
  db: HubDatabase,
  partition: string,
  write: TargetWrite,
  read: boolean,
) {
  const { open, driveLabel, placement } = write;
  // A delivery moves only what is older than it; a read also what is level.
  const notNewer = read ? lte : lt;
  const where = (column: SQLiteColumn, version: number) =>
    and(ofTarget(partition, write.target), notNewer(column, version));
  const updates = [];
  if (open !== undefined)
    updates.push(
      db
        .update(worldTargets)
        .set({
          open: open.value ? 1 : 0,
          openVersion: open.version,
          closedAt: open.value
            ? null
            : sql`coalesce(${worldTargets.closedAt}, ${open.version})`,
        })
        .where(where(worldTargets.openVersion, open.version))
        .prepare(),
    );
  if (driveLabel !== undefined)
    updates.push(
      db
        .update(worldTargets)
        .set({
          driveLabel: driveLabel.value ? 1 : 0,
          driveLabelVersion: driveLabel.version,
        })
        .where(where(worldTargets.driveLabelVersion, driveLabel.version))
        .prepare(),
    );
  if (placement !== undefined)
    updates.push(
      db
        .update(worldTargets)
        .set({
          departed: placement.departed ? 1 : 0,
          placementVersion: placement.version,
          ...(placement.scope === null ? {} : { scope: placement.scope }),
        })
        .where(where(worldTargets.placementVersion, placement.version))
        .prepare(),
    );
  return updates;
}

/**
 * Clears the facts a read no longer lists under the prefixes it lists in
 * full, keeping each one's row and version as what a delayed delivery is
 * compared with.
 */
function dropStatement(
  db: HubDatabase,
  partition: string,
  write: TargetWrite,
  now: number,
  readAt: number,
) {
  const prefixes = (write.replaces ?? []).map(
    (prefix) =>
      sql`substr(${worldFacts.fact}, 1, ${prefix.length}) = ${prefix}`,
  );
  if (prefixes.length === 0) return null;
  const kept = write.facts.map((fact) => fact.fact);
  return db
    .update(worldFacts)
    .set({
      value: null,
      droppedAt: readAt,
      copiedAt: now,
      confirmedAt: readAt,
    })
    .where(
      and(
        eq(worldFacts.partition, partition),
        eq(worldFacts.target, write.target),
        isNull(worldFacts.droppedAt),
        // What the copy wrote since the read began, the read cannot unlist.
        lt(worldFacts.copiedAt, readAt),
        or(...prefixes),
        kept.length === 0
          ? undefined
          : sql`${worldFacts.fact} not in (${sql.join(
              kept.map((name) => sql`${name}`),
              sql`, `,
            )})`,
      ),
    )
    .prepare();
}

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
  const put = (fact: FactWrite) => {
    const values = {
      value: stored(fact.value),
      version: fact.version,
      copiedAt: now,
      droppedAt: null,
    };
    const confirmed = read === null ? {} : { confirmedAt: read.at };
    return db
      .insert(worldFacts)
      .values({
        partition,
        target,
        fact: fact.fact,
        ...values,
        ...confirmed,
      })
      .onConflictDoUpdate({
        target: [worldFacts.partition, worldFacts.target, worldFacts.fact],
        set: { ...values, ...confirmed },
      })
      .prepare();
  };
  const stamp = (set: Partial<typeof worldTargets.$inferInsert>) =>
    db
      .update(worldTargets)
      .set(set)
      .where(ofTarget(partition, target))
      .prepare();
  return {
    ensure: db
      .insert(worldTargets)
      .values({
        partition,
        target,
        kind: write.kind,
        open: 1,
        openVersion: 0,
        driveLabel: 0,
        driveLabelVersion: 0,
        departed: 0,
        placementVersion: 0,
        readMinuteAt: 0,
        readsInMinute: 0,
        copiedAt: now,
      })
      .onConflictDoNothing()
      .prepare(),
    flags: flagStatements(db, partition, write, read !== null),
    placed: db
      .select({
        departed: worldTargets.departed,
        scope: worldTargets.scope,
        version: worldTargets.placementVersion,
      })
      .from(worldTargets)
      .where(ofTarget(partition, target))
      .prepare(),
    purge: db
      .delete(worldFacts)
      .where(facts)
      .returning({ fact: worldFacts.fact, droppedAt: worldFacts.droppedAt })
      .prepare(),
    held: db
      .select({
        fact: worldFacts.fact,
        value: worldFacts.value,
        version: worldFacts.version,
        copiedAt: worldFacts.copiedAt,
        droppedAt: worldFacts.droppedAt,
      })
      .from(worldFacts)
      .where(facts)
      .prepare(),
    puts: write.facts.map(put),
    drop:
      read === null ? null : dropStatement(db, partition, write, now, read.at),
    confirmed: read === null ? null : stamp({ confirmedAt: read.at }),
    swept: read?.swept ? stamp({ sweptAt: read.at }) : null,
    copied: stamp({ copiedAt: now }),
    mark: db
      .update(worldTargets)
      .set({
        readDueAt: dueOnMark(now),
        markedAt: sql`coalesce(${worldTargets.markedAt}, ${now})`,
      })
      .where(ofTarget(partition, target))
      .prepare(),
  };
}

type TargetStatements = ReturnType<typeof targetStatements>;

type HeldRow = ReturnType<TargetStatements["held"]["all"]>[number];

/**
 * Why a write's fact may not go over the held one: the held one is newer
 * (`stale`), or the two cannot be ordered and only a read can say
 * (`unplaced`); `old` is a delivery there is nothing to learn from, and null
 * lets the fact in. A dropped fact is held as of the read that dropped it: a
 * later read brings it back, and a delivery only with a version after it.
 */
function refusal(
  was: HeldRow,
  fact: FactWrite,
  readAt: number | null,
): "stale" | "unplaced" | "old" | null {
  if (was.droppedAt !== null) {
    if (readAt !== null) return readAt < was.droppedAt ? "stale" : null;
    if (fact.version > was.droppedAt) return null;
    return fact.version > was.version ? "unplaced" : "old";
  }
  if (fact.version < was.version) return "stale";
  if (readAt !== null || fact.version > was.version) return null;
  return was.value === stored(fact.value) ? "old" : "unplaced";
}

/**
 * Puts each fact the write may place over the held one: which values moved,
 * whether a delivery met what it cannot be ordered against, and whether the
 * copy holds a fact newer than the write's.
 */
function putFacts(
  statements: TargetStatements,
  held: ReadonlyMap<string, HeldRow>,
  write: TargetWrite,
  readAt: number | null,
) {
  const changed: string[] = [];
  let conflict = false;
  let stale = false;
  write.facts.forEach((fact, at) => {
    const was = held.get(fact.fact);
    const refused = was === undefined ? null : refusal(was, fact, readAt);
    if (refused !== null) {
      stale ||= refused === "stale";
      conflict ||= refused === "unplaced";
      return;
    }
    if (was === undefined || was.value !== stored(fact.value))
      changed.push(fact.fact);
    statements.puts[at]?.run();
  });
  return { changed, conflict, stale };
}

/**
 * Drops what a read no longer lists under the prefixes it lists in full:
 * which values that cleared, and whether the copy holds a fact there,
 * written since the read began, that the read never saw.
 */
function dropUnlisted(
  statements: TargetStatements,
  held: ReadonlyMap<string, HeldRow>,
  write: TargetWrite,
  readAt: number,
) {
  const named = new Set(write.facts.map((fact) => fact.fact));
  const unlisted = [...held.values()].filter(
    (row) =>
      row.droppedAt === null &&
      !named.has(row.fact) &&
      (write.replaces ?? []).some((prefix) => row.fact.startsWith(prefix)),
  );
  statements.drop?.run();
  return {
    changed: unlisted
      .filter((row) => row.copiedAt < readAt && row.value !== null)
      .map((row) => row.fact),
    stale: unlisted.some((row) => row.copiedAt >= readAt),
  };
}

/** The facts of a target that did not depart: the puts, then a read's drops. */
function placeFacts(
  statements: TargetStatements,
  write: TargetWrite,
  readAt: number | null,
) {
  const held = new Map(
    statements.held.all().map((row) => [row.fact, row] as const),
  );
  const put = putFacts(statements, held, write, readAt);
  if (readAt === null) return put;
  const dropped = dropUnlisted(statements, held, write, readAt);
  return {
    changed: [...put.changed, ...dropped.changed],
    conflict: put.conflict,
    stale: put.stale || dropped.stale,
  };
}

/** Runs one target's write: which facts moved, and whether it met a conflict. */
function runTarget(
  statements: TargetStatements,
  write: TargetWrite,
  readAt: number | null,
): { changed: string[]; conflict: boolean } {
  statements.ensure.run();
  const was = statements.placed.all()[0];
  for (const flag of statements.flags) flag.run();
  const now = statements.placed.all()[0];
  const moved = was?.version !== now?.version || was?.scope !== now?.scope;
  const { changed, conflict, stale } =
    now?.departed === 1
      ? {
          changed: statements.purge
            .all()
            .filter((row) => row.droppedAt === null)
            .map((row) => row.fact),
          conflict: false,
          stale: false,
        }
      : placeFacts(statements, write, readAt);
  if (!stale) statements.confirmed?.run();
  statements.swept?.run();
  if (changed.length > 0 || moved) statements.copied.run();
  if (write.mark === true || conflict || (readAt !== null && stale))
    statements.mark.run();
  return { changed, conflict };
}

/** Why a target's write is refused, or null when it is within bounds. */
function unbounded(write: TargetWrite): string | null {
  if (write.facts.length > MOST) return `at most ${MOST} facts of one target`;
  if ((write.replaces?.length ?? 0) > MOST_PREFIXES)
    return `at most ${MOST_PREFIXES} replaced prefixes of one target`;
  if (new Set(write.facts.map((fact) => fact.fact)).size < write.facts.length)
    return "a target's write names each fact once";
  return null;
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
    for (const write of writes) {
      const reason = unbounded(write);
      if (reason !== null) return refuse(writeWorld.name, reason);
    }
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
        ...prepared.flatMap((s) =>
          [
            s.ensure,
            ...s.flags,
            s.placed,
            s.purge,
            s.held,
            ...s.puts,
            s.drop,
            s.confirmed,
            s.swept,
            s.copied,
            s.mark,
          ].filter((statement) => statement !== null),
        ),
        ...applies,
      ],
      run: () => {
        const changed: { target: string; facts: string[] }[] = [];
        const conflicts: string[] = [];
        prepared.forEach((statements, at) => {
          const write = writes[at] as TargetWrite;
          const result = runTarget(statements, write, read?.at ?? null);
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
      // One written or placed since the inventory began may be newer than it.
      lt(worldTargets.copiedAt, before),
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
