/**
 * The storage of the Linear queue rows the hub keeps
 * (`plugin/hub/core/world-operations.ts`: `clearUnseenRows`,
 * `markRowDependents`, `readQueueRows`). A row is the `row` fact of a
 * Linear issue's target in the directory: the node as the queue read
 * selects it, or null while the issue is not open. Statements are prepared
 * as the rest of the world view's are (`world-operations.ts`).
 */
import { ok } from "../../shared/outcome.ts";
import { and, eq, isNotNull, sql } from "../../shared/vendor/drizzle.mjs";
import {
  clearUnseenRows,
  markRowDependents,
  readEmbeddedIssues,
  readQueueRows,
  ROW_FACT,
} from "../core/world-operations.ts";
import { bumpStatements } from "./change-log.ts";
import { implement } from "./prepared.ts";
import { worldFacts, worldTargets } from "./schema.ts";
import { markWhere } from "./world-due.ts";
import { isTime, MOST, refuse } from "./world-write.ts";

/** A Linear issue's key, as a row names it; anything else is never searched for. */
const KEY = /^[A-Za-z0-9]{1,32}-\d{1,9}$/;

/** The Linear issues of `scope` the directory holds, not departed. */
const teamIssues = (partition: string, scope: string) =>
  and(
    eq(worldTargets.partition, partition),
    eq(worldTargets.kind, "linear"),
    eq(worldTargets.scope, scope),
    eq(worldTargets.departed, 0),
    sql`${worldTargets.target} like 'linear:%'`,
  );

/** The version of the target's fact `name`, -1 when it holds none. */
const versionOf = (name: string) =>
  sql<number>`coalesce((select ${worldFacts.version} from ${worldFacts}
    where ${worldFacts.partition} = ${worldTargets.partition}
    and ${worldFacts.target} = ${worldTargets.target}
    and ${worldFacts.fact} = ${name} and ${worldFacts.droppedAt} is null), -1)`;

/**
 * A row this inventory need not clear: one a read confirmed or wrote since
 * it began, or one already cleared at its issue's newest version (a closed
 * issue the copy keeps, which is not cleared again each hour).
 */
export const clearUnseenRowsImpl = implement(
  clearUnseenRows,
  (db, partition, { scope, before, now }) => {
    if (!isTime(before) || !isTime(now))
      return refuse(clearUnseenRows.name, "before and now must be times");
    const seen = sql`exists (select 1 from ${worldFacts}
      where ${worldFacts.partition} = ${worldTargets.partition}
      and ${worldFacts.target} = ${worldTargets.target}
      and ${worldFacts.fact} = ${ROW_FACT} and ${worldFacts.droppedAt} is null
      and (coalesce(${worldFacts.confirmedAt}, 0) >= ${before} or ${worldFacts.copiedAt} >= ${before}
        or (${worldFacts.value} is null and ${worldFacts.version} >= ${versionOf("issue")})))`;
    const unseen = and(
      teamIssues(partition, scope),
      sql`${worldTargets.readDueAt} is null`,
      sql`not ${seen}`,
    );
    const held = db
      .select({ target: worldTargets.target })
      .from(worldTargets)
      .where(
        and(
          unseen,
          sql`exists (select 1 from ${worldFacts}
            where ${worldFacts.partition} = ${worldTargets.partition}
            and ${worldFacts.target} = ${worldTargets.target}
            and ${worldFacts.fact} = ${ROW_FACT}
            and ${worldFacts.value} is not null)`,
        ),
      )
      .prepare();
    const clear = db
      .insert(worldFacts)
      .select(
        db
          .select({
            partition: worldTargets.partition,
            target: worldTargets.target,
            fact: sql<string>`${ROW_FACT}`.as("fact"),
            value: sql<null>`null`.as("value"),
            version:
              sql<number>`max(0, ${versionOf(ROW_FACT)}, ${versionOf("issue")})`.as(
                "version",
              ),
            copiedAt: sql<number>`${now}`.as("copied_at"),
            confirmedAt: sql<number>`${before}`.as("confirmed_at"),
            droppedAt: sql<null>`null`.as("dropped_at"),
          })
          .from(worldTargets)
          .where(unseen),
      )
      .onConflictDoUpdate({
        target: [worldFacts.partition, worldFacts.target, worldFacts.fact],
        set: {
          value: null,
          version: sql`excluded.version`,
          copiedAt: now,
          confirmedAt: before,
          droppedAt: null,
        },
      })
      .prepare();
    const bumps = bumpStatements(db, partition, now);
    return ok({
      statements: [held, clear, ...bumps.statements],
      run: () => {
        const cleared = held.all().map((row) => row.target);
        clear.run();
        const bumped = cleared.filter((target) =>
          bumps.bump(target, ["state"]),
        ).length;
        return { cleared, bumped };
      },
    });
  },
);

export const markRowDependentsImpl = implement(
  markRowDependents,
  (db, partition, { embedded, issues, except, now, limit }) => {
    if (!isTime(now)) return refuse(markRowDependents.name, "now is no time");
    if (!Number.isSafeInteger(limit) || limit < 1)
      return refuse(markRowDependents.name, "limit must be a whole number");
    if (embedded.length + issues.length > MOST)
      return refuse(markRowDependents.name, `at most ${MOST} keys`);
    const named = embedded.filter((key) => KEY.test(key));
    const keys = issues.filter((key) => KEY.test(key));
    const rows = named.map(
      (key) =>
        sql`(${worldFacts.fact} = ${ROW_FACT} and ${worldFacts.value} like ${`%"identifier":"${key}"%`})`,
    );
    const owners =
      keys.length === 0
        ? []
        : [
            sql`(${worldFacts.fact} = 'issue' and json_extract(${worldFacts.value}, '$.identifier') in (${sql.join(
              keys.map((key) => sql`${key}`),
              sql`, `,
            )}))`,
          ];
    const matches = [...rows, ...owners];
    const dependents = and(
      eq(worldTargets.departed, 0),
      sql`${worldTargets.target} <> ${except}`,
      matches.length === 0
        ? sql`0`
        : sql`${worldTargets.target} in (select ${worldFacts.target} from ${worldFacts}
            where ${worldFacts.partition} = ${partition}
            and ${worldFacts.target} like 'linear:%'
            and (${sql.join(matches, sql` or `)}))`,
    );
    const teams = db
      .select({
        scope: worldTargets.scope,
        count: sql<number>`count(*)`,
      })
      .from(worldTargets)
      .where(and(eq(worldTargets.partition, partition), dependents))
      .groupBy(worldTargets.scope)
      .prepare();
    const { statements, run } = markWhere(db, partition, now, dependents).value;
    return ok({
      statements: [teams, ...statements],
      run: () => {
        const found = teams.all();
        const total = found.reduce((sum, team) => sum + team.count, 0);
        if (total <= limit) return { ...run(), over: [] };
        return {
          marked: [],
          over: found.flatMap((team) =>
            typeof team.scope === "string" ? [team.scope] : [],
          ),
        };
      },
    });
  },
);

export const readQueueRowsImpl = implement(
  readQueueRows,
  (db, partition, { scope, assignees, states, limit }) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOST)
      return refuse(readQueueRows.name, `limit must be 1 to ${MOST}`);
    if (assignees.length > MOST || states.length > MOST)
      return refuse(readQueueRows.name, `at most ${MOST} assignees and states`);
    const within = (path: string, values: readonly string[]) =>
      values.length === 0
        ? sql`0`
        : sql`json_extract(${worldFacts.value}, ${path}) in (${sql.join(
            values.map((value) => sql`${value}`),
            sql`, `,
          )})`;
    const rows = db
      .select({ value: worldFacts.value })
      .from(worldTargets)
      .innerJoin(
        worldFacts,
        and(
          eq(worldFacts.partition, worldTargets.partition),
          eq(worldFacts.target, worldTargets.target),
          sql`${worldFacts.fact} = ${ROW_FACT}`,
        ),
      )
      .where(
        and(
          teamIssues(partition, scope),
          sql`${worldFacts.droppedAt} is null`,
          isNotNull(worldFacts.value),
          within("$.assignee.id", assignees),
          within("$.state.name", states),
        ),
      )
      .limit(limit + 1)
      .prepare();
    const behind = db
      .select({ target: worldTargets.target })
      .from(worldTargets)
      .where(
        and(
          teamIssues(partition, scope),
          sql`(${worldTargets.readDueAt} is not null or ${versionOf("issue")} > ${versionOf(ROW_FACT)})`,
        ),
      )
      .limit(1)
      .prepare();
    const marked = db
      .select({ target: worldTargets.target })
      .from(worldTargets)
      .where(
        and(
          eq(worldTargets.partition, partition),
          isNotNull(worldTargets.readDueAt),
          // Unary `+` keeps SQLite on the partial `world_targets_due` index (typically empty)
          // instead of scanning every Linear target via `world_targets_scope`.
          sql`+${worldTargets.kind} = 'linear'`,
          sql`(${worldTargets.scope} is null or ${worldTargets.scope} = ${scope})`,
          sql`${worldTargets.target} like 'linear:%'`,
        ),
      )
      .limit(1)
      .prepare();
    return ok({
      statements: [rows, behind, marked],
      run: () => ({
        rows: rows
          .all()
          .flatMap((row) =>
            row.value === null ? [] : [JSON.parse(row.value)],
          ),
        behind: behind.all().length > 0 || marked.all().length > 0,
      }),
    });
  },
);

export const readEmbeddedIssuesImpl = implement(
  readEmbeddedIssues,
  (db, partition, { keys }) => {
    if (keys.length > MOST)
      return refuse(readEmbeddedIssues.name, `at most ${MOST} keys`);
    const named = keys.filter((key) => KEY.test(key));
    const key = sql<
      string | null
    >`json_extract(${worldFacts.value}, '$.identifier')`;
    const found = db
      .select({
        key,
        owed: sql<number>`(${worldTargets.readDueAt} is not null or ${versionOf("issue")} > ${versionOf(ROW_FACT)})`,
      })
      .from(worldTargets)
      .innerJoin(
        worldFacts,
        and(
          eq(worldFacts.partition, worldTargets.partition),
          eq(worldFacts.target, worldTargets.target),
          sql`${worldFacts.fact} = 'issue'`,
          sql`${worldFacts.droppedAt} is null`,
        ),
      )
      .where(
        and(
          eq(worldTargets.partition, partition),
          eq(worldTargets.kind, "linear"),
          eq(worldTargets.departed, 0),
          sql`${worldTargets.target} like 'linear:%'`,
          named.length === 0
            ? sql`0`
            : sql`${key} in (${sql.join(
                named.map((one) => sql`${one}`),
                sql`, `,
              )})`,
        ),
      )
      .prepare();
    return ok({
      statements: [found],
      run: () => {
        const rows = found.all();
        const keyed = (row: { key: string | null }) =>
          typeof row.key === "string" ? [row.key] : [];
        return {
          held: rows.flatMap(keyed),
          owed: rows.filter((row) => row.owed === 1).flatMap(keyed),
        };
      },
    });
  },
);
