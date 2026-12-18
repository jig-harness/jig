// Scope: package-task failure records written by tools/packages/check.ts when
// JIG_SELECTION_AUDIT_RESULTS is set. Kept under tools/packages/ so the
// package tool stays independent of scripts/ and works inside isolated scratch
// workspaces.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../../lib/findings.ts";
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

const TASK_KEY_PATTERN =
  /(?:^|[\s(`"'])(@?[a-z0-9._-]+(?:\/[a-z0-9._-]+)?)#([a-z0-9:._-]+)(?=$|[\s.,;:)`"'])/;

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

function findingToFailure(
  finding: Finding,
  required: readonly EvidenceKey[],
): PackageTaskFailure | undefined {
  if (!TASK_FAILURE_RULES.has(finding.rule)) return undefined;
  const matched = TASK_KEY_PATTERN.exec(finding.problem);
  if (matched?.[1] && matched[2]) {
    return {
      package: matched[1],
      task: matched[2],
      rule: finding.rule,
      problem: finding.problem,
    };
  }
  if (finding.rule !== "obligation-handler-not-reached") return undefined;
  const pkg = required.find(
    (k) => k.task === "replay" && finding.problem.includes(k.package),
  );
  if (!pkg) return undefined;
  return {
    package: pkg.package,
    task: pkg.task,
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
export function extractPackageFailures(input: {
  findings: readonly Finding[];
  evidence: readonly Evidence[];
  required: readonly EvidenceKey[];
  ranStatus: number;
}): PackageTaskFailure[] {
  const byKey = new Map<string, PackageTaskFailure>();
  const add: AddFailure = (entry) => {
    const id = keyId(entry);
    if (!byKey.has(id)) byKey.set(id, entry);
  };
  collectEvidenceFailures(input.evidence, add);
  for (const finding of input.findings) {
    const failure = findingToFailure(finding, input.required);
    if (failure) add(failure);
  }
  collectUnpassedRequired(input.evidence, input.required, input.ranStatus, add);
  return [...byKey.values()].sort((a, b) => keyId(a).localeCompare(keyId(b)));
}

/**
 * Record failed package tasks from `tools/packages/check.ts` when
 * `JIG_SELECTION_AUDIT_RESULTS` is set. Best-effort; never alters exit status.
 */
export function recordPackageFailures(
  input: {
    findings: readonly Finding[];
    evidence: readonly Evidence[];
    required: readonly EvidenceKey[];
    ranStatus: number;
  },
  env: Record<string, string | undefined> = process.env,
): void {
  const dir = env[AUDIT_RESULTS_ENV]?.trim();
  if (!dir) return;
  try {
    const packages = extractPackageFailures(input);
    if (!packages.length) return;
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
      `${JSON.stringify({ kind: "package-failures", ...(job ? { job } : {}), ...(step ? { step } : {}), packages }, null, 2)}\n`,
    );
  } catch (error) {
    swallow(error, "selection-audit: could not record package failures");
  }
}
