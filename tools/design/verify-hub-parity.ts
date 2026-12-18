/**
 * Check the hosted hub's parity record: every workflow the plugin in this
 * tree supports maps to a passing reproducible case or an explicit design
 * retirement, and every required review condition is shown by a passing
 * review case (design/hub-parity/README.md).
 *
 * `--timings` also prints each scenario's wall time, slowest first.
 */
import { resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { verifyHubParity } from "./hub-parity/inventory.ts";
import type { Timing } from "./hub-parity/timing.ts";

const USAGE = "usage: bun tools/design/verify-hub-parity.ts [--timings]";

function printTimings(timings: Timing[]): void {
  for (const { scenario, ms } of timings.sort((a, b) => b.ms - a.ms))
    console.log(`${ms.toFixed(2).padStart(8)} ms  ${scenario}`);
}

function main(): number {
  const { values } = strictOptions(
    { args: process.argv.slice(2), options: { timings: { type: "boolean" } } },
    USAGE,
  );
  const root = resolve(import.meta.dir, "..", "..");
  const timings: Timing[] = [];
  const problems = verifyHubParity(root, undefined, timings);
  for (const problem of problems) console.error(problem);
  if (values.timings) printTimings(timings);
  if (problems.length > 0) return 1;
  console.log(
    "hub parity: every supported workflow maps to a passing case or a retirement, and every required review condition to a passing review case",
  );
  return 0;
}

if (import.meta.main) cli(main);
