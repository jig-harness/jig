/**
 * Shared fixture for the drive-pr state-label test files: a fixture in a tree
 * of its own whose pull request carries `labels`, and a drive built on it.
 *
 * Every case in these files spawns a real driver, and each one runs a whole
 * converged gate, a label write and the CI watch that follows it, through
 * real git and stub-forge subprocesses. The suite's 30s per-test default is a
 * machine-speed assumption these cases cannot make: an idle laptop takes 12s
 * for one, and a shared runner executing four of this suite's files at once
 * takes a case past 30s, where bun kills it mid-drive. This is the end-to-end
 * budget the suite's other driver cases declare.
 */
import { join } from "node:path";
import {
  binDir,
  type Fixture,
  makeScratchRepo,
  writeFixture,
} from "./drive-pr-harness.ts";
import { runDriveIn } from "./drive-loop-harness.ts";
import { labelForge } from "./state-labels-forge.ts";

export const LEDGER_ON = { DRIVE_PR_LEDGER: "on" };
let seq = 0;

/** A fixture in a tree of its own, its pull request carrying `labels`. */
export function labelled(f: Fixture, labels: string[]) {
  const tree = makeScratchRepo(`state-labels-${++seq}`);
  const { dir, stateDir } = writeFixture(
    { reviewedSha: tree.head, head: tree.head, ...f },
    tree.dir,
  );
  const forge = labelForge(dir, join(binDir, "gh"), labels, tree.head);
  return { dir, stateDir, tree: tree.dir, ...forge };
}

export async function drive(
  run: ReturnType<typeof labelled>,
  pass: string[],
  flags: string[] = [],
  env: Record<string, string> = LEDGER_ON,
) {
  return runDriveIn(
    run.dir,
    run.stateDir,
    ["--no-head-sync", ...flags, "--", ...pass],
    run.tree,
    { env, extraBinDir: run.bin },
  );
}
