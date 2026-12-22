#!/usr/bin/env bun
// Scope: the package-boundary check behind `bun run packages` and the heavy
// stage of `bun run gates`. It reads the boundary map, the packages and the
// change-area catalog at the base (the merge base with the pull request's
// base, `origin/main` by default) and at the working tree, selects the
// evidence the change owes (everything when
// the scope is uncertain), clears old evidence, runs the pinned Turborepo
// for the selected packages, and reconciles required, selected and completed
// evidence. Exit 0 when it passes, 1 on a violation, 2 when it could not
// check (a missing tool or an unreadable configuration).
//
// Usage: bun tools/packages/check.ts [--base <ref>] [--all]
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveBaseRef } from "../../lib/base-ref.ts";
import { cli, strictOptions } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { writeWorkingArtifact } from "../plugin/artifact.ts";
import { pluginArtifactImportProblems } from "./artifact-check.ts";
import { currentMs } from "../../plugin/shared/time.ts";
import {
  couldNotCheck,
  type Finding,
  reportFindings,
} from "../../lib/findings.ts";
import {
  MAP_PATH,
  readSnapshot,
  type Snapshot,
  TURBO_JSON,
} from "./boundaries.ts";
import {
  bundledSourceProblems,
  cachePolicyProblems,
  isCacheDir,
  isRealDirectory,
  packageTurboProblems,
  rootWorkspaceProblems,
} from "./cache-policy.ts";
import {
  clearEvidence,
  listPackages,
  packageDigests,
  readEvidence,
} from "./evidence.ts";
import {
  type Change,
  changesSince,
  headCommit,
  mergeBase,
  revisionSource,
  worktreeSource,
} from "./git-source.ts";
import { reconcile } from "./reconcile.ts";
import {
  type EvidenceKey,
  keyId,
  type Selection,
  selectEvidence,
} from "./select.ts";
import {
  plannedTasks,
  runTasks,
  type TaskExecution,
  turboCommand,
} from "./turbo.ts";
import {
  AUDIT_RESULTS_ENV,
  recordPackageFailures,
  turboFailedFinding,
} from "./audit-record.ts";

const USAGE = "usage: bun tools/packages/check.ts [--base <ref>] [--all]";
const NAME = "tools/packages/check.ts";

function attempt<T>(
  read: () => T,
  why: string,
  reasons: string[],
): T | undefined {
  try {
    return read();
  } catch (error) {
    reasons.push(
      `${why}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/** What the check reads before it selects: the two revisions and the changes between them. */
interface Scope {
  candidate: Snapshot | undefined;
  base: Snapshot | undefined;
  changes: Change[] | undefined;
  reasons: string[];
  /** Why obligations could not be compared with a base; unset when they could, or the base predates the map. */
  uncompared?: string;
}

/** Whether the run is under CI, where an uncompared run is not a pass. */
export function inCi(env: Record<string, string | undefined>): boolean {
  return env.CI === "1" || env.CI === "true";
}

/**
 * The exit status the base comparison allows once the run is otherwise clean:
 * 2 under CI when obligations could not be compared, else 0 with a note.
 */
export function comparisonStatus(
  uncompared: string | undefined,
  env: Record<string, string | undefined>,
): number {
  if (uncompared === undefined) return 0;
  if (inCi(env))
    return couldNotCheck(NAME, `not compared with a base: ${uncompared}`);
  console.log(
    `packages: not compared with a base (${uncompared}); removed obligations were not checked`,
  );
  return 0;
}

function readScope(
  root: string,
  options: { base?: string; all?: boolean },
  env: Record<string, string | undefined>,
): Scope {
  const reasons: string[] = [];
  const candidate = attempt(
    () => readSnapshot(worktreeSource(root)),
    "the candidate is unreadable",
    reasons,
  );
  if (options.all) reasons.push("--all was given");
  const ref = options.base ?? resolveBaseRef(root, env);
  let mb: string | undefined;
  try {
    mb = mergeBase(root, ref);
  } catch (error) {
    const why = `the merge base with ${ref} cannot be found: ${error instanceof Error ? error.message : String(error)}`;
    return noBase(candidate, reasons, why);
  }
  if (!mb) return noBase(candidate, reasons, `no merge base with ${ref}`);
  if (inCi(env) && attempt(() => headCommit(root), "HEAD", reasons) === mb)
    reasons.push(
      "HEAD is the merge base, so there is no change to compare; running everything",
    );
  const base = readBase(root, mb, reasons);
  return {
    candidate,
    base: base.snapshot,
    changes: attempt(
      () => changesSince(root, mb),
      "the changed files cannot be listed",
      reasons,
    ),
    reasons,
    ...(base.uncompared === undefined ? {} : { uncompared: base.uncompared }),
  };
}

function noBase(
  candidate: Snapshot | undefined,
  reasons: string[],
  why: string,
): Scope {
  reasons.push(why);
  return {
    candidate,
    base: undefined,
    changes: undefined,
    reasons,
    uncompared: why,
  };
}

/** The base snapshot; a base from before the boundary map is not an error. */
function readBase(
  root: string,
  mb: string,
  reasons: string[],
): { snapshot: Snapshot | undefined; uncompared?: string } {
  const source = revisionSource(root, mb);
  let files: string[];
  try {
    files = source.files();
  } catch (error) {
    const why = `the base is unreadable: ${error instanceof Error ? error.message : String(error)}`;
    reasons.push(why);
    return { snapshot: undefined, uncompared: why };
  }
  if (!files.includes(MAP_PATH)) {
    reasons.push(`the base revision predates ${MAP_PATH}`);
    return { snapshot: undefined };
  }
  const snapshot = attempt(
    () => readSnapshot(source),
    "the base is unreadable",
    reasons,
  );
  return snapshot
    ? { snapshot }
    : { snapshot, uncompared: "the base is unreadable" };
}

function describeSelection(selection: Selection): string {
  if (selection.all)
    return `packages: running everything (${selection.reasons.join("; ")})`;
  return selection.packages.length
    ? `packages: selected ${selection.packages.join(", ")}`
    : "packages: no package is affected";
}

/** Append the package summary to the step summary file; a report that cannot be written only warns. */
export function writeSummary(path: string, text: string): void {
  try {
    appendFileSync(path, text);
  } catch (error) {
    console.warn(
      `packages: the step summary cannot be written: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** What a run of the selected tasks did. */
interface Ran {
  /** The tasks turbo planned. */
  selected: EvidenceKey[];
  /** Turbo's exit status. */
  status: number;
  /** What each task that ran did, when turbo's run summary was asked for and read. */
  executions?: TaskExecution[];
  /** The task ids each planned task depends on, by task id. */
  dependencies: Record<string, string[]>;
}

/** Run the selected packages' tasks; the tasks turbo planned and its exit status. */
async function runSelected(
  root: string,
  selection: Selection,
  env: Record<string, string | undefined>,
): Promise<Ran> {
  if (!selection.all && !selection.packages.length)
    return { selected: [], status: 0, dependencies: {} };
  const filter = selection.all ? undefined : selection.packages;
  const planned = await plannedTasks(root, filter);
  const selected: EvidenceKey[] = planned.map(({ package: p, task }) => ({
    package: p,
    task,
  }));
  // The run summary is only read for a run that records its failures.
  const { status, cache, executions } = await runTasks(root, filter, {
    summarize: Boolean(env[AUDIT_RESULTS_ENV]?.trim()),
  });
  const statuses = Object.values(cache);
  const hits = statuses.filter((s) => s === "HIT").length;
  const misses = statuses.filter((s) => s === "MISS").length;
  const bypasses = statuses.filter((s) => s === "BYPASS").length;
  console.log(
    `packages: turbo exited ${status}; ${hits} task(s) restored from the cache (${misses} miss, ${bypasses} bypass)`,
  );
  if (env.GITHUB_STEP_SUMMARY)
    writeSummary(
      env.GITHUB_STEP_SUMMARY,
      `### Packages Turborepo cache\n\n- Hits: ${hits}\n- Misses: ${misses}\n- Bypasses (uncached tasks): ${bypasses}\n`,
    );
  return {
    selected,
    status,
    ...(executions ? { executions } : {}),
    dependencies: Object.fromEntries(
      planned.map((task) => [keyId(task), task.dependencies]),
    ),
  };
}

type Parsed = { value?: unknown; error?: string };

function parseJson(path: string): Parsed {
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function pinnedTurbo(root: string): { pin?: string; error?: string } {
  const manifest = parseJson(join(root, "package.json"));
  if (manifest.error)
    return { error: `package.json cannot be read: ${manifest.error}` };
  for (const field of ["devDependencies", "dependencies"]) {
    const deps = isRecord(manifest.value) ? manifest.value[field] : undefined;
    if (isRecord(deps) && typeof deps.turbo === "string")
      return { pin: deps.turbo };
  }
  return {};
}

function installedTurbo(root: string): { version?: unknown; error?: string } {
  const path = join(root, "node_modules", "turbo", "package.json");
  if (!existsSync(path))
    return { error: "the pinned Turborepo is not installed; run bun install" };
  const doc = parseJson(path);
  if (doc.error)
    return { error: `the installed Turborepo cannot be read: ${doc.error}` };
  return { version: isRecord(doc.value) ? doc.value.version : undefined };
}

/** Why the installed Turborepo is not the version package.json pins, if it is not. */
function turboPinProblem(root: string): string | undefined {
  const { pin, error } = pinnedTurbo(root);
  if (error) return error;
  if (pin === undefined) return "package.json pins no Turborepo version";
  const installed = installedTurbo(root);
  if (installed.error) return installed.error;
  return installed.version === pin
    ? undefined
    : `the installed Turborepo is ${String(installed.version)}, not the pinned ${pin}; run bun install`;
}

/** A cache directory whose path passes through a symbolic link, if any. */
function linkedCacheDir(root: string, turboJson: string): string | undefined {
  const doc: unknown = JSON.parse(readFileSync(turboJson, "utf8"));
  const dir = isRecord(doc) ? doc.cacheDir : undefined;
  if (!isCacheDir(dir)) return undefined;
  let at = root;
  for (const part of (dir as string).split("/")) {
    at = join(at, part);
    try {
      if (lstatSync(at).isSymbolicLink())
        return `the cache directory ${dir} passes through the symbolic link ${at}`;
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") return undefined;
      return `the cache directory ${dir} cannot be checked: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return undefined;
}

const LOCK_WAIT_MS = 15 * 60 * 1000;
const LOCK_STALE_MS = 60 * 60 * 1000;

function claimLock(lock: string): boolean {
  try {
    const fd = openSync(lock, "wx");
    try {
      writeFileSync(fd, `${process.pid}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if (isRecord(error) && error.code === "EEXIST") return false;
    throw error instanceof Error ? error : new Error(String(error));
  }
}

/** Whether the lock is gone and worth claiming again at once; otherwise wait. */
export function clearStaleLock(lock: string): boolean {
  try {
    if (currentMs() - lstatSync(lock).mtimeMs <= LOCK_STALE_MS) return false;
    rmSync(lock, { force: true });
    return true;
  } catch (error) {
    // Only a lock another run removed; any other failure waits out the deadline.
    return isRecord(error) && error.code === "ENOENT";
  }
}

/**
 * Serialize runs in one checkout: each check clears the evidence, runs the
 * tasks and reads their outputs, so two checks in one checkout would clear
 * each other's records and race on dist/. Returns the release, or why the lock
 * stayed held past the wait.
 */
async function acquireCheckoutLock(
  root: string,
): Promise<(() => void) | string> {
  const dir = join(root, "node_modules", ".cache");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "jig-packages.lock");
  const deadline = currentMs() + LOCK_WAIT_MS;
  for (;;) {
    if (claimLock(lock)) return () => rmSync(lock, { force: true });
    if (!clearStaleLock(lock)) {
      if (currentMs() >= deadline)
        return "another package check still holds this checkout's lock";
      await Bun.sleep(250);
    }
  }
}

/** Check the plugin half before selecting the package evidence to run. */
function pluginBoundary(root: string): number | undefined {
  const artifact = mkdtempSync(join(tmpdir(), "jig-package-plugin-"));
  try {
    const written = writeWorkingArtifact(root, artifact);
    const problems = pluginArtifactImportProblems(artifact, written);
    if (!problems.length) return undefined;
    reportFindings(
      problems.map(({ file, problem }) => ({
        rule: "installed-package-boundary",
        file,
        problem,
        remedy:
          "bundle shared source into the artifact and call the harness through its launcher",
      })),
    );
    return 1;
  } catch (error) {
    return couldNotCheck(
      NAME,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    rmSync(artifact, { recursive: true, force: true });
  }
}

/** What could stop the check before anything runs: a missing file or a policy violation. */
function preflight(root: string): number | undefined {
  const turboJson = join(root, TURBO_JSON);
  if (!existsSync(turboJson))
    return couldNotCheck(NAME, `${TURBO_JSON} does not exist`);
  if (!existsSync(turboCommand(root)[1] ?? ""))
    return couldNotCheck(
      NAME,
      "the pinned Turborepo is not installed; run bun install",
    );
  const pinned = turboPinProblem(root);
  if (pinned !== undefined) return couldNotCheck(NAME, pinned);
  const linked = linkedCacheDir(root, turboJson);
  if (linked !== undefined) return couldNotCheck(NAME, linked);
  const packages = listPackages(root);
  const policy = [
    ...cachePolicyProblems(
      JSON.parse(readFileSync(turboJson, "utf8")) as unknown,
      Object.fromEntries(packages.map((p) => [p.name, p.scripts])),
    ),
    ...bundledSourceProblems(
      JSON.parse(readFileSync(turboJson, "utf8")) as unknown,
      packages,
      (path) => isRealDirectory(root, path),
    ),
    ...packageTurboProblems(
      packages.map((p) => p.dir),
      (path) => existsSync(join(root, path)),
    ),
    ...rootWorkspaceProblems(
      JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as unknown,
    ),
  ];
  if (!policy.length) return pluginBoundary(root);
  reportFindings(policy);
  return 1;
}

/** The findings of the run: the reconciliation, and a failed task. */
function judge(
  root: string,
  scope: Scope & { candidate: Snapshot },
  selection: Selection,
  ran: Ran,
  env: Record<string, string | undefined>,
): Finding[] {
  const found = readEvidence(root);
  const packages = listPackages(root);
  const findings = reconcile({
    required: selection.required,
    selected: ran.selected,
    evidence: found.evidence,
    unreadable: found.unreadable,
    ...packageDigests(root, packages),
    base: scope.base,
    candidate: scope.candidate,
  });
  if (ran.status !== 0) findings.push(turboFailedFinding(ran.status));
  if (findings.length > 0 || ran.status !== 0)
    recordPackageFailures(
      {
        findings,
        evidence: found.evidence,
        required: selection.required,
        ranStatus: ran.status,
        executions: ran.executions,
        dependencies: ran.dependencies,
      },
      env,
    );
  return findings;
}

/** Run the check in `root`; the exit status of the command. */
export async function checkPackages(
  root: string,
  options: {
    base?: string;
    all?: boolean;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<number> {
  const stopped = preflight(root);
  if (stopped !== undefined) return stopped;
  const { env = process.env } = options;
  const scope = readScope(root, options, env);
  const { candidate } = scope;
  if (!candidate) return couldNotCheck(NAME, scope.reasons.join("; "));
  const selection = selectEvidence({
    base: scope.base,
    candidate,
    changes: scope.changes,
    unavailable: scope.reasons,
  });
  console.log(describeSelection(selection));
  const release = await acquireCheckoutLock(root);
  if (typeof release === "string") return couldNotCheck(NAME, release);
  try {
    clearEvidence(root);
    let ran: Ran;
    try {
      ran = await runSelected(root, selection, env);
    } catch (error) {
      return couldNotCheck(
        NAME,
        error instanceof Error ? error.message : String(error),
      );
    }
    const findings = judge(root, { ...scope, candidate }, selection, ran, env);
    if (!findings.length) {
      console.log(
        `packages: ${selection.required.length} required task(s) complete and current`,
      );
      return comparisonStatus(scope.uncompared, env);
    }
    reportFindings(findings);
    console.error(
      `packages: ${findings.length} finding(s); required ${selection.required.map(keyId).join(", ") || "nothing"}`,
    );
    return 1;
  } finally {
    release();
  }
}

if (import.meta.main)
  cli(() => {
    const { values } = strictOptions(
      {
        args: process.argv.slice(2),
        options: { base: { type: "string" }, all: { type: "boolean" } },
      },
      USAGE,
    );
    return checkPackages(join(import.meta.dir, "..", ".."), {
      ...(values.base === undefined ? {} : { base: values.base }),
      ...(values.all === undefined ? {} : { all: values.all }),
    });
  });
