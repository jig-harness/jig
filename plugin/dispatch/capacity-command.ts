/**
 * `jig dispatch capacity [--days N] [--ai-review-db PATH]... [--json]`: what
 * this host's dispatch accounts, stages and models spent over the window,
 * as the `capacity-snapshot/v1` report (`lib/capacity-collect.ts`). It reads
 * and changes nothing, and sends nothing off the machine. Exit 1 when its
 * inputs did not read, saying why; 2 for a command line it cannot act on.
 */
import { formatJson } from "../shared/json-out.ts";
import { capacityLines } from "./lib/capacity-lines.ts";
import { unreadPrinter } from "./lib/capacity-unread.ts";
import {
  type CapacityOptions,
  collectCapacity,
} from "./lib/capacity-collect.ts";

export interface CapacityCommandOptions {
  days?: number;
  reviewDatabases: readonly string[];
  json: boolean;
}

/** Print the report; the exit code. */
export function capacityMain(
  options: CapacityCommandOptions,
  collect: (
    o: CapacityOptions,
  ) => ReturnType<typeof collectCapacity> = collectCapacity,
  print: (line: string) => void = console.log,
): number {
  // What did not read goes to standard error, path and cause; the report counts it.
  const printer = unreadPrinter((line) =>
    console.error(`jig dispatch capacity: ${line}`),
  );
  const read = collect({
    reviewDatabases: options.reviewDatabases,
    onUnread: printer.onUnread,
    ...(options.days === undefined ? {} : { days: options.days }),
  });
  printer.finish();
  if (!read.ok) {
    console.error(`jig dispatch capacity: ${read.failure.reason}`);
    return 1;
  }
  if (options.json) print(formatJson(read.value));
  else for (const line of capacityLines(read.value)) print(line);
  return 0;
}
