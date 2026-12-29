/**
 * `jig dispatch sweeps [--days N] [--threshold N] [--json]`: what the timer
 * sweep still finds that nothing woke over the last week, and the sweep
 * interval that count supports (`lib/sweep-count.ts`). It reads this host's
 * receipts and launch records and changes nothing: a person lengthens the
 * interval in the machine file. Exit 1 when they did not read, saying why.
 */
import { currentMs } from "../shared/time.ts";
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
