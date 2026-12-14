/**
 * What `jig dispatch capacity` could not read: each input it left out, by
 * kind, counted into the report's `unread`, and handed with its path and
 * cause to the caller's reporter, which prints the first few on standard
 * error. A path and a cause never reach the report itself, which carries
 * the counts only.
 */
import type { CapacitySnapshot } from "../../shared/capacity/snapshot.ts";

export type UnreadKind = keyof CapacitySnapshot["unread"];

export interface UnreadItem {
  /** `workerTelemetry` for the worker telemetry file or a line of it, which the report's worker section counts, not `unread`. */
  kind: UnreadKind | "workerTelemetry";
  path: string;
  cause: string;
}

/** The inputs a collection left out: counted by kind, each handed on to `onUnread`. */
export class UnreadLog {
  readonly counts: CapacitySnapshot["unread"] = {
    receipts: 0,
    launchRecords: 0,
    startupRows: 0,
    sessionFiles: 0,
  };
  private readonly onUnread: (item: UnreadItem) => void;
  constructor(onUnread: (item: UnreadItem) => void = () => undefined) {
    this.onUnread = onUnread;
  }
  add(kind: UnreadKind, path: string, cause: string): void {
    this.counts[kind]++;
    this.onUnread({ kind, path, cause });
  }
  /** Hand on what the worker telemetry left out, without counting it here. */
  worker(path: string, cause: string): void {
    this.onUnread({ kind: "workerTelemetry", path, cause });
  }
}

/** A reporter that prints the first `shown` items it is handed, and with `finish` how many more there were. */
export function unreadPrinter(
  print: (line: string) => void,
  shown = 5,
): { onUnread: (item: UnreadItem) => void; finish: () => void } {
  let seen = 0;
  return {
    onUnread: (item) => {
      seen++;
      if (seen <= shown)
        print(`left out (${item.kind}): ${item.path}: ${item.cause}`);
    },
    finish: () => {
      if (seen > shown) print(`left out: ${seen - shown} more not shown`);
    },
  };
}
