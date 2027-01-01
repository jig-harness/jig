// Scope: what the Hub's log says of a work item with a damaged record: which one
// it is and its newest attempt, never what the record holds.
import type { LogEventRegistry } from "../core/log-record.ts";
import type { BoundedLogger } from "../core/logger.ts";
import type { HubRecoveryOptions } from "../storage/index.ts";

export const UNREADABLE_WORK_EVENTS = {
  "hub.work-unreadable": { workId: "work-id", attempt: "finite" },
} as const satisfies LogEventRegistry;

export const logUnreadableWork =
  ({
    log,
  }: Pick<BoundedLogger, "log">): NonNullable<
    HubRecoveryOptions["onUnreadableWork"]
  > =>
  (found) =>
    log({ level: "error", event: "hub.work-unreadable", fields: { ...found } });
