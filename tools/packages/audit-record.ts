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
import { type EvidenceKey, keyId } from "./select.ts";

/** Directory where full runs record failures for the selection audit. */
export const AUDIT_RESULTS_ENV = "JIG_SELECTION_AUDIT_RESULTS";

/** The producer (Actions job name, matrix leg included) a record is attributed to. */
export const AUDIT_PRODUCER_ENV = "JIG_SELECTION_AUDIT_PRODUCER";

/** One failing package evidence task observed in a full run. */
export interface PackageTaskFailure {
  package: string;
  task: string;
  rule: string;
  problem: string;
}

/** An evidence file that could not be read: no task is named, and the run's evidence is incomplete. */
const UNREADABLE_RULE = "evidence-unreadable";

/** Rules from reconcile.ts that identify a specific `<pkg>#<task>` failure. */
const TASK_FAILURE_RULES = new Set([
  "evidence-missing",
  "evidence-stale",
  "evidence-failed",
  "evidence-empty",
  "evidence-not-selected",
  "obligation-not-replayed",
  "obligation-handler-not-reached",
  "build-output-changed",
]);

/** Where reconcile.ts puts the failed task's key: first, then a space. */
const LEADING_TASK_KEY =
  /^(@?[a-z0-9._-]+(?:\/[a-z0-9._-]+)?)#([a-z0-9:._-]+)(?= )/;

/** The prefix and the package marker of a handler-not-reached finding, which names its package between the obligation id and the handler. */
const HANDLER_NOT_REACHED_PREFIX = "the replay suite of obligation ";
const HANDLER_NOT_REACHED_MARKER = / in (\S+) does not import(?= )/g;

/**
 * The package a handler-not-reached finding names. The obligation id and the
 * handler are free text, so a message in which the marker occurs more than once
 * could be split two ways and names no package.
 */
function handlerNotReachedPackage(problem: string): string | undefined {
  if (!problem.startsWith(HANDLER_NOT_REACHED_PREFIX)) return undefined;
  const markers = [...problem.matchAll(HANDLER_NOT_REACHED_MARKER)];
  return markers.length === 1 ? markers[0]?.[1] : undefined;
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
type Parsed = PackageTaskFailure | { unparsed: string } | undefined;

/**
 * The task a finding is about, read from the position its rule puts it in and
 * confirmed against the required tasks: a key-shaped fragment elsewhere in the
 * message (an obligation id, a handler path) never names the task.
 */
function findingKey(
  finding: Finding,
  required: readonly EvidenceKey[],
): EvidenceKey | undefined {
  const isRequired = (pkg: string, task: string) =>
    required.some((k) => k.package === pkg && k.task === task);
  if (finding.rule === "obligation-handler-not-reached") {
    const pkg = handlerNotReachedPackage(finding.problem);
    return pkg && isRequired(pkg, "replay")
      ? { package: pkg, task: "replay" }
      : undefined;
  }
  const matched = LEADING_TASK_KEY.exec(finding.problem);
  return matched?.[1] && matched[2] && isRequired(matched[1], matched[2])
    ? { package: matched[1], task: matched[2] }
    : undefined;
}

function findingToFailure(
  finding: Finding,
  required: readonly EvidenceKey[],
): Parsed {
  if (finding.rule === UNREADABLE_RULE)
    return { unparsed: `${finding.rule}: ${finding.problem}` };
  if (!TASK_FAILURE_RULES.has(finding.rule)) return undefined;
  const key = findingKey(finding, required);
  if (!key) return { unparsed: `${finding.rule}: ${finding.problem}` };
  return {
    package: key.package,
    task: key.task,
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
}

/**
 * The failed tasks of a package-check run, and the task failures it reported
 * that no task could be read from: each of those is a failure the audit cannot
 * compare, so it is recorded rather than dropped.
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
  for (const finding of input.findings) {
    const failure = findingToFailure(finding, input.required);
    if (failure && "unparsed" in failure) unparsed.add(failure.unparsed);
    else if (failure) add(failure);
  }
  collectUnpassedRequired(input.evidence, input.required, input.ranStatus, add);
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
