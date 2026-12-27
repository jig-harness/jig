// Scope: look once, after a Hub has started, for stored rows about viewers that
// it can't read, and log each kind with a code and a number. Nobody else sees
// such a row before the person it is about asks for something. The check
// changes no row and no answer, and it holds up neither a start nor a request.
import { setImmediate } from "node:timers/promises";
import type { LogEventRegistry, LogInput } from "../core/log-record.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { VIEWER_ROW_KINDS } from "../storage/viewer-rows.ts";
import { FAILURE_CODES, failureFields } from "./failure-fields.ts";

export const VIEWER_ROW_LOG_EVENTS = {
  "hub.viewer-rows-damaged": {
    code: { codes: FAILURE_CODES },
    kind: { codes: VIEWER_ROW_KINDS },
    rows: "finite",
  },
} as const satisfies LogEventRegistry;

/** How long a stop waits for a check that is still reading. */
const STOP_GRACE_MS = 250;

type Storage = Pick<RecoveredHubStorage, "damagedViewerRows">;
interface Logger {
  readonly log: (input: LogInput) => void;
}

/** Check the rows once and log what is damaged. A `turn` that throws `stopped`
 * ends the check without a word. */
async function reportDamage(
  storage: Storage,
  { log }: Logger,
  turn: () => Promise<void>,
  stopped?: Error,
) {
  const report = (fields: NonNullable<LogInput["fields"]>) =>
    log({ level: "error", event: "hub.viewer-rows-damaged", fields });
  try {
    for (const [kind, rows] of await storage.damagedViewerRows(turn))
      report({ code: "invalid-database", kind, rows });
  } catch (error) {
    // The rows could not be read at all, which is no word about any of them.
    if (error !== stopped) report({ code: failureFields(error).code });
  }
}

export function startViewerRowCheck(
  storage: Storage,
  logger: Logger,
): AsyncDisposable {
  let endBy = Number.POSITIVE_INFINITY;
  const stopped = new Error("the Hub stops");
  const running = reportDamage(
    storage,
    logger,
    async () => {
      await setImmediate();
      if (performance.now() > endBy) throw stopped;
    },
    stopped,
  );
  return {
    async [Symbol.asyncDispose]() {
      endBy = performance.now() + STOP_GRACE_MS;
      await running;
    },
  };
}

/** Run a step of the start that reads such rows itself. When it throws, no Hub
 * starts that could check them later, so they are checked before it ends. */
export async function namingDamagedRows<T>(
  storage: Storage,
  logger: Logger,
  step: () => Promise<T>,
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    await reportDamage(storage, logger, () => setImmediate());
    throw error;
  }
}
