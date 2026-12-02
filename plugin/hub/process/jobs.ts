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
import { DIRECTORY_PARTITION } from "../core/partitions.ts";
import type { HubPorts } from "../core/ports.ts";
import type { JobHandler } from "../core/scheduling.ts";
import { REDRIVE_JOB, redriveHandler } from "../core/redrive.ts";
import { TRIM_JOB, trimmingHandler } from "../core/trimming.ts";
import { APPLY_JOB, applyHandler } from "../core/webhooks.ts";
import { sql } from "../../shared/vendor/drizzle.mjs";
import { BACKUP_JOB, backupEnrollment } from "./backup.ts";
import type { HubSqlite } from "./sqlite.ts";

/** What the worker knows of the hub's setup beyond its ports. */
export interface JobSetup {
  /** Whether a GitHub App is configured, which the redrive reads its delivery log as. */
  readonly githubApp: boolean;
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

/** One bounded page of partitions after `after`, in order. */
function listBatch(
  sqlite: HubSqlite,
  after: string,
): Outcome<string[], "unavailable"> {
  try {
    return ok(
      sqlite.db
        .all<{ partition: string }>(
          sql`select partition from (${sql.join(
            PARTITIONED.map(
              (table) =>
                sql`select distinct partition from ${sql.identifier(table)} where partition > ${after}`,
            ),
            sql` union `,
          )}) order by partition limit ${LISTING_BATCH}`,
        )
        .map((row) => row.partition),
    );
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    if (sqlite.classify(thrown) === "unavailable")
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
];

/**
 * The tables beyond the directory whose rows a retention rule trims in
 * repository and host partitions: the trimming job's listing reads the
 * partitions from these. The tables kept in the directory alone (the
 * admitted-id index, the held issues, the rates) need no listing, since
 * the directory is always trimmed.
 */
const PARTITIONED = [
  "in_flight_reads",
  "hub_report_checkpoints",
  "webhook_deliveries",
  "webhook_bodies",
];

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
  return new Map<string, JobHandler>([
    [
      BACKUP_JOB,
      async (context) => {
        if (context.signal.aborted) return failed("aborted", "backup stopped");
        const backedUp = backupEnrollment(sqlite);
        return backedUp.ok ? ok(undefined) : backedUp;
      },
    ],
    [APPLY_JOB, applyHandler()],
    [REDRIVE_JOB, redriveHandler(ports, { configured: jobSetup.githubApp })],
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
            const rows = listBatch(sqlite, after);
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
