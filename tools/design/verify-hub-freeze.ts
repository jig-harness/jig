/**
 * The freeze gate checks the reviewed contract inputs and decisions against
 * their recorded digests, then runs the protocol, storage and parity checks.
 * Pass --write to refresh the digests or --check for freshness alone.
 */
import { join, resolve } from "node:path";
import { checkAuthority } from "../../design/hub-storage/check-authority.ts";
import { checkStorage } from "../../design/hub-storage/check.ts";
import { cli, strictOptions } from "../../lib/cli.ts";
import {
  checkFreezeInputs,
  requiredRegressionCaseProblems,
} from "./hub-freeze-checks.ts";
import {
  caseFileProblems,
  inventoryProblems,
  parseInputSet,
  readInputSet,
  REGENERATE,
  snapshotId,
  staleFields,
  writeDigests,
} from "./hub-freeze-inputs.ts";
import { verifyHubParity } from "./hub-parity/inventory.ts";
import { verifyHubProtocolDesign } from "./verify-hub-protocol.ts";

const USAGE =
  "usage: bun tools/design/verify-hub-freeze.ts [--root <dir>] [--write | --check]";

/** Check a: the three verifiers, run in this process against `root`. */
async function verifiers(root: string): Promise<string[]> {
  const protocol = verifyHubProtocolDesign(root).failures.map(
    (f) => `protocol: ${f}`,
  );
  const parity = verifyHubParity(root).map((p) => `parity: ${p}`);
  const storage: string[] = [];
  const log = console.log;
  console.log = () => undefined;
  try {
    await checkStorage(root);
    checkAuthority(root);
  } catch (error) {
    storage.push(`storage: ${(error as Error).message.split("\n")[0]}`);
  } finally {
    console.log = log;
  }
  return [...protocol, ...storage, ...parity];
}

/**
 * Every failure, reported as found: the input set's own checks run first
 * because they take milliseconds, then the three verifiers.
 */
export async function verifyHubFreeze(
  root: string,
  report?: (problem: string) => void,
): Promise<string[]> {
  const found: string[] = [];
  const add = (problems: string[]) => {
    for (const problem of problems) report?.(problem);
    found.push(...problems);
  };
  add(checkFreezeInputs(root, readInputSet(root)));
  add(await verifiers(root));
  return found;
}

function reportProblems(problems: string[]): number {
  for (const problem of problems) console.error(problem);
  return 1;
}

function write(root: string): number {
  const parsed = parseInputSet(root);
  if (parsed.error !== undefined)
    return reportProblems([`contract input set unreadable: ${parsed.error}`]);
  const { set } = parsed;
  const blocked = [
    ...inventoryProblems(root, set),
    ...caseFileProblems(root),
    ...requiredRegressionCaseProblems(root, set),
  ];
  if (blocked.length > 0) return reportProblems(blocked);
  const problems = writeDigests(root, set);
  if (problems.length > 0) return reportProblems(problems);
  console.log(`contract input set: ${snapshotId(root)}`);
  return 0;
}

function check(root: string): number {
  const parsed = parseInputSet(root);
  if (parsed.error !== undefined)
    return reportProblems([`contract input set unreadable: ${parsed.error}`]);
  const stale = staleFields(root, parsed.set);
  if (stale.length === 0) return 0;
  return reportProblems([
    ...stale.map((problem) => `stale: ${problem}`),
    `regenerate: ${REGENERATE}`,
  ]);
}

async function main(): Promise<number> {
  const { values } = strictOptions(
    {
      args: process.argv.slice(2),
      options: {
        root: { type: "string" },
        write: { type: "boolean" },
        check: { type: "boolean" },
      },
    },
    USAGE,
  );
  const root = resolve(values.root ?? join(import.meta.dir, "..", ".."));
  if (values.write) return write(root);
  return values.check ? check(root) : gate(root);
}

/** Run the whole gate, printing each failure as it is found. */
async function gate(root: string): Promise<number> {
  const problems = await verifyHubFreeze(root, (problem) =>
    console.error(`FAIL: ${problem}`),
  );
  if (problems.length > 0) {
    console.error(
      `hub contract freeze: BLOCKED (${problems.length} failure(s))`,
    );
    console.error(`refresh contract digests: ${REGENERATE}`);
    return 1;
  }
  const id = snapshotId(root);
  console.log(
    `hub contract freeze: OK — contract input set ${id} is reconciled`,
  );
  return 0;
}

if (import.meta.main) cli(main);
