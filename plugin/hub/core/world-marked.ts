import { ok, type Failure, type Outcome } from "../../shared/outcome.ts";
import {
  FAILURE_CLASSES,
  clearsByWaiting,
} from "../../shared/outbound/failure.ts";
import { runJob } from "./jobs.ts";
import { DIRECTORY_PARTITION, repositoryPartition } from "./partitions.ts";
import type { JobHandler } from "./scheduling.ts";
import type { UnitContext } from "./unit.ts";
import { completeDueRead, takeDueRead } from "./world-operations.ts";
import type { WorldReader } from "./world-reader.ts";
import { refreshWorld, type WorldJobPorts } from "./world-refresh.ts";

export const MARKED_JOB = "world:marked";
const TIMEOUT_MS = 30_000;

type Progress = {
  readonly partitions: readonly string[];
  readonly index: number;
};

async function retryMarkedRead(
  ports: WorldJobPorts,
  unit: UnitContext,
  partition: string,
  target: string,
  recoverAt: number,
  failure: Failure,
): Promise<Outcome<void>> {
  const at = ports.clock.now();
  ports.observability.event(unit, {
    name: "hub.world.marked-read-failed",
    at,
    code: failure.code,
    fields: { partition, target },
  });
  if (failure.code === "too-costly") {
    const deferred = await ports.storage.run(unit, partition, completeDueRead, {
      target,
      recoverAt,
      retryFrom: at,
    });
    return deferred.ok ? ok(undefined) : deferred;
  }
  const code = FAILURE_CLASSES.find((candidate) => candidate === failure.code);
  return code !== undefined && clearsByWaiting(code)
    ? ok(undefined)
    : { ok: false, failure };
}

/** Read a due mark once. A crash or failed resource read leaves its recovery mark due. */
export function markedHandler(
  ports: WorldJobPorts,
  reader: WorldReader,
  repositories: (context: UnitContext) => Outcome<readonly string[]>,
): JobHandler {
  return async (context, run) => {
    const ran = await runJob<Progress, string>(
      ports,
      {
        job: run.job,
        partition: DIRECTORY_PARTITION,
        timeoutMs: TIMEOUT_MS,
        leaseMs: TIMEOUT_MS,
        stop: context.signal,
      },
      async (unit, progress) => {
        if (progress === null) {
          const known = repositories(unit);
          return known.ok
            ? ok({
                progress: {
                  index: 0,
                  partitions: [
                    DIRECTORY_PARTITION,
                    ...known.value.map(repositoryPartition),
                  ],
                },
                done: false,
              })
            : known;
        }
        const partition = progress.partitions[progress.index];
        if (partition === undefined) return ok({ progress, done: true });
        const now = ports.clock.now();
        // Keep the obligation until the read succeeds. A newer mark refreshes
        // the due time independently of this attempt's completion.
        const recoverAt = now + TIMEOUT_MS;
        const due = await ports.storage.run(unit, partition, takeDueRead, {
          now,
          recoverAt,
        });
        if (!due.ok) return due;
        if (due.value === null)
          return ok({
            progress: { ...progress, index: progress.index + 1 },
            done: false,
          });
        const { target, kind } = due.value;
        const read = await refreshWorld(
          ports,
          reader,
          unit,
          partition,
          target,
          kind,
          false,
        );
        if (!read.ok) {
          const handled = await retryMarkedRead(
            ports,
            unit,
            partition,
            target,
            recoverAt,
            read.failure,
          );
          return handled.ok ? ok({ progress, done: false }) : handled;
        }
        if (!read.value) return ok({ progress, done: false });
        const completed = await ports.storage.run(
          unit,
          partition,
          completeDueRead,
          { target, recoverAt },
        );
        return completed.ok ? ok({ progress, done: false }) : completed;
      },
    );
    return ran.ok ? ok(undefined) : ran;
  };
}
