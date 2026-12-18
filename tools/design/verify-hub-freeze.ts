/**
 * The contract freeze gate: shared contracts may be generated only from a
 * reconciled, versioned contract input set
 * (design/hub-protocol/contract-inputs.json). It passes only when the
 * protocol, storage and parity verifiers pass and every check in
 * hub-freeze-checks.ts holds; otherwise it lists each failure and exits 1.
 *
 * `--root <dir>` checks another tree (tests point it at a copy).
 * `--write` recomputes the input set's digests and regressions and bumps
 * its version when the aggregate digest changes; it never edits a decision.
 * `--check` fails only when those derived fields are stale.
 */
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkAuthority } from "../../design/hub-storage/check-authority.ts";
import { checkStorage } from "../../design/hub-storage/check.ts";
import { cli, strictOptions } from "../../lib/cli.ts";
import {
  checkFreezeInputs,
  requiredRegressionCaseProblems,
} from "./hub-freeze-checks.ts";
import {
  baseInputSet,
  caseFileProblems,
  INPUT_SET,
  inventoryProblems,
  type InputSet,
  parseInputSet,
  readInputSet,
  refreshed,
  staleFields,
  versionProblems,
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

/** Format the written set like the rest of the tree, when Biome is installed. */
function format(path: string): boolean {
  const biome = join(
    import.meta.dir,
    "..",
    "..",
    "node_modules",
    ".bin",
    "biome",
  );
  if (!existsSync(biome)) return true;
  const run = Bun.spawnSync([biome, "format", "--write", path], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode === 0) return true;
  console.error(`biome format failed: ${run.stderr.toString().slice(-2000)}`);
  return false;
}

/** The set to refresh, or why `--write` must refuse; a stand-in never replaces it. */
function writable(root: string): InputSet | string[] {
  const parsed = parseInputSet(root);
  if (parsed.error !== undefined)
    return [`contract input set unreadable: ${parsed.error}`];
  const blocked = [
    ...inventoryProblems(root, parsed.set),
    ...caseFileProblems(root),
    ...requiredRegressionCaseProblems(root, parsed.set),
  ];
  return blocked.length > 0 ? blocked : parsed.set;
}

function reportProblems(problems: string[]): number {
  for (const problem of problems) console.error(problem);
  return 1;
}

function atomicWrite(path: string, content: string): boolean {
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}.json`;
  writeFileSync(temp, content);
  try {
    if (!format(temp)) {
      rmSync(temp, { force: true });
      return false;
    }
    renameSync(temp, path);
    return true;
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Write the refreshed set atomically, after formatting succeeds. */
function write(root: string): number {
  const set = writable(root);
  if (Array.isArray(set)) return reportProblems(set);
  const base = baseInputSet(root);
  if (typeof base === "string") return reportProblems([base]);
  const next = refreshed(root, set, base);
  const path = join(root, INPUT_SET);
  if (!atomicWrite(path, `${JSON.stringify(next, null, 2)}\n`)) return 1;
  console.log(
    `contract input set: version ${next.version} (${next.aggregateDigest})`,
  );
  return 0;
}

/** Fail when the input set's derived fields no longer match the files. */
function check(root: string): number {
  const set = readInputSet(root);
  const stale = [
    ...staleFields(root, set),
    ...versionProblems(set, baseInputSet(root)),
  ];
  for (const problem of stale) console.error(`stale: ${problem}`);
  if (stale.length === 0) return 0;
  console.error(`regenerate: bun tools/design/verify-hub-freeze.ts --write`);
  return 1;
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
    return 1;
  }
  const { version } = readInputSet(root);
  console.log(
    `hub contract freeze: OK — contract input set version ${version} is reconciled`,
  );
  return 0;
}

if (import.meta.main) cli(main);
