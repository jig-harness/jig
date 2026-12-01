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
import { TRIM_JOB, trimmingHandler } from "../core/trimming.ts";
import { gt } from "../../shared/vendor/drizzle.mjs";
import { hubReportCheckpoints, inFlightReads } from "../storage/schema.ts";
import { BACKUP_JOB, backupEnrollment } from "./backup.ts";
import type { HubSqlite } from "./sqlite.ts";

/** What a module of jobs gives the worker and the scheduler. */
export interface JobModule {
  readonly JOB_NAMES: readonly string[];
  jobHandlers(
    ports: HubPorts,
    sqlite: HubSqlite,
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
      [
        ...new Set(
          [inFlightReads, hubReportCheckpoints].flatMap((table) =>
            sqlite.db
              .selectDistinct({ partition: table.partition })
              .from(table)
              .where(gt(table.partition, after))
              .orderBy(table.partition)
              .limit(LISTING_BATCH)
              .all()
              .map(({ partition }) => partition),
          ),
        ),
      ]
        .sort((left, right) => left.localeCompare(right))
        .slice(0, LISTING_BATCH),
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

export const JOB_NAMES: readonly string[] = [TRIM_JOB, BACKUP_JOB];

/** The process store discovers partitions from in-flight reads and report checkpoints.
 * A partition created after the listing is picked up on the next sweep.
 */
export function jobHandlers(
  ports: HubPorts,
  sqlite: HubSqlite,
): ReadonlyMap<string, JobHandler> {
  return new Map<string, JobHandler>([
    [
      BACKUP_JOB,
      async (context) => {
        if (context.signal.aborted) return failed("aborted", "backup stopped");
        const backedUp = backupEnrollment(sqlite);
        return backedUp.ok ? ok(undefined) : backedUp;
      },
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
