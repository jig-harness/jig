// Scope: package-task failure records written by tools/packages/check.ts when
// JIG_SELECTION_AUDIT_RESULTS is set. Kept under tools/packages/ so the
// package tool stays independent of scripts/ and works inside isolated scratch
// workspaces.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../../lib/findings.ts";
import { inlineCode } from "../../lib/inline-code.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import type { Evidence } from "./evidence.ts";
import { AUDIT_PRODUCER_ENV, AUDIT_RESULTS_ENV } from "./audit-env.ts";
import { type EvidenceKey, keyId } from "./select.ts";
import type { TaskExecution } from "./turbo.ts";

export { AUDIT_PRODUCER_ENV, AUDIT_RESULTS_ENV };

/** One failing package evidence task observed in a full run. */
export interface PackageTaskFailure {
  package: string;
  task: string;
  rule: string;
  problem: string;
}

/** The rule of the run's summary finding when turbo exits non-zero. */
const TURBO_FAILED_RULE = "task-failed";

/**
 * The summary finding `tools/packages/check.ts` adds when turbo exits
 * non-zero. It names no task: the failed tasks are read from the evidence and
 * the other findings.
 */
export function turboFailedFinding(status: number): Finding {
  return {
    rule: TURBO_FAILED_RULE,
    problem: `turbo exited ${status}: at least one task failed`,
    remedy: "read the task output above, fix it and rerun",
  };
}

/** Whether a finding is the run's summary of turbo's exit, naming no task. */
function isTurboSummary(finding: Finding): boolean {
  return finding.rule === TURBO_FAILED_RULE && !findingTask(finding);
}

/**
 * Whether a task ran and recorded its own failure: a package task exits
 * non-zero only after writing a failed record, so such a record explains a
 * non-zero turbo exit. A task with no record explains nothing unless turbo's
 * run summary shows that it failed.
 */
function isFailedRun(record: Evidence): boolean {
  return record.status !== "passed";
}

/** A task a finding names by its structured task identity, when it has one. */
function findingTask(finding: Finding): EvidenceKey | undefined {
  return typeof finding.package === "string" && typeof finding.task === "string"
    ? { package: finding.package, task: finding.task }
    : undefined;
}

type AddFailure = (entry: PackageTaskFailure) => void;

function collectEvidenceFailures(
  evidence: readonly Evidence[],
  add: AddFailure,
): void {
  for (const record of evidence) {
    if (record.status !== "passed") {
      add({
        package: record.package,
        task: record.task,
        rule: "evidence-failed",
        problem: `${record.package}#${record.task} reported ${record.status}`,
      });
    } else if (record.cases <= 0 || record.skipped > 0) {
      add({
        package: record.package,
        task: record.task,
        rule: "evidence-empty",
        problem: `${record.package}#${record.task} ran ${record.cases} case(s) and skipped ${record.skipped}`,
      });
    }
  }
}

/** A package finding as a failed task, or as text no task could be read from. */
type Parsed = PackageTaskFailure | { unparsed: string };

/**
 * The failed task a finding records, using the task identity the finding
 * carries as data; any failing finding whose task is missing or not one the
 * run requires is kept as text, never dropped.
 */
function findingToFailure(
  finding: Finding,
  required: readonly EvidenceKey[],
): Parsed {
  const task = findingTask(finding);
  const known = task
    ? required.find((k) => k.package === task.package && k.task === task.task)
    : undefined;
  if (!known) return { unparsed: `${finding.rule}: ${finding.problem}` };
  return {
    package: known.package,
    task: known.task,
    rule: finding.rule,
    problem: finding.problem,
  };
}

function collectUnpassedRequired(
  evidence: readonly Evidence[],
  required: readonly EvidenceKey[],
  ranStatus: number,
  add: AddFailure,
): void {
  if (ranStatus === 0) return;
  const passed = new Set(
    evidence
      .filter((e) => e.status === "passed" && e.cases > 0 && e.skipped === 0)
      .map((e) => keyId(e)),
  );
  for (const key of required) {
    if (!passed.has(keyId(key))) {
      add({
        package: key.package,
        task: key.task,
        rule: "task-failed",
        problem: `${keyId(key)} did not produce passing evidence (turbo exited ${ranStatus})`,
      });
    }
  }
}

/** A task turbo's run summary shows failing is a failed task, required or not. */
function collectFailedExecutions(input: PackageRun, add: AddFailure): void {
  if (input.ranStatus === 0) return;
  for (const execution of input.executions ?? [])
    if (execution.failed)
      add({
        package: execution.package,
        task: execution.task,
        rule: "task-failed",
        problem: `${keyId(execution)} failed in turbo's run (its execution exited non-zero)`,
      });
}

/** The ids of the tasks that failed: by a failed record or by a failed execution. */
function failedTaskIds(input: PackageRun): Set<string> {
  return new Set([
    ...input.evidence.filter(isFailedRun).map((e) => keyId(e)),
    ...(input.executions ?? []).filter((e) => e.failed).map((e) => keyId(e)),
  ]);
}

/** Whether a failed task is among the planned dependencies, direct or not, of `id`. */
function dependsOnFailure(
  id: string,
  failed: ReadonlySet<string>,
  dependencies: PackageRun["dependencies"],
): boolean {
  const seen = new Set<string>();
  const pending = [...(dependencies?.[id] ?? [])];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (failed.has(next)) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    pending.push(...(dependencies?.[next] ?? []));
  }
  return false;
}

/**
 * Required tasks whose outcome the run cannot show: no evidence record and no
 * execution result. A task turbo never started because a dependency failed is
 * explained by that failure; a task it started whose result is unreadable is
 * not. Without readable executions a missing record is always a gap.
 */
function collectUnshownRequired(
  input: PackageRun,
  unparsed: Set<string>,
): void {
  if (input.ranStatus === 0) return;
  const { executions } = input;
  const shown = new Set([
    ...input.evidence.map((e) => keyId(e)),
    ...(executions ?? [])
      .filter((e) => e.failed !== undefined)
      .map((e) => keyId(e)),
  ]);
  const failed = failedTaskIds(input);
  const skipped = (id: string): boolean =>
    executions !== undefined &&
    !executions.some((e) => keyId(e) === id) &&
    dependsOnFailure(id, failed, input.dependencies);
  for (const key of input.required) {
    const id = keyId(key);
    if (shown.has(id) || skipped(id)) continue;
    unparsed.add(
      `${id} has no evidence record and no execution result (turbo exited ${input.ranStatus})`,
    );
  }
}

/**
 * Derive failed `{ package, task }` entries from a package-check run's
 * findings, evidence records and required task list.
 */
export function extractPackageFailures(
  input: PackageRun,
): PackageTaskFailure[] {
  return extractPackageRun(input).packages;
}

/** What a package-check run gives the audit. */
interface PackageRun {
  findings: readonly Finding[];
  evidence: readonly Evidence[];
  required: readonly EvidenceKey[];
  ranStatus: number;
  /**
   * How each task turbo started ended, from its run summary; undefined when the
   * summary was not read, so a task with no record has no result to show.
   */
  executions?: readonly TaskExecution[] | undefined;
  /** The task ids each planned task depends on, by task id. */
  dependencies?: Readonly<Record<string, readonly string[]>>;
}

/**
 * The failed tasks of a package-check run, and the task failures it reported
 * that no task could be read from: each of those is a failure the audit cannot
 * compare, so it is recorded rather than dropped. Turbo's exit summary is one
 * of them unless a task's failed record or failed execution explains the
 * non-zero exit, and a required task whose outcome the run cannot show is
 * another.
 */
export function extractPackageRun(input: PackageRun): {
  packages: PackageTaskFailure[];
  unparsed: string[];
} {
  const byKey = new Map<string, PackageTaskFailure>();
  const unparsed = new Set<string>();
  const add: AddFailure = (entry) => {
    const id = keyId(entry);
    if (!byKey.has(id)) byKey.set(id, entry);
  };
  collectEvidenceFailures(input.evidence, add);
  const summaries: Finding[] = [];
  for (const finding of input.findings) {
    if (isTurboSummary(finding)) {
      summaries.push(finding);
      continue;
    }
    const failure = findingToFailure(finding, input.required);
    if ("unparsed" in failure) unparsed.add(failure.unparsed);
    else add(failure);
  }
  collectFailedExecutions(input, add);
  collectUnpassedRequired(input.evidence, input.required, input.ranStatus, add);
  collectUnshownRequired(input, unparsed);
  if (
    input.ranStatus !== 0 &&
    !input.evidence.some(isFailedRun) &&
    !input.executions?.some((e) => e.failed)
  ) {
    const summary = summaries[0] ?? turboFailedFinding(input.ranStatus);
    unparsed.add(`${summary.rule}: ${summary.problem}`);
  }
  return {
    packages: [...byKey.values()].sort((a, b) =>
      keyId(a) < keyId(b) ? -1 : keyId(a) > keyId(b) ? 1 : 0,
    ),
    unparsed: [...unparsed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

/**
 * Record failed package tasks from `tools/packages/check.ts` when
 * `JIG_SELECTION_AUDIT_RESULTS` is set. Best-effort; never alters exit status.
 */
export function recordPackageFailures(
  input: PackageRun,
  env: Record<string, string | undefined> = process.env,
): void {
  const dir = env[AUDIT_RESULTS_ENV]?.trim();
  if (!dir) return;
  try {
    const { packages, unparsed } = extractPackageRun(input);
    if (!packages.length && !unparsed.length) return;
    const gaps = unparsed.map(
      (text) => `package task failure not recognised: ${inlineCode(text)}`,
    );
    const job =
      env[AUDIT_PRODUCER_ENV] ||
      env.JIG_NIGHTLY_JOB ||
      env.GITHUB_JOB ||
      undefined;
    const step = env.GITHUB_ACTION || undefined;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `package-failures-${crypto.randomUUID()}.json`);
    writeFileSync(
      file,
      `${JSON.stringify({ kind: "package-failures", ...(job ? { job } : {}), ...(step ? { step } : {}), packages, ...(gaps.length ? { gaps } : {}) }, null, 2)}\n`,
    );
  } catch (error) {
    swallow(error, "selection-audit: could not record package failures");
  }
}
