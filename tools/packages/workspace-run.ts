// Scope: running the workspace in a directory and judging what it left, for
// the tests that build real packages: the same steps the command takes (clear
// the evidence, run the pinned Turborepo, read the evidence back, reconcile),
// without the base comparison, so a test can edit between the steps.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../../lib/findings.ts";
import { readSnapshot } from "./boundaries.ts";
import {
  artifactDigest,
  clearEvidence,
  type Evidence,
  inputDigest,
  listPackages,
  readEvidence,
} from "./evidence.ts";
import { worktreeSource } from "./git-source.ts";
import { reconcile } from "./reconcile.ts";
import type { EvidenceKey } from "./select.ts";
import { plannedTasks, type RunResult, runTasks } from "./turbo.ts";

/** Run the tasks for `packages` (all when undefined) from clear evidence. */
export function runFresh(root: string, packages?: string[]): RunResult {
  clearEvidence(root);
  return runTasks(root, packages, { quiet: true });
}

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

/** Reconcile what is on disk against `required` (every task by default). */
export function reconcileDisk(
  root: string,
  required: EvidenceKey[] = allRequired(root),
): Finding[] {
  const packages = listPackages(root);
  const found = readEvidence(root);
  return reconcile({
    required,
    selected: plannedTasks(root, undefined),
    evidence: found.evidence,
    unreadable: found.unreadable,
    digests: Object.fromEntries(
      packages.map((p) => [p.name, inputDigest(root, p.name, packages)]),
    ),
    outputDigests: Object.fromEntries(
      packages.map((p) => [
        p.name,
        existsSync(join(root, p.dir, "dist"))
          ? artifactDigest(join(root, p.dir, "dist"))
          : undefined,
      ]),
    ),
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
          ["main.js", "package.json"].map((f) => [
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
