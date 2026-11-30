/**
 * `jig dispatch sweeps [--days N] [--threshold N] [--json]`: what the timer
 * sweep still finds that nothing woke over the last week, and the sweep
 * interval that count supports (`lib/sweep-count.ts`). It reads this host's
 * receipts and launch records and changes nothing: a person lengthens the
 * interval in the machine file. Exit 1 when they did not read, saying why.
 */
import { currentMs } from "../shared/time.ts";
import {
  command,
  constant,
  message,
  object,
  option,
  optional,
  type ValueParser,
} from "../shared/vendor/optique.mjs";
import { stateRoot } from "./receipts.ts";
import {
  SWEEP_COUNT_DAYS,
  sweepCount,
  sweepCountLines,
  UNWOKEN_THRESHOLD,
} from "./lib/sweep-count.ts";

export interface SweepsOptions {
  days?: number;
  threshold?: number;
  json: boolean;
}

const wholeValue = (
  metavar: "DAYS" | "COUNT",
  min: number,
): ValueParser<"sync", number> => ({
  mode: "sync",
  metavar,
  placeholder: min,
  parse: (input) => {
    const value = Number(input);
    return /^[0-9]+$/.test(input) &&
      Number.isSafeInteger(value) &&
      value <= 100_000 &&
      value >= min
      ? { success: true, value }
      : {
          success: false,
          error: message`Expected a whole number of at least ${String(min)}, but got ${input}.`,
        };
  },
  format: (value) => String(value),
});

export const sweeps = command(
  "sweeps",
  object({
    action: constant("sweeps"),
    days: optional(
      option("--days", wholeValue("DAYS", 1), {
        description: message`The days the count covers, ending now. Default: 7.`,
      }),
    ),
    threshold: optional(
      option("--threshold", wholeValue("COUNT", 0), {
        description: message`The most launches nothing woke over the days that still support the longer interval. Default: 7, one a day.`,
      }),
    ),
    json: option("--json", { description: message`Print the count as JSON.` }),
  }),
  {
    brief: message`Count the launches the sweep started that no wake, probe or local loop had brought, and the sweep interval that count supports.`,
    description: message`Reads this host's tick receipts and launch records over the last week: the ticks by what started them, the launches a sweep started, the ones among them that nothing had woken (no tick a wake, a probe or the local loop started read the repository after the change and before the sweep), and the interval that count supports: 15 minutes at or under the threshold, the default 5 above it, nothing while the receipts cover less than the week. It changes nothing; a person changes the machine file's interval.`,
  },
);

/** Print the count; the exit code. */
export function sweepsMain(
  options: SweepsOptions,
  root = stateRoot(),
  print: (line: string) => void = console.log,
  nowMs = currentMs(),
): number {
  const read = sweepCount(
    root,
    nowMs,
    options.days ?? SWEEP_COUNT_DAYS,
    options.threshold ?? UNWOKEN_THRESHOLD,
  );
  if (!read.ok) {
    console.error(`jig dispatch sweeps: ${read.failure.reason}`);
    return 1;
  }
  const count = read.value;
  if (options.json) print(JSON.stringify(count));
  else for (const line of sweepCountLines(count)) print(line);
  return 0;
}
