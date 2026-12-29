// Scope: what the Hub's log says of an export: each record that it had to leave
// out, because a stored row is damaged.
import { EXPORT_COLLECTIONS, type LeftOut } from "@jig/protocol/hub-export";
import type { LogEventRegistry } from "../core/log-record.ts";
import type { BoundedLogger } from "../core/logger.ts";

export const EXPORT_LOG_EVENTS = {
  "hub.export-left-out": {
    workId: "work-id",
    attempt: "finite",
    collection: { codes: EXPORT_COLLECTIONS },
  },
} as const satisfies LogEventRegistry;

export const logLeftOut =
  ({ log }: Pick<BoundedLogger, "log">) =>
  (fields: LeftOut): void =>
    log({ level: "error", event: "hub.export-left-out", fields });
