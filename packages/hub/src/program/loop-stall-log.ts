// Scope: what the Hub's log says of a stall of its loop, and of a wait for the
// disk.
import type { enableLoopStalls } from "../adapters/loop-stalls.ts";
import type { LogEventRegistry } from "../core/log-record.ts";
import type { BoundedLogger } from "../core/logger.ts";

export const LOOP_STALL_LOG_EVENTS = {
  "hub.loop-stall": {
    name: "identifier",
    milliseconds: "finite",
    rows: "finite",
    bytes: "finite",
  },
  "hub.storage-wait": { name: "identifier", milliseconds: "finite" },
} as const satisfies LogEventRegistry;

export const loopStallLog = ({
  log,
}: Pick<BoundedLogger, "log">): Parameters<typeof enableLoopStalls>[0] => ({
  emit: (fields) =>
    log({ level: "warn", event: "hub.loop-stall", fields: { ...fields } }),
  emitWait: (fields) =>
    log({ level: "warn", event: "hub.storage-wait", fields: { ...fields } }),
});
