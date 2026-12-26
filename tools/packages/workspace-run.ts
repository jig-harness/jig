// Scope: running the workspace in a directory and judging what it left, for
// the tests that build real packages: the same steps the command takes (clear
// the evidence, run the pinned Turborepo, read the evidence back, reconcile),
// without the base comparison, so a test can edit between the steps.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../../lib/findings.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { byCodeUnit } from "../../plugin/shared/code-unit-order.ts";
import { artifactFiles } from "./build-package.ts";
import { readSnapshot, TURBO_JSON } from "./boundaries.ts";
import {
  artifactDigest,
  clearEvidence,
  type Evidence,
  listPackages,
  packageDigests,
  readEvidence,
} from "./evidence.ts";
import { runRooted } from "./child.ts";
import { worktreeSource } from "./git-source.ts";
import { reconcile } from "./reconcile.ts";
import type { EvidenceKey } from "./select.ts";
import {
  plannedTasks,
  type RunResult,
  runTasks,
  turboCommand,
  turboEnv,
} from "./turbo.ts";

/** Run the tasks for `packages` (all when undefined) from clear evidence. */
export async function runFresh(
  root: string,
  packages?: string[],
): Promise<RunResult> {
  clearEvidence(root);
  return runTasks(root, packages, { quiet: true });
}

/** `runFresh`, which fails with turbo's output unless every task passed. */
export async function runPassing(
  root: string,
  packages?: string[],
): Promise<RunResult> {
  const ran = await runFresh(root, packages);
  expectSpawnExit(
    { exitCode: ran.status, stdout: ran.output, stderr: null },
    0,
    `turbo in ${root}`,
  );
  return ran;
}

/** Builds every package and runs no other task: what another copy of the same
 * sources is compared with takes an eighth of a whole run. */
export async function buildArtifacts(root: string): Promise<void> {
  const ran = await runRooted(
    [...turboCommand(root), "run", "build", `--root-turbo-json=${TURBO_JSON}`],
    { cwd: root, env: turboEnv() },
  );
  expectSpawnExit({ ...ran, exitCode: ran.code }, 0, `turbo in ${root}`);
}

/** The tasks of this name that a run restored from the cache. */
export const restored = (ran: RunResult, task: string): string[] =>
  Object.entries(ran.cache)
    .filter(([id, status]) => id.endsWith(`#${task}`) && status === "HIT")
    .map(([id]) => id)
    .toSorted(byCodeUnit);

/** The packages that build an artifact. The protocol reaches each of them. */
export const CONSUMERS = [
  "harness",
  "hub",
  "app",
  "dispatcher",
  "front",
  "integration",
].map((name) => `@jig/${name}`);

/** Every evidence task the packages define. */
export function allRequired(root: string): EvidenceKey[] {
  return listPackages(root).flatMap((p) =>
    p.tasks.map((task) => ({ package: p.name, task })),
  );
}

/** The evidence on disk, by `package#task`. */
export function evidenceById(root: string): Record<string, Evidence> {
  return Object.fromEntries(
    readEvidence(root).evidence.map((e) => [`${e.package}#${e.task}`, e]),
  );
}

/** Reconcile what is on disk against `required` (every task by default), from the same filtered plan. */
export async function reconcileDisk(
  root: string,
  required: EvidenceKey[] = allRequired(root),
  packagesFilter?: string[],
): Promise<Finding[]> {
  const packages = listPackages(root);
  const found = readEvidence(root);
  return reconcile({
    required,
    selected: await plannedTasks(root, packagesFilter),
    evidence: found.evidence,
    unreadable: found.unreadable,
    ...packageDigests(root, packages),
    candidate: readSnapshot(worktreeSource(root)),
  });
}

/** The files of each consumer's artifact, by package then file. */
export function artifactBytes(
  root: string,
): Record<string, Record<string, string>> {
  return Object.fromEntries(
    listPackages(root)
      .filter((p) => p.tasks.includes("build"))
      .map((p) => [
        p.name,
        Object.fromEntries(
          artifactFiles(p.dir).map((f) => [
            f,
            readFileSync(join(root, p.dir, "dist", f), "base64"),
          ]),
        ),
      ]),
  );
}

/** The digest of each consumer's artifact. */
export function artifactDigests(root: string): Record<string, string> {
  return Object.fromEntries(
    listPackages(root)
      .filter((p) => p.tasks.includes("build"))
      .map((p) => [p.name, artifactDigest(join(root, p.dir, "dist"))]),
  );
}
