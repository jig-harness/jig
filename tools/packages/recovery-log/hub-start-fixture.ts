// Scope: the program's own start over a Hub database and a PostgreSQL log.
import { createSystemClock } from "../../../packages/hub/src/adapters/system-clock.ts";
import type { LogEntry } from "../../../packages/hub/src/core/log-record.ts";
import { createBoundedLogger } from "../../../packages/hub/src/core/logger.ts";
import { FAILURE_EVENT } from "../../../packages/hub/src/program/failure-fields.ts";
import { connectRecovery } from "../../../packages/hub/src/program/recovery.ts";
import { fixture, instance } from "../../design/hub-storage-fixture.ts";
import { recoveryDatabase } from "./postgres-fixture.ts";

const { instanceId } = instance;

/** The program's own start, with its logger, over a Hub database and a
 * PostgreSQL log that hold the same partitions. */
export async function hub() {
  const stack = new AsyncDisposableStack();
  try {
    const local = stack.use(fixture());
    const partitions = local.db
      .query<{ p: string }, []>("SELECT p FROM partition_head")
      .all();
    const log = stack.use(
      await recoveryDatabase(
        instanceId,
        partitions.map(({ p }) => p),
      ),
    );
    const lines: LogEntry[] = [];
    // The fixture's grants and leases live around this time.
    const clock = { ...createSystemClock(), wallMs: () => 220 };
    const logger = createBoundedLogger({
      clock,
      writer: {
        write: async (batch) => {
          lines.push(...batch);
        },
      },
      events: {
        "hub.recovery": { kind: { codes: ["deadline", "database-error"] } },
        "hub.recovery-failure": FAILURE_EVENT,
      },
    });
    const start = (port?: number, beforeFence?: () => Promise<void>) =>
      connectRecovery(
        {
          url: log.login("writer", port).href,
          readOperatorUrl: () => log.login("operator", port).href,
        },
        local.config,
        clock,
        logger,
        "reconcile",
        beforeFence ? { beforeFence } : {},
      );
    /** The pauses and stopped recoveries logged since the last call. */
    const failures = async () => {
      await logger.idle();
      return lines
        .splice(0)
        .filter(({ event }) => event === "hub.recovery-failure")
        .map(({ fields }) => fields);
    };
    return {
      local,
      log,
      start,
      failures,
      [Symbol.asyncDispose]: () => stack.disposeAsync(),
    };
  } catch (error) {
    await stack.disposeAsync();
    throw error;
  }
}
