#!/usr/bin/env bun
/**
 * Print the whole seconds left to a deadline, rounded up: the check a pass's
 * deadline line names (`shared/session-deadline.ts`). Zero or less means the
 * deadline has passed, so a part of a second still left prints 1. It compares
 * two instants, so no time zone or local date plays a part.
 *
 * Usage:
 *   time-left.ts <deadline in epoch milliseconds>
 *
 * Exit codes: 0 printed, whatever is left; 2 usage.
 */
import {
  fail,
  isSafeDigits,
  runMain,
} from "../../../../../plugin/shared/cli.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";

const USAGE = "usage: time-left.ts <deadline in epoch milliseconds>";

export async function main(args: readonly string[]): Promise<number> {
  const [deadline = "", ...rest] = args;
  if (!isSafeDigits(deadline) || rest.length > 0) return fail(2, USAGE);
  // `+ 0`: the part of a second after the deadline rounds up to -0.
  console.log(Math.ceil((Number(deadline) - currentMs()) / 1000) + 0);
  return 0;
}

if (import.meta.main)
  runMain("time-left.ts", () => main(process.argv.slice(2)));
