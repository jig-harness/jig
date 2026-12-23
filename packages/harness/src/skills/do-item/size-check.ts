#!/usr/bin/env bun
/**
 * Say, before any code is written, when an issue's size maps to an expected
 * changed-line range over `pull_requests.size_budget`, using
 * `pull_requests.size_ranges` (drawn from the repository's merged
 * history).
 *
 * Usage:
 *     jig skill do-item size-check --size <size> [--type <type>] [--json]
 *
 * Exit codes: 0 checked (a warning may be printed); 1 the configuration
 * could not be read; 2 usage. The plan-time refusal in `pr-plan open`
 * stays the backstop when the actual change is measured.
 */
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { parseArgs } from "../../../../../plugin/shared/pickup/cli.ts";
import {
  type PrPolicy,
  prPolicy,
} from "../../../../../plugin/shared/drive/pr-policy.ts";
import {
  expectedRange,
  sizeBudgetFit,
  sizeBudgetWarning,
} from "../../../../../plugin/shared/drive/size-budget.ts";

const USAGE =
  "usage: jig skill do-item size-check --size <size> [--type <type>] [--json]";

function checkSize(
  size: string,
  budget: number | null,
  ranges: Parameters<typeof expectedRange>[0],
): {
  size: string;
  range: { size: string; min: number; max: number } | null;
  budget: number | null;
  fit: "fits" | "may-exceed" | "over" | null;
  warning: string | null;
} {
  const checked = sizeBudgetFit(ranges, size, budget);
  return {
    size,
    range: expectedRange(ranges, size),
    budget,
    fit: checked?.fit ?? null,
    warning: sizeBudgetWarning(ranges, size, budget),
  };
}

export function sizeCheckMain(argv: string[]): number {
  const parsed = parseArgs(argv, {
    flags: ["json"],
    values: ["size", "type"],
    noPositional: true,
    usage: USAGE,
  });
  if (!parsed.ok) {
    console.error(parsed.message);
    return 2;
  }
  const size = parsed.args.values.get("size");
  if (size === undefined || size.trim() === "") {
    console.error(`--size needs an issue size\n${USAGE}`);
    return 2;
  }
  let policy: PrPolicy;
  try {
    policy = prPolicy();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const result = checkSize(size.trim(), policy.sizeBudget, policy.sizeRanges);
  if (parsed.args.flags.has("json")) {
    console.log(formatJson(result));
    return 0;
  }
  if (result.warning !== null) console.log(`warning: ${result.warning}`);
  else if (result.range === null)
    console.log(
      `size ${result.size}: no expected range is declared in pull_requests.size_ranges`,
    );
  else
    console.log(
      `size ${result.size}: expected ${result.range.min}–${result.range.max} changed lines${result.budget === null ? " (no pull_requests.size_budget)" : ` of ${result.budget}`}`,
    );
  return 0;
}

if (import.meta.main) process.exitCode = sizeCheckMain(process.argv.slice(2));
