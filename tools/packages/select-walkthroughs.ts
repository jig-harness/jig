#!/usr/bin/env bun
// Scope: selects which PostgreSQL package shard test files a change reaches,
// reusing selectEvidence()'s union-across-revisions package graph and
// PACKAGE_SHARDS from ci-shards-manifest.ts. Fails closed to every file
// whenever scope is uncertain, `--all` is requested, an unknown workspace
// package is selected, or a manifest file is unclassified.
//
// Usage:
//   bun tools/packages/select-walkthroughs.ts plan [--base <ref>] [--all]
import { resolveBaseRef } from "../../lib/base-ref.ts";
import { cli, strictOptions } from "../../lib/cli.ts";
import { couldNotCheck } from "../../lib/findings.ts";
import { readSnapshot, type Snapshot } from "./boundaries.ts";
import { PACKAGE_SHARDS, type ShardPhase } from "./ci-shards-manifest.ts";
import {
  type Change,
  changesSince,
  headCommit,
  mergeBase,
  revisionSource,
  worktreeSource,
} from "./git-source.ts";
import { type Selection, selectEvidence } from "./select.ts";

const USAGE =
  "usage: bun tools/packages/select-walkthroughs.ts plan [--base <ref>] [--all]";

export const KNOWN_PACKAGES: readonly string[] = [
  "@jig/app",
  "@jig/dispatcher",
  "@jig/front",
  "@jig/harness",
  "@jig/hub",
  "@jig/integration",
  "@jig/protocol",
];

const KNOWN_SET = new Set(KNOWN_PACKAGES);

/** Workspace packages exercised by each PostgreSQL test file in PACKAGE_SHARDS. */
export const FILE_PACKAGES: Readonly<Record<string, readonly string[]>> = {
  "tools/packages/first-run.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/dispatcher",
    "@jig/harness",
  ],
  "tools/packages/repair-rounds.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/dispatcher",
    "@jig/harness",
  ],
  "tools/packages/first-run-owners.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/dispatcher",
    "@jig/harness",
  ],
  "tools/packages/repair-base.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/dispatcher",
    "@jig/harness",
  ],
  "tools/packages/hub-program.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/app",
    "@jig/dispatcher",
  ],
  "tools/packages/hub-sources-program.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/dispatcher",
    "@jig/harness",
  ],
  "tools/packages/hub-connector-program.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/dispatcher",
    "@jig/integration",
  ],
  "tools/packages/hub-dispatch-program.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/dispatcher",
  ],
  "tools/packages/hub-restore-bindings.test.ts": ["@jig/hub", "@jig/protocol"],
  "tools/packages/after-merge.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/dispatcher",
    "@jig/harness",
  ],
  "tools/packages/hub-merge-readiness.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/dispatcher",
  ],
  "tools/packages/hub-retry.test.ts": [
    "@jig/hub",
    "@jig/protocol",
    "@jig/dispatcher",
  ],
  "tools/packages/recovery-log/postgres-checkpoint.test.ts": [
    "@jig/hub",
    "@jig/protocol",
  ],
  "tools/packages/recovery-log/hub-start.test.ts": [
    "@jig/hub",
    "@jig/protocol",
  ],
};

export interface WalkthroughPlan {
  readonly all: boolean;
  readonly reasons: readonly string[];
  readonly packages: readonly string[];
  readonly files: readonly string[];
}

function allManifestFiles(): string[] {
  return PACKAGE_SHARDS.flatMap((shard) =>
    shard.phases.flatMap((phase) => [...phase.files]),
  );
}

function allPlan(
  reasons: readonly string[],
  packages: readonly string[],
): WalkthroughPlan {
  return {
    all: true,
    reasons,
    packages,
    files: allManifestFiles(),
  };
}

/** Selects which PostgreSQL shard test files a package selection reaches. */
export function selectWalkthroughs(selection: Selection): WalkthroughPlan {
  if (selection.all) return allPlan(selection.reasons, selection.packages);
  const unknown = selection.packages.filter((pkg) => !KNOWN_SET.has(pkg));
  if (unknown.length > 0)
    return allPlan(
      [`unknown workspace package(s): ${unknown.join(", ")}`],
      selection.packages,
    );
  const manifestFiles = allManifestFiles();
  const unclassified = manifestFiles.filter(
    (file) => FILE_PACKAGES[file] === undefined,
  );
  if (unclassified.length > 0)
    return allPlan(
      [`unclassified PostgreSQL test file(s): ${unclassified.join(", ")}`],
      selection.packages,
    );
  const touched = new Set(selection.packages);
  const files = manifestFiles.filter((file) =>
    (FILE_PACKAGES[file] ?? []).some((pkg) => touched.has(pkg)),
  );
  return {
    all: false,
    reasons: [],
    packages: selection.packages,
    files,
  };
}

/** Narrows one shard phase to the files selected by `plan`, or undefined if none apply. */
export function narrowPhaseForSelection(
  phase: ShardPhase,
  plan: WalkthroughPlan,
): ShardPhase | undefined {
  if (plan.all) return phase;
  const allowed = new Set(plan.files);
  const files = phase.files.filter((file) => allowed.has(file));
  if (files.length === 0) return undefined;
  if (!phase.requiredCases) return { ...phase, files };
  const requiredCases: Record<string, readonly string[]> = {};
  for (const file of files) {
    const cases = phase.requiredCases[file];
    if (cases !== undefined) requiredCases[file] = cases;
  }
  return { ...phase, files, requiredCases };
}

function readOrNote<T>(
  reasons: string[],
  label: string,
  load: () => T,
): T | undefined {
  try {
    return load();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    reasons.push(`${label}: ${detail}`);
    return undefined;
  }
}

function readComparison(
  root: string,
  baseRef: string,
  reasons: string[],
): { base: Snapshot | undefined; changes: Change[] | undefined } {
  const head = readOrNote(reasons, "HEAD could not be resolved", () =>
    headCommit(root),
  );
  const ancestor = readOrNote(
    reasons,
    `the merge base with ${baseRef} could not be found`,
    () => mergeBase(root, baseRef),
  );
  if (!ancestor) {
    if (reasons.length === 0)
      reasons.push(`no common ancestor with ${baseRef}`);
    return { base: undefined, changes: undefined };
  }
  const base = readOrNote(
    reasons,
    `the base revision (${baseRef}) could not be read`,
    () => readSnapshot(revisionSource(root, ancestor)),
  );
  if (head === ancestor) {
    reasons.push("HEAD equals merge base");
    return { base, changes: undefined };
  }
  const changes = readOrNote(
    reasons,
    "the changed files could not be listed",
    () => changesSince(root, ancestor),
  );
  return { base, changes };
}

/** Computes the walkthrough plan for `root` against `options.base` (or `--all`). */
export function planWalkthroughsForRepo(
  root: string,
  options: { base?: string | undefined; all?: boolean | undefined },
): WalkthroughPlan | undefined {
  const reasons: string[] = [];
  const candidate = readOrNote(reasons, "the candidate could not be read", () =>
    readSnapshot(worktreeSource(root)),
  );
  if (!candidate) return undefined;
  if (options.all)
    return allPlan(
      ["--all requested"],
      candidate.packages.map((p) => p.name),
    );
  const baseRef = options.base ?? resolveBaseRef(root);
  const { base, changes } = readComparison(root, baseRef, reasons);
  return selectWalkthroughs(
    selectEvidence({ base, candidate, changes, unavailable: reasons }),
  );
}

function runPlanCli(args: readonly string[]): number {
  const { values } = strictOptions(
    {
      args: [...args],
      options: {
        base: { type: "string" },
        all: { type: "boolean", default: false },
      },
    },
    USAGE,
  );
  const plan = planWalkthroughsForRepo(process.cwd(), {
    base: values.base,
    all: values.all,
  });
  if (!plan)
    return couldNotCheck(
      "tools/packages/select-walkthroughs.ts",
      "could not read candidate packages snapshot",
    );
  console.log(JSON.stringify(plan, null, 2));
  return 0;
}

if (import.meta.main)
  cli(() => {
    const [sub, ...rest] = process.argv.slice(2);
    if (sub === "plan") return runPlanCli(rest);
    console.error(USAGE);
    return 2;
  });
