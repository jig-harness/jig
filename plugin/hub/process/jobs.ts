/**
 * The hub's scheduled jobs, as the worker thread runs them: each job's
 * name and the handler the core gives for it, built over the worker's own
 * ports. The serve process schedules the names; the worker, with its own
 * connection to the database, runs the handlers, so a long run never holds
 * the listeners' thread.
 *
 * A module the worker loads holds `JOB_NAMES` and `jobHandlers`; a test
 * hands the worker one of its own.
 */
import { Defect, failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  APPLY_PARTITION_BATCH,
  applyHandler,
} from "../core/apply-deliveries.ts";
import { DIRECTORY_PARTITION } from "../core/partitions.ts";
import type { HubPorts } from "../core/ports.ts";
import type { JobHandler } from "../core/scheduling.ts";
import { REDRIVE_JOB, redriveHandler } from "../core/redrive.ts";
import { markedHandler, MARKED_JOB } from "../core/world-marked.ts";
import { worldReader } from "./world-reader.ts";
import {
  ACTIVE_JOB,
  reconciliationHandler,
  SWEEP_JOB,
} from "../core/world-scheduling.ts";
import type { UnitContext } from "../core/unit.ts";
import {
  RETENTION_RULES,
  TRIM_JOB,
  trimmingHandler,
} from "../core/trimming.ts";
import { APPLY_JOB } from "../core/webhooks.ts";
import { sql } from "../../shared/vendor/drizzle.mjs";
import { BACKUP_JOB, backupEnrollment } from "./backup.ts";
import { type HubSqlite, sqliteUnavailable } from "./sqlite.ts";

/** A bounded page of the partitions with admitted bodies left to apply. */
function applyPartitions(
  sqlite: HubSqlite,
  context: UnitContext,
  after: string,
): Outcome<string[]> {
  if (context.signal.aborted)
    return failed("aborted", "apply partition listing stopped");
  try {
    const partitions = sqlite.db
      .all<{ partition: string }>(
        sql`select distinct partition from webhook_bodies where partition > ${after} and applied_at is null order by partition limit ${APPLY_PARTITION_BATCH}`,
      )
      .map((row) => row.partition);
    return ok(partitions);
  } catch (thrown) {
    if (sqliteUnavailable(sqlite.classify(thrown)))
      return failed(
        "unavailable",
        "cannot list partitions with unapplied webhook bodies",
        thrown,
      );
    throw new Defect("listing partitions with unapplied webhook bodies threw", {
      cause: thrown,
    });
  }
}

/** What the worker knows of the hub's setup beyond its ports. */
export interface JobSetup {
  /** Whether a GitHub App is configured, which the redrive reads its delivery log as. */
  readonly githubApp: boolean;
  readonly githubOwners?: readonly string[];
  readonly linearQueues?: readonly string[];
  /** Whether inventory reads can sign in as the Linear application. */
  readonly linearRead?: boolean;
}

/** What a module of jobs gives the worker and the scheduler. */
export interface JobModule {
  readonly JOB_NAMES: readonly string[];
  jobHandlers(
    ports: HubPorts,
    sqlite: HubSqlite,
    setup: JobSetup,
  ): ReadonlyMap<string, JobHandler>;
}

/** Partitions read per query, so the worker's event loop turns between batches. */
const LISTING_BATCH = 500;

/**
 * One bounded page of partitions after `after`, in order. Each table is
 * walked from one partition to the next with one index seek apiece, so a
 * page costs what the partitions it names cost, not the rows they hold.
 */
export function listTrimmingPartitions(
  sqlite: HubSqlite,
  after: string,
): Outcome<string[], "unavailable"> {
  const walks = PARTITIONED.map((table, index) => {
    const walk = sql.identifier(`walk_${index}`);
    const from = sql.identifier(table);
    return {
      walk,
      steps: sql`${walk}(partition) as (
        select min(partition) from ${from} where partition > ${after}
        union all
        select (select min(partition) from ${from} where partition > ${walk}.partition)
        from ${walk} where ${walk}.partition is not null
        limit ${LISTING_BATCH}
      )`,
    };
  });
  try {
    return ok(
      sqlite.db
        .all<{ partition: string }>(
          sql`with recursive ${sql.join(
            walks.map(({ steps }) => steps),
            sql`, `,
          )} select partition from (${sql.join(
            walks.map(({ walk }) => sql`select partition from ${walk}`),
            sql` union `,
          )}) where partition is not null order by partition limit ${LISTING_BATCH}`,
        )
        .map((row) => row.partition),
    );
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    if (sqliteUnavailable(sqlite.classify(thrown)))
      return failed(
        "unavailable",
        `cannot list partitions for trimming: ${message}`,
        thrown,
      );
    throw new Defect(`listing partitions for trimming threw: ${message}`, {
      cause: thrown,
    });
  }
}

export const JOB_NAMES: readonly string[] = [
  TRIM_JOB,
  BACKUP_JOB,
  APPLY_JOB,
  REDRIVE_JOB,
  MARKED_JOB,
  ACTIVE_JOB,
  SWEEP_JOB,
];

/**
 * The tables whose rows a retention rule trims beyond the directory: the
 * trimming job's listing reads the partitions from each rule's own table,
 * so every partition that holds a row a rule trims is visited. A rule kept
 * to the directory needs no listing, since the directory is always trimmed.
 */
const PARTITIONED = [
  ...new Set(
    RETENTION_RULES.filter((rule) => rule.partitionKind !== "directory").map(
      (rule) => rule.table,
    ),
  ),
];

/** Repositories learned from webhook intake or from an existing world view. */
function worldRepositories(
  sqlite: HubSqlite,
  context: UnitContext,
  dueAt?: number,
): Outcome<string[]> {
  if (context.signal.aborted)
    return failed("aborted", "partition listing stopped");
  try {
    return ok(
      sqlite.db
        .all<{ partition: string }>(
          dueAt === undefined
            ? sql`select partition from world_targets where partition like 'repo:%'
          union select lower(partition) as partition from webhook_deliveries where partition like 'repo:%'
          order by partition`
            : sql`select distinct partition from world_targets
          where partition like 'repo:%' and read_due_at <= ${dueAt} order by partition`,
        )
        .map(({ partition }) => partition.slice("repo:".length)),
    );
  } catch (thrown) {
    if (sqliteUnavailable(sqlite.classify(thrown)))
      return failed(
        "unavailable",
        "cannot list world-view repositories",
        thrown,
      );
    throw new Defect("listing world-view repositories threw", {
      cause: thrown,
    });
  }
}

/** Whether the directory partition currently holds a due mark. */
function hasDueDirectoryMark(
  sqlite: HubSqlite,
  context: UnitContext,
  dueAt: number,
): Outcome<boolean> {
  if (context.signal.aborted)
    return failed("aborted", "directory due-mark check stopped");
  try {
    const found = sqlite.db.all<{ found: number }>(
      sql`select 1 as found from world_targets where partition = ${DIRECTORY_PARTITION} and read_due_at <= ${dueAt} limit 1`,
    );
    return ok(found.length > 0);
  } catch (thrown) {
    if (sqliteUnavailable(sqlite.classify(thrown)))
      return failed("unavailable", "cannot check directory due marks", thrown);
    throw new Defect("checking directory due marks threw", {
      cause: thrown,
    });
  }
}

/**
 * The jobs the worker runs. The process store discovers partitions for
 * trimming from the tables `PARTITIONED` names; a partition created after
 * the listing is picked up on the next sweep.
 */
export function jobHandlers(
  ports: HubPorts,
  sqlite: HubSqlite,
  setup?: JobSetup,
): ReadonlyMap<string, JobHandler> {
  const jobSetup = setup ?? { githubApp: false };
  const queues = jobSetup.linearQueues ?? [];
  const reader = worldReader(ports, queues);
  const repositories = (context: UnitContext) =>
    worldRepositories(sqlite, context);
  const world = {
    github: jobSetup.githubApp,
    queues: jobSetup.linearRead ? queues : [],
    repositories,
  };
  return new Map<string, JobHandler>([
    [
      MARKED_JOB,
      markedHandler(
        ports,
        reader,
        (context) => worldRepositories(sqlite, context, ports.clock.now()),
        (context) => hasDueDirectoryMark(sqlite, context, ports.clock.now()),
      ),
    ],
    [ACTIVE_JOB, reconciliationHandler(ports, reader, world, true)],
    [SWEEP_JOB, reconciliationHandler(ports, reader, world, false)],
    [
      BACKUP_JOB,
      async (context) => {
        if (context.signal.aborted) return failed("aborted", "backup stopped");
        const backedUp = backupEnrollment(sqlite);
        return backedUp.ok ? ok(undefined) : backedUp;
      },
    ],
    [
      APPLY_JOB,
      applyHandler(ports, (context, after) =>
        applyPartitions(sqlite, context, after),
      ),
    ],
    [
      REDRIVE_JOB,
      redriveHandler(ports, {
        configured: jobSetup.githubApp,
        ...(jobSetup.githubOwners === undefined
          ? {}
          : { githubOwners: jobSetup.githubOwners }),
      }),
    ],
    [
      TRIM_JOB,
      trimmingHandler(ports, {
        partitions: async (context) => {
          const found: string[] = [];
          let after = "";
          for (;;) {
            if (
              context.signal.aborted ||
              ports.clock.now() >= context.deadlineAt
            )
              return {
                ok: false,
                failure: {
                  code: "aborted",
                  reason: "partition listing stopped",
                },
              };
            const rows = listTrimmingPartitions(sqlite, after);
            if (!rows.ok) return rows;
            found.push(...rows.value);
            const last = rows.value.at(-1);
            if (rows.value.length < LISTING_BATCH || last === undefined) break;
            after = last;
            // The query is synchronous: hand the thread back so its messages run.
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          }
          return ok([
            DIRECTORY_PARTITION,
            ...found.filter((partition) => partition !== DIRECTORY_PARTITION),
          ]);
        },
      }),
    ],
  ]);
}
