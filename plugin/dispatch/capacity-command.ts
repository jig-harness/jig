/**
 * `jig dispatch capacity [--days N] [--ai-review-db PATH]... [--json]`: what
 * this host's dispatch accounts, stages and models spent over the window,
 * as the `capacity-snapshot/v1` report (`lib/capacity-collect.ts`). It reads
 * and changes nothing, and sends nothing off the machine. Exit 1 when its
 * inputs did not read, saying why; 2 for a command line it cannot act on.
 */
import { pathValue } from "../shared/command-line.ts";
import {
  command,
  constant,
  message,
  multiple,
  object,
  option,
  optional,
  type ValueParser,
} from "../shared/vendor/optique.mjs";
import { capacityLines } from "./lib/capacity-lines.ts";
import { unreadPrinter } from "./lib/capacity-unread.ts";
import {
  CAPACITY_DAYS,
  type CapacityOptions,
  collectCapacity,
} from "./lib/capacity-collect.ts";

export interface CapacityCommandOptions {
  days?: number;
  reviewDatabases: readonly string[];
  json: boolean;
}

const daysValue: ValueParser<"sync", number> = {
  mode: "sync",
  metavar: "DAYS",
  placeholder: CAPACITY_DAYS,
  parse: (input) => {
    const value = Number(input);
    return /^[0-9]+$/.test(input) &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= 366
      ? { success: true, value }
      : {
          success: false,
          error: message`Expected a whole number of days from 1 to 366, but got ${input}.`,
        };
  },
  format: (value) => String(value),
};

export const capacity = command(
  "capacity",
  object({
    action: constant("capacity"),
    days: optional(
      option("--days", daysValue, {
        description: message`The days the report covers, ending now. Default: ${String(CAPACITY_DAYS)}.`,
      }),
    ),
    reviewDatabases: multiple(
      option("--ai-review-db", pathValue, {
        description: message`A reviewer's review-usage export (a SQLite file in Jig's jig-review-usage schema) to join as the ai-review stage; repeat it for more.`,
      }),
    ),
    json: option("--json", {
      description: message`Print the capacity-snapshot/v1 report as JSON.`,
    }),
  }),
  {
    brief: message`Report how this host's dispatch accounts, stages and models spent tokens and agent-hours over the last days.`,
    description: message`Reads this host's dispatch state, tick receipts, machine file, account walls and its accounts' session files, read-only and without any network call, and reports per account (launches, agent-hours a day, the share of ticks at the safety ceiling, walled or weighted 0, startup faults, the quota its program last recorded), per stage (tokens uncached, cache-written, cache-read, output and reasoning, cache hit and models), the launches each pickup brings downstream, how many launches ran at once, and waste findings.`,
  },
);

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
  if (options.json) print(JSON.stringify(read.value, null, 2));
  else for (const line of capacityLines(read.value)) print(line);
  return 0;
}
