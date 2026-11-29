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
import { attempt, ok } from "../../shared/outcome.ts";
import { DIRECTORY_PARTITION } from "../core/partitions.ts";
import type { HubPorts } from "../core/ports.ts";
import type { JobHandler } from "../core/scheduling.ts";
import { TRIM_JOB, trimmingHandler } from "../core/trimming.ts";
import { inFlightReads } from "../storage/schema.ts";
import type { HubSqlite } from "./sqlite.ts";

/** What a module of jobs gives the worker and the scheduler. */
export interface JobModule {
  readonly JOB_NAMES: readonly string[];
  jobHandlers(
    ports: HubPorts,
    sqlite: HubSqlite,
  ): ReadonlyMap<string, JobHandler>;
}

export const JOB_NAMES: readonly string[] = [TRIM_JOB];

/** The process store discovers partitions from in-flight reads, the only table
 * with a retention rule. Add each new retained table to this listing.
 * A partition created after the listing is picked up on the next sweep.
 */
export function jobHandlers(
  ports: HubPorts,
  sqlite: HubSqlite,
): ReadonlyMap<string, JobHandler> {
  return new Map([
    [
      TRIM_JOB,
      trimmingHandler(ports, {
        partitions: async (context) => {
          if (context.signal.aborted || ports.clock.now() >= context.deadlineAt)
            return {
              ok: false,
              failure: { code: "aborted", reason: "partition listing stopped" },
            };
          const rows = attempt(
            "unavailable",
            "cannot list partitions for trimming",
            () =>
              sqlite.db
                .selectDistinct({ partition: inFlightReads.partition })
                .from(inFlightReads)
                .all(),
          );
          return rows.ok
            ? ok([
                DIRECTORY_PARTITION,
                ...rows.value
                  .map((row) => row.partition)
                  .filter((partition) => partition !== DIRECTORY_PARTITION),
              ])
            : rows;
        },
      }),
    ],
  ]);
}
