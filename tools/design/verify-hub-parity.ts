/**
 * Check the hosted hub's workflow parity record: every workflow the plugin
 * in this tree supports maps to a passing reproducible case or an explicit
 * design retirement (design/hub-parity/README.md).
 */
import { resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { verifyHubParity } from "./hub-parity/inventory.ts";

function main(): number {
  const problems = verifyHubParity(resolve(import.meta.dir, "..", ".."));
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) return 1;
  console.log(
    "hub parity: every supported workflow maps to a passing case or a retirement",
  );
  return 0;
}

if (import.meta.main) cli(main);
