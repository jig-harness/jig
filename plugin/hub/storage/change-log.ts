/**
 * The change feed's storage: a partition's change log, its head, and a
 * host's held calls
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)).
 *
 * A bump is written by the change that moved the target's facts, in its
 * transaction: the head's sequence number goes up by one and the log takes
 * a row under it, so the log's numbers run with no gap and a committed head
 * means every row up to it is committed too. `bumpStatements` prepares the
 * two statements once per operation, the target and its kinds bound when a
 * bump is sent.
 */
import { failed, ok } from "../../shared/outcome.ts";
import { and, eq, gt, inArray, sql } from "../../shared/vendor/drizzle.mjs";
import {
  type ChangeKind,
  decodeKinds,
  encodeKinds,
  versioned,
} from "../core/change-kinds.ts";
import {
  readChanges,
  releaseChangeHold,
  takeChangeHold,
} from "../core/change-operations.ts";
import {
  type HubDatabase,
  implement,
  type Implementation,
} from "./prepared.ts";
import { changeHeads, changeHolds, changeLog, worldTargets } from "./schema.ts";

/** The most bumps one read returns, and the most held calls one cap allows. */
const MOST = 2000;

const isTime = (value: unknown): value is number => Number.isSafeInteger(value);
const refuse = (op: string, reason: string) =>
  failed("refused", `${op}: ${reason}`);

/**
 * The statements that bump a target's version in `partition` at `now` (the
 * time the change commits, which the trimming job ages the row by), and
 * `bump`, which sends them for one target and the kinds that moved; a
 * target that carries no version, or no kind, is not bumped. The row takes
 * the target's team as the change left it, or `scope` when given: the team
 * a tracker issue left, so the hosts of that team see it go.
 */
export function bumpStatements(
  db: HubDatabase,
  partition: string,
  now: number,
) {
  const head = db
    .insert(changeHeads)
    .values({ partition, seq: 1, log: crypto.randomUUID(), startedAt: now })
    .onConflictDoUpdate({
      target: changeHeads.partition,
      set: { seq: sql`${changeHeads.seq} + 1` },
    })
    .prepare();
  const target = sql.placeholder("target");
  const row = {
    partition,
    seq: sql<number>`(select ${changeHeads.seq} from ${changeHeads} where ${changeHeads.partition} = ${partition})`,
    target,
    kinds: sql.placeholder("kinds"),
    at: now,
  };
  const append = db
    .insert(changeLog)
    .values({
      ...row,
      scope: sql<
        string | null
      >`(select ${worldTargets.scope} from ${worldTargets} where ${worldTargets.partition} = ${partition} and ${worldTargets.target} = ${target})`,
    })
    .prepare();
  const appendAs = db
    .insert(changeLog)
    .values({ ...row, scope: sql.placeholder("scope") })
    .prepare();
  return {
    statements: [head, append, appendAs],
    /** Bumps `name` with `kinds`, under `scope` when given; whether it did. */
    bump: (
      name: string,
      kinds: readonly ChangeKind[],
      scope?: string,
    ): boolean => {
      if (!versioned(name) || kinds.length === 0) return false;
      head.run();
      const values = { target: name, kinds: encodeKinds(kinds) };
      if (scope === undefined) append.run(values);
      else appendAs.run({ ...values, scope });
      return true;
    },
  };
}

/**
 * Trims the oldest rows of a partition's log whose time is before `before`,
 * only up to the first row that is not: a log is trimmed from its oldest
 * bump on and never leaves a hole behind a kept row, so its oldest kept
 * number is where every gap starts.
 */
export function trimChangeLog(
  db: HubDatabase,
  partition: string,
  before: number,
  limit: number,
) {
  const kept = sql`(select min(${changeLog.seq}) from ${changeLog} where ${changeLog.partition} = ${partition} and ${changeLog.at} >= ${before})`;
  const oldest = db
    .select({ seq: changeLog.seq })
    .from(changeLog)
    .where(
      and(
        eq(changeLog.partition, partition),
        sql`${changeLog.seq} < coalesce(${kept}, ${Number.MAX_SAFE_INTEGER})`,
      ),
    )
    .orderBy(changeLog.seq)
    .limit(limit);
  const trim = db
    .delete(changeLog)
    .where(
      and(eq(changeLog.partition, partition), inArray(changeLog.seq, oldest)),
    )
    .returning({ seq: changeLog.seq })
    .prepare();
  return ok({
    statements: [trim],
    run: () => ({ deleted: trim.all().length }),
  });
}

const readChangesImpl = implement(
  readChanges,
  (db, partition, { after, limit, targets, scopes }) => {
    if (!Number.isSafeInteger(after) || after < 0)
      return refuse(readChanges.name, "after must be a whole number from 0");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOST)
      return refuse(readChanges.name, `limit must be 1 to ${MOST}`);
    if ((targets?.length ?? 0) > MOST || (scopes?.length ?? 0) > MOST)
      return refuse(readChanges.name, `at most ${MOST} targets and scopes`);
    const head = db
      .select({
        seq: changeHeads.seq,
        log: changeHeads.log,
        startedAt: changeHeads.startedAt,
      })
      .from(changeHeads)
      .where(eq(changeHeads.partition, partition))
      .prepare();
    const rows = db
      .select({
        seq: changeLog.seq,
        target: changeLog.target,
        kinds: changeLog.kinds,
        scope: changeLog.scope,
        at: changeLog.at,
      })
      .from(changeLog)
      .where(
        and(
          eq(changeLog.partition, partition),
          gt(changeLog.seq, after),
          targets === undefined
            ? undefined
            : inArray(changeLog.target, [...targets]),
          scopes === undefined
            ? undefined
            : inArray(changeLog.scope, [...scopes]),
        ),
      )
      // A filtered read seeks its targets' or teams' rows and sorts those:
      // ordered by the bare column, SQLite walks every newer row instead.
      .orderBy(
        targets === undefined && scopes === undefined
          ? changeLog.seq
          : sql`+${changeLog.seq}`,
      )
      .limit(limit)
      .prepare();
    const first = db
      .select({ seq: changeLog.seq })
      .from(changeLog)
      .where(eq(changeLog.partition, partition))
      .orderBy(changeLog.seq)
      .limit(1)
      .prepare();
    return ok({
      statements: [head, rows, first],
      run: () => {
        // The head first: every bump up to it committed before the rows are read.
        const held = head.get() ?? null;
        const changes = rows.all().map((row) => ({
          ...row,
          kinds: decodeKinds(row.kinds),
        }));
        return { head: held, changes, first: first.get()?.seq ?? null };
      },
    });
  },
);

const takeChangeHoldImpl = implement(
  takeChangeHold,
  (db, partition, { holder, kind, now, until, cap, watchCap }) => {
    if (!isTime(now) || !isTime(until))
      return refuse(
        takeChangeHold.name,
        "now and until must be whole milliseconds",
      );
    const counted = (value: number) =>
      Number.isSafeInteger(value) && value >= 0 && value <= MOST;
    if (
      !counted(cap) ||
      !counted(watchCap) ||
      (kind !== "host" && kind !== "watch")
    )
      return refuse(
        takeChangeHold.name,
        `cap and watchCap must be 0 to ${MOST}, kind host or watch`,
      );
    const held = db
      .select({
        all: sql<number>`count(*)`,
        watch: sql<number>`coalesce(sum(${changeHolds.kind} = 'watch'), 0)`,
        allFree: sql<number | null>`min(${changeHolds.untilAt})`,
        watchFree: sql<
          number | null
        >`min(case when ${changeHolds.kind} = 'watch' then ${changeHolds.untilAt} end)`,
      })
      .from(changeHolds)
      .where(
        and(eq(changeHolds.partition, partition), gt(changeHolds.untilAt, now)),
      )
      .prepare();
    const take = db
      .insert(changeHolds)
      .values({ partition, holder, kind, takenAt: now, untilAt: until })
      .onConflictDoNothing()
      .returning({ holder: changeHolds.holder })
      .prepare();
    return ok({
      statements: [held, take],
      // A change runs in one immediate transaction: no other call counts between.
      run: () => {
        const live = held.get() ?? {
          all: 0,
          watch: 0,
          allFree: null,
          watchFree: null,
        };
        const room =
          live.all < cap && (kind === "host" || live.watch < watchCap);
        const taken = room && take.all().length > 0;
        if (taken) return { taken, freeAt: null };
        // The call can go out once every cap it fills has cleared: the
        // host's whole share, and for a watch call the watch credential's
        // own — the later of the earliest ends, since both must clear.
        const clears = [
          live.all >= cap ? live.allFree : null,
          kind === "watch" && live.watch >= watchCap ? live.watchFree : null,
        ].filter((at): at is number => at !== null);
        return {
          taken,
          freeAt: clears.length === 0 ? null : Math.max(...clears),
        };
      },
    });
  },
);

const releaseChangeHoldImpl = implement(
  releaseChangeHold,
  (db, partition, { holder }) => {
    const release = db
      .delete(changeHolds)
      .where(
        and(
          eq(changeHolds.partition, partition),
          eq(changeHolds.holder, holder),
        ),
      )
      .returning({ holder: changeHolds.holder })
      .prepare();
    return ok({
      statements: [release],
      run: () => ({ released: release.all().length > 0 }),
    });
  },
);

export const CHANGE_IMPLEMENTATIONS = [
  readChangesImpl,
  takeChangeHoldImpl,
  releaseChangeHoldImpl,
] as unknown as Implementation<unknown, unknown>[];

/**
 * The held calls' table a retention rule may trim, by its deadline column;
 * the log is trimmed by `trimChangeLog`.
 */
export const CHANGE_TRIMMABLE = {
  change_holds: {
    table: changeHolds,
    partition: changeHolds.partition,
    columns: { until_at: changeHolds.untilAt },
  },
} as const;
