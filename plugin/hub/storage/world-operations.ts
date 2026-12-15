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
import { asObject } from "../core/host-wire.ts";
import {
  clearDriveReports,
  DRIVE_ACTIVITY,
  type HeldTarget,
  listTargets,
  noteDriveReports,
  PULL_READ_INCOMPLETE,
  pullsByHead,
  readDriveReports,
  readUnapplied,
  readWorldTargets,
  removeUnswept,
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
  hubReportCheckpoints,
  webhookBodies,
  webhookDeliveries,
  worldFacts,
  worldRates,
  worldTargets,
} from "./schema.ts";
import { bumpStatements } from "./change-log.ts";
import { isTime, LISTED, MOST, refuse, writeWorldImpl } from "./world-write.ts";

import {
  clearUnseenRowsImpl,
  markRowDependentsImpl,
  readEmbeddedIssuesImpl,
  readQueueRowsImpl,
} from "./world-rows.ts";
import {
  completeDueReadImpl,
  markByHeadImpl,
  takeDueReadImpl,
} from "./world-due.ts";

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
        hint: webhookDeliveries.hint,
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

const pullsByHeadImpl = implement(pullsByHead, (db, partition, { head }) => {
  const read = db
    .select({ target: worldFacts.target })
    .from(worldFacts)
    .where(
      and(
        eq(worldFacts.partition, partition),
        sql`${worldFacts.fact} = 'head'`,
        eq(worldFacts.value, JSON.stringify(head)),
      ),
    )
    .limit(MOST)
    .prepare();
  return ok({
    statements: [read],
    run: () => ({ targets: read.all().map((row) => row.target) }),
  });
});

const listTargetsImpl = implement(
  listTargets,
  (
    db,
    partition,
    { kind, after, limit, openOnly, activeSince, activeOnly },
  ) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOST)
      return refuse(listTargets.name, `limit must be 1 to ${MOST}`);
    const ledgerActive = sql`exists (
      select 1 from ${worldFacts}
      where ${worldFacts.partition} = ${worldTargets.partition}
        and ${worldFacts.target} = ${worldTargets.target}
        and ${worldFacts.fact} = ${DRIVE_ACTIVITY}
        and ${worldFacts.droppedAt} is null
        and ${worldFacts.value} = 'true'
    )`;
    const active = sql<number>`(${worldTargets.open} = 1 and (${worldTargets.driveLabel} = 1 or coalesce(${worldTargets.reportedAt}, 0) >= ${activeSince} or ${ledgerActive}))`;
    const held = sql`exists (
      select 1 from ${worldFacts}
      where ${worldFacts.partition} = ${worldTargets.partition}
        and ${worldFacts.target} = ${worldTargets.target}
        and ${worldFacts.fact} = ${PULL_READ_INCOMPLETE}
        and json_type(${worldFacts.value}) = 'text'
    )`;
    const activity =
      activeOnly === undefined
        ? undefined
        : activeOnly
          ? sql`${active} = 1`
          : or(sql`${active} = 0`, held);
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
          activity,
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

const clearDriveReportsImpl = implement(
  clearDriveReports,
  (db, partition, { before }) => {
    if (!isTime(before))
      return refuse(clearDriveReports.name, "before is no time");
    const clear = db
      .update(worldTargets)
      .set({ reportedAt: null })
      .where(
        and(
          eq(worldTargets.partition, partition),
          lt(worldTargets.reportedAt, before),
        ),
      )
      .returning({ target: worldTargets.target })
      .prepare();
    return ok({
      statements: [clear],
      run: () => ({ cleared: clear.all().length }),
    });
  },
);

function reportedRunning(body: string | null): boolean {
  if (body === null) return false;
  const ledger = asObject(JSON.parse(body));
  return asObject(ledger?.driver)?.state === "running";
}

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
        generation: hubReports.generation,
        body: hubReports.body,
        row,
      })
      .from(hubReports)
      .where(
        and(
          eq(hubReports.partition, partition),
          eq(hubReports.kind, "drive-ledger"),
          isNotNull(hubReports.body),
          sql`exists (select 1 from ${hubReportCheckpoints}
            where ${hubReportCheckpoints.partition} = ${hubReports.partition}
            and ${hubReportCheckpoints.incarnation} = ${hubReports.incarnation}
            and ${hubReportCheckpoints.retiredAt} is null)`,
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
            .map(({ repository, key, at, generation, body }) => ({
              repository,
              pull: Number(key),
              at,
              generation,
              active: reportedRunning(body),
            }))
            .filter(({ pull }) => Number.isSafeInteger(pull) && pull > 0),
          next: last === undefined ? null : { at: last.at, row: last.row },
        };
      },
    });
  },
);

const removeUnsweptImpl = implement(
  removeUnswept,
  (db, partition, { scope, before, now }) => {
    if (!isTime(before) || !isTime(now))
      return refuse(removeUnswept.name, "before and now must be times");
    const unswept = and(
      eq(worldTargets.partition, partition),
      eq(worldTargets.kind, "linear"),
      eq(worldTargets.scope, scope),
      eq(worldTargets.departed, 0),
      sql`${worldTargets.target} like 'linear:%'`,
      or(isNull(worldTargets.sweptAt), lt(worldTargets.sweptAt, before)),
      // One written or placed since the inventory began may be newer than it,
      // and one marked still owes its read.
      lt(worldTargets.copiedAt, before),
      isNull(worldTargets.readDueAt),
    );
    const newest = sql<number>`(select max(max(${worldFacts.version}, coalesce(${worldFacts.droppedAt}, 0)))
      from ${worldFacts} where ${worldFacts.partition} = ${worldTargets.partition}
      and ${worldFacts.target} = ${worldTargets.target})`;
    const tombstones = db
      .insert(worldFacts)
      .select(
        db
          .select({
            partition: worldTargets.partition,
            target: worldTargets.target,
            fact: sql<string>`${LISTED}`.as("fact"),
            value: sql<null>`null`.as("value"),
            version: sql<number>`0`.as("version"),
            copiedAt: sql<number>`${before}`.as("copied_at"),
            confirmedAt: sql<number>`${before}`.as("confirmed_at"),
            droppedAt: sql<number>`max(${before}, coalesce(${newest}, 0))`.as(
              "dropped_at",
            ),
          })
          .from(worldTargets)
          .where(unswept),
      )
      .onConflictDoUpdate({
        target: [worldFacts.partition, worldFacts.target, worldFacts.fact],
        set: {
          copiedAt: before,
          confirmedAt: before,
          droppedAt: sql`excluded.dropped_at`,
        },
      })
      .prepare();
    const facts = db
      .delete(worldFacts)
      .where(
        and(
          eq(worldFacts.partition, partition),
          sql`${worldFacts.fact} <> ${LISTED}`,
          sql`${worldFacts.target} in (select ${worldTargets.target} from ${worldTargets} where ${unswept})`,
        ),
      )
      .prepare();
    const targets = db
      .update(worldTargets)
      .set({
        departed: 1,
        copiedAt: before,
        confirmedAt: before,
        sweptAt: before,
      })
      .where(unswept)
      .returning({ target: worldTargets.target })
      .prepare();
    const bumps = bumpStatements(db, partition, now);
    return ok({
      statements: [tombstones, facts, targets, ...bumps.statements],
      run: () => {
        tombstones.run();
        facts.run();
        const removed = targets.all().map((row) => row.target);
        // Each departure the sweep found bumps its issue's version.
        const bumped = removed.filter((target) =>
          bumps.bump(target, ["state"]),
        ).length;
        return { removed, bumped };
      },
    });
  },
);

const MAX_QUEUE_MEMBERS = 500;

function queueMembers(
  rows: readonly { target: string; scope: string | null }[],
) {
  const issues = new Map<string, string[]>();
  for (const { target, scope } of rows) {
    if (scope === null) continue;
    const members = issues.get(scope) ?? [];
    members.push(target);
    issues.set(scope, members);
  }
  return { members: issues, incomplete: rows.length > MAX_QUEUE_MEMBERS };
}

function heldTarget(
  row: typeof worldTargets.$inferSelect,
  activeSince: number | undefined,
  issues?: ReturnType<typeof queueMembers>,
): HeldTarget {
  const { target, scope } = row;
  const open = row.open === 1;
  const active =
    activeSince !== undefined &&
    open &&
    (row.driveLabel === 1 || (row.reportedAt ?? -1) >= activeSince);
  return {
    target,
    kind: row.kind as TargetKind,
    ...(scope === null ? {} : { scope }),
    ...(target.startsWith("queue:") && scope !== null
      ? {
          issues: issues?.members.get(scope) ?? [],
          ...(issues?.incomplete ? { issuesIncomplete: true as const } : {}),
        }
      : {}),
    ...(activeSince === undefined ? {} : { active }),
    open,
    departed: row.departed === 1,
    copiedAt: row.copiedAt,
    confirmedAt: row.confirmedAt,
    ...(row.readDueAt === null ? {} : { readDueAt: row.readDueAt }),
    facts: {},
  };
}

/** Where the next page of open pull rows starts, newest version first. */
interface OpenPullCursor {
  readonly openVersion: number;
  readonly target: string;
}

/** The pull numbers a `repo` target's `openPulls` listing names; null when it lists none. */
function listedPulls(repo: HeldTarget): Set<number> | null {
  const value = repo.facts.openPulls?.value;
  if (!Array.isArray(value)) return null;
  const listed = new Set<number>();
  for (const item of value)
    if (typeof item === "number" && Number.isSafeInteger(item) && item > 0)
      listed.add(item);
  return listed;
}

/** Whether `row` is an open pull the listing does not name. */
function unlistedPull(
  row: { readonly target: string },
  listed: ReadonlySet<number>,
): boolean {
  const number = Number(row.target.slice("pull:".length));
  return Number.isSafeInteger(number) && number >= 1 && !listed.has(number);
}

/**
 * Whether a `repo` target's `openPulls` listing omits an open pull request
 * the partition holds. A delivery or read that applied the pull's open state
 * knows it is open, so the listing stays behind until it names the pull or a
 * later applied close removes the row from the open set: a refresh that still
 * returns the old listing must not pass for current just because the pull's
 * confirmation or version predates that refresh. `page` reads the open rows
 * from `after` on, so a partition with more open pull requests than one page
 * is checked in full rather than judged from an arbitrary sample; the caller
 * runs the listing and every page in one transaction, so a delivery landing
 * between pages cannot move a pull across the cursor and out of the check.
 */
function repoOpenPullsBehind(
  repo: HeldTarget,
  page: (
    after: OpenPullCursor,
  ) => readonly { readonly target: string; readonly openVersion: number }[],
): boolean {
  const listed = listedPulls(repo);
  if (listed === null) return false;
  let after: OpenPullCursor = {
    openVersion: Number.MAX_SAFE_INTEGER,
    target: "",
  };
  let rows = page(after);
  while (
    rows.length > 0 &&
    !rows.some((row) => unlistedPull(row, listed)) &&
    rows.length === MOST
  ) {
    const last = rows[rows.length - 1];
    if (last === undefined) return false;
    after = { openVersion: last.openVersion, target: last.target };
    rows = page(after);
  }
  return rows.some((row) => unlistedPull(row, listed));
}

const readWorldTargetsImpl = implement(
  readWorldTargets,
  (db, partition, { targets, activeSince }) => {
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
    const openPullVersion = sql.placeholder("openVersion");
    const openPullTarget = sql.placeholder("target");
    const openPullRows = targets.includes("repo")
      ? db
          .select({
            target: worldTargets.target,
            openVersion: worldTargets.openVersion,
          })
          .from(worldTargets)
          .where(
            and(
              eq(worldTargets.partition, partition),
              eq(worldTargets.kind, "pull"),
              eq(worldTargets.open, 1),
              gt(worldTargets.openVersion, 0),
              sql`(${worldTargets.openVersion} < ${openPullVersion} or (${worldTargets.openVersion} = ${openPullVersion} and ${worldTargets.target} > ${openPullTarget}))`,
            ),
          )
          .orderBy(sql`${worldTargets.openVersion} desc`, worldTargets.target)
          .limit(MOST)
          .prepare()
      : null;
    const queues = new Set(
      targets.filter((target) => target.startsWith("queue:")),
    );
    const members = [...queues].map(
      (queue) =>
        [
          queue,
          db
            .select({
              target: worldTargets.target,
              scope: worldTargets.scope,
            })
            .from(worldTargets)
            .where(
              and(
                eq(worldTargets.partition, partition),
                eq(worldTargets.kind, "linear"),
                eq(worldTargets.departed, 0),
                eq(worldTargets.scope, queue.slice("queue:".length)),
                sql`${worldTargets.target} like 'linear:%'`,
              ),
            )
            .orderBy(worldTargets.target)
            .limit(MAX_QUEUE_MEMBERS + 1)
            .prepare(),
        ] as const,
    );
    return ok({
      statements: [
        rows,
        facts,
        ...(openPullRows === null ? [] : [openPullRows]),
        ...members.map(([, query]) => query),
      ],
      // The listing, the facts and every page of open pulls must describe one
      // instant: a delivery that lands between two reads on another connection
      // could move an unlisted pull's `openVersion` ahead of the cursor the
      // previous page left, and the next page would skip it. A deferred
      // transaction takes no write lock, so writers still run beside it.
      run: () =>
        db.transaction(
          () => {
            const issues = new Map(
              members.map(([queue, query]) => [
                queue,
                queueMembers(query.all()),
              ]),
            );
            const held = new Map<string, HeldTarget>();
            for (const row of rows.all())
              held.set(
                row.target,
                heldTarget(row, activeSince, issues.get(row.target)),
              );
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
            const openPullsPage = (after: OpenPullCursor) =>
              openPullRows?.all({
                openVersion: after.openVersion,
                target: after.target,
              }) ?? [];
            return targets.flatMap((target) => {
              const found = held.get(target);
              if (found === undefined) return [];
              const withRepoFreshness =
                found.target === "repo" &&
                repoOpenPullsBehind(found, openPullsPage)
                  ? { ...found, openPullsBehind: true as const }
                  : found;
              return [
                withRepoFreshness.open &&
                withRepoFreshness.active === false &&
                withRepoFreshness.facts[DRIVE_ACTIVITY]?.value === true
                  ? { ...withRepoFreshness, active: true }
                  : withRepoFreshness,
              ];
            });
          },
          { behavior: "deferred" },
        ),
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
  pullsByHeadImpl,
  takeDueReadImpl,
  completeDueReadImpl,
  listTargetsImpl,
  noteDriveReportsImpl,
  clearDriveReportsImpl,
  readDriveReportsImpl,
  removeUnsweptImpl,
  readWorldTargetsImpl,
  takeWorldRateImpl,
  clearUnseenRowsImpl,
  markRowDependentsImpl,
  readEmbeddedIssuesImpl,
  readQueueRowsImpl,
] as unknown as Implementation<unknown, unknown>[];

/** The world tables a retention rule may trim, and the time column of each. */
export const WORLD_TRIMMABLE = {
  world_rates: {
    table: worldRates,
    partition: worldRates.partition,
    columns: { window_at: worldRates.windowAt },
  },
} as const;
