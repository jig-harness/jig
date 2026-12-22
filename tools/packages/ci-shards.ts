#!/usr/bin/env bun
/**
 * Measured CI shards for the `packages` job in `.github/workflows/gates.yml`.
 *
 * Shards are balanced from the three green push runs on `hub-1.0` preceding
 * this split (50733923231, 50731272125, 50730460974) plus #4163's repair
 * base-advance run (50735158245), keeping every PostgreSQL shard around 6-8
 * minutes instead of 22-30 minutes serially:
 * - `boundary`: package boundary checks with Turborepo cache (no PostgreSQL)
 * - `first-run`: `tools/packages/first-run.test.ts` (~450s avg)
 * - `repair-rounds`: `tools/packages/repair-rounds.test.ts` (~447s avg)
 * - `repair-base`: `tools/packages/repair-base.test.ts` (~356s)
 * - `program`: remaining walkthroughs, retry cases and checkpoint tests (~458s avg)
 *
 * Usage:
 *   bun tools/packages/ci-shards.ts --check
 *   bun tools/packages/ci-shards.ts --run <shard> [--phase <walkthrough|retry|checkpoint>]
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { spawnRooted } from "../../lib/tree-root.ts";
import {
  packageCasePattern,
  type PackageTestBatch,
  planPackageHalves,
  validatePackageHalves,
  withDiscoveredPackageTests,
} from "./ci-shard-halves.ts";
import { load as loadYaml } from "../../lib/vendor/js-yaml.mjs";
import {
  caseResult,
  JunitReportError,
  parseJunitReport,
} from "../../plugin/shared/junit-report.ts";
import { JUNIT_COPY_ENV } from "../../scripts/test.ts";
import {
  discoverPostgresPackageTests,
  scanPostgresPackageTests,
} from "./ci-shards-discovery.ts";
import {
  MAX_SHARD_TIMEOUT_MINUTES,
  PACKAGE_SHARDS,
  type PackageShard,
  type PhaseKind,
  type ShardPhase,
} from "./ci-shards-manifest.ts";
import { requiredRetryCases } from "./hub-retry-cases.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import {
  PACKAGE_UNIT_LOG,
  stopPackageTestUnits,
} from "./package-test-units.ts";

export {
  discoverPostgresPackageTests,
  MAX_SHARD_TIMEOUT_MINUTES,
  PACKAGE_SHARDS,
  scanPostgresPackageTests,
  type PackageShard,
  type PhaseKind,
  type ShardPhase,
};

/** All test files listed across `shards`, with duplicates preserved. */
export function shardTestFiles(
  shards: readonly PackageShard[] = PACKAGE_SHARDS,
): string[] {
  return shards.flatMap((shard) => shard.phases.flatMap((p) => [...p.files]));
}

function validatePhaseCases(
  shardName: string,
  phase: ShardPhase,
  problems: string[],
): void {
  if (phase.kind !== "walkthrough" && phase.kind !== "checkpoint") return;
  const map = phase.requiredCases;
  if (!map || Object.keys(map).length === 0) {
    problems.push(
      `shard '${shardName}' ${phase.kind} phase must declare non-empty requiredCases`,
    );
    return;
  }
  for (const file of phase.files) {
    const cases = map[file];
    if (!cases || cases.length === 0)
      problems.push(
        `shard '${shardName}' ${phase.kind} phase declares no requiredCases for ${file}`,
      );
  }
  for (const file of Object.keys(map)) {
    if (!phase.files.includes(file))
      problems.push(
        `shard '${shardName}' ${phase.kind} requiredCases names unlisted file: ${file}`,
      );
  }
}

function validateOneShard(
  root: string,
  shard: PackageShard,
  discovered: ReadonlySet<string>,
  seen: Map<string, string>,
  problems: string[],
): void {
  const files = shard.phases.flatMap((p) => p.files);
  if (!shard.postgres && files.length > 0)
    problems.push(
      `non-PostgreSQL shard '${shard.name}' lists test files: ${files.join(", ")}`,
    );
  if (shard.postgres && files.length === 0)
    problems.push(`PostgreSQL shard '${shard.name}' lists no test files`);
  for (const phase of shard.phases)
    validatePhaseCases(shard.name, phase, problems);
  for (const file of files) {
    const prior = seen.get(file);
    if (prior !== undefined)
      problems.push(
        `test file '${file}' appears in multiple shards: ${prior}, ${shard.name}`,
      );
    else seen.set(file, shard.name);
    if (!existsSync(join(root, file)))
      problems.push(`shard '${shard.name}' names missing file: ${file}`);
    else if (!discovered.has(file))
      problems.push(
        `shard '${shard.name}' names file that does not require PostgreSQL: ${file}`,
      );
  }
}

/** Validate that `shards` partitions every PostgreSQL test file under `root` exactly once. */
export function validateShardPartition(
  root: string,
  shards?: readonly PackageShard[],
): string[] {
  const { files: found, parseErrors } = scanPostgresPackageTests(root);
  const problems = [...parseErrors];
  const names = new Set<string>();
  const seen = new Map<string, string>();
  const discovered = new Set(found);

  for (const shard of shards ?? PACKAGE_SHARDS) {
    if (names.has(shard.name)) problems.push(`duplicate shard: ${shard.name}`);
    names.add(shard.name);
    validateOneShard(root, shard, discovered, seen, problems);
  }

  const planned = shards ?? withDiscoveredPackageTests(PACKAGE_SHARDS, found);
  const assigned = new Set(shardTestFiles(planned));
  for (const shard of planned) {
    if (!shard.postgres) continue;
    const halves = planPackageHalves(shard.phases);
    problems.push(...validatePackageHalves(shard.phases, halves));
    if (!shards && halves.some((half) => half.length === 0))
      problems.push(`shard '${shard.name}' must run tests in both halves`);
  }
  for (const file of discovered) {
    if (!assigned.has(file))
      problems.push(
        `PostgreSQL test file is not assigned to any shard: ${file}`,
      );
  }
  return problems;
}

type WorkflowStep = Record<string, unknown>;
type WorkflowJob = {
  if?: string;
  needs?: string | string[];
  defaults?: unknown;
  "continue-on-error"?: unknown;
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: Record<string, unknown>;
  };
  "timeout-minutes"?: number;
  steps?: unknown[];
};

const EXPR_OPEN = "$" + "{{";
const asNeeds = (needs: string | string[] | undefined): string[] =>
  typeof needs === "string" ? [needs] : Array.isArray(needs) ? needs : [];

/** Executable (non-comment, non-blank) lines of a shell step script. */
function shellLines(script: unknown): string[] {
  if (typeof script !== "string") return [];
  return script
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function validateShell(
  shell: unknown,
  label: string,
  problems: string[],
): void {
  if (shell !== undefined && shell !== "bash")
    problems.push(`${label} shell must be omitted or 'bash'`);
}

function validateDefaultsShell(
  container: Record<string, unknown> | undefined,
  label: string,
  problems: string[],
): void {
  const defaults = container?.defaults;
  if (!isRecord(defaults) || !isRecord(defaults.run)) return;
  validateShell(defaults.run.shell, `${label} defaults.run`, problems);
}

function validatePackagesStrategy(
  pkg: WorkflowJob,
  expected: readonly string[],
  problems: string[],
): void {
  if (pkg["continue-on-error"] !== undefined)
    problems.push("packages job must not set continue-on-error");
  validateDefaultsShell(pkg as Record<string, unknown>, "packages", problems);
  const matrix = pkg.strategy?.matrix;
  const keys = isRecord(matrix) ? Object.keys(matrix) : [];
  const shards = isRecord(matrix) ? matrix.shard : undefined;
  const exactShape =
    keys.length === 1 &&
    keys[0] === "shard" &&
    Array.isArray(shards) &&
    shards.length === expected.length &&
    shards.every((s, i) => s === expected[i]);
  if (!exactShape)
    problems.push(
      `packages matrix must have only axis 'shard' matching ${JSON.stringify(expected)} (got keys=${JSON.stringify(keys)}, shard=${JSON.stringify(shards)})`,
    );
  if (pkg.strategy?.["fail-fast"] !== false)
    problems.push("packages strategy.fail-fast must be false");
  const timeout = pkg["timeout-minutes"];
  if (
    typeof timeout !== "number" ||
    !Number.isInteger(timeout) ||
    timeout <= 0 ||
    timeout > MAX_SHARD_TIMEOUT_MINUTES
  )
    problems.push(
      `packages timeout-minutes must be an integer in 1..${MAX_SHARD_TIMEOUT_MINUTES} (got ${String(timeout)})`,
    );
}

function validateInstallStep(
  steps: readonly WorkflowStep[],
  problems: string[],
): number {
  const installIdx = steps.findIndex((s) => s.id === "install");
  if (installIdx < 0) {
    problems.push("packages job has no 'install' step");
    return -1;
  }
  const install = steps[installIdx];
  if (install?.if !== undefined)
    problems.push(
      "packages install step must run unconditionally on all shards",
    );
  if (install?.["continue-on-error"] !== undefined)
    problems.push("packages install step must not set continue-on-error");
  if (
    shellLines(install?.run).join("\n") !==
    "bun install --frozen-lockfile --ignore-scripts"
  )
    problems.push(
      "packages install step must use the lockfile with scripts disabled",
    );
  validateShell(install?.shell, "packages install step", problems);
  return installIdx;
}

const BOUNDARY_COMMAND = [
  'if [ "$EVENT_NAME" = pull_request ]; then',
  "bun run packages --base HEAD^1",
  'elif [ -z "$BEFORE_SHA" ] || [ "$BEFORE_SHA" = 0000000000000000000000000000000000000000 ]; then',
  "bun run packages --all",
  "else",
  'git cat-file -e "$BEFORE_SHA^{commit}" 2>/dev/null \\',
  '|| git fetch --no-tags origin "$BEFORE_SHA" \\',
  '|| { echo "::error::the previous tip $BEFORE_SHA cannot be loaded, so obligations cannot be compared with it"; exit 1; }',
  'git merge-base --is-ancestor "$BEFORE_SHA" HEAD \\',
  '|| { echo "::error::the previous tip $BEFORE_SHA is not an ancestor of the pushed tip (rewritten history), so obligations cannot be compared with it"; exit 1; }',
  'bun run packages --all --base "$BEFORE_SHA"',
  "fi",
].join("\n");

function validateBoundaryStep(
  steps: readonly WorkflowStep[],
  problems: string[],
): void {
  const boundary = steps.find((s) => s.name === "Run package boundary checks");
  if (boundary?.if !== `${EXPR_OPEN} matrix.shard == 'boundary' }}`)
    problems.push("packages boundary step must run on the boundary shard");
  if (boundary?.["continue-on-error"] !== undefined)
    problems.push("packages boundary step must not set continue-on-error");
  validateShell(boundary?.shell, "packages boundary step", problems);
  const env = isRecord(boundary?.env) ? boundary.env : {};
  if (
    shellLines(boundary?.run).join("\n") !== BOUNDARY_COMMAND ||
    env.EVENT_NAME !== `${EXPR_OPEN} github.event_name }}` ||
    env.BEFORE_SHA !== `${EXPR_OPEN} github.event.before }}`
  )
    problems.push(
      "packages boundary step must run package checks against the event's base",
    );
}

function validatePostgresSetupStep(
  steps: readonly WorkflowStep[],
  problems: string[],
): number {
  const installIdx = validateInstallStep(steps, problems);
  const pgIdx = steps.findIndex((s) => s.id === "hub-postgres");
  if (pgIdx < 0) {
    problems.push("packages job has no 'hub-postgres' step");
    return -1;
  }
  const pg = steps[pgIdx];
  if (installIdx >= 0 && pgIdx <= installIdx)
    problems.push("hub-postgres step must run after install");
  if (pg?.["continue-on-error"] !== undefined)
    problems.push("hub-postgres step must not set continue-on-error");
  validateShell(pg?.shell, "hub-postgres step", problems);
  const expectedIf = `${EXPR_OPEN} !cancelled() && matrix.shard != 'boundary' && steps.install.outcome == 'success' }}`;
  if (pg?.if !== expectedIf)
    problems.push(`hub-postgres if must be ${expectedIf}`);
  const lines = shellLines(pg?.run);
  if (
    lines.length !== 2 ||
    lines[0] !== "url=$(tools/packages/start-hub-postgres.sh)" ||
    lines[1] !== 'echo "url=$url" >> "$GITHUB_OUTPUT"'
  )
    problems.push(
      "hub-postgres step must run start-hub-postgres.sh and write url to GITHUB_OUTPUT",
    );
  const env = isRecord(pg?.env) ? pg.env : {};
  if (
    !/^[0-9][0-9.]*-alpine@sha256:[0-9a-f]{64}$/.test(
      String(env.HUB_POSTGRES_VERSION ?? ""),
    )
  )
    problems.push("hub-postgres HUB_POSTGRES_VERSION must be digest-pinned");
  return pgIdx;
}

const PG_URL_GUARD_LINE = /^:\s*"\$\{JIG_HUB_POSTGRES_TEST_URL:\?[^}]+\}"$/;
const SHARD_RUN = 'bun tools/packages/ci-shards.ts --run "$PACKAGE_SHARD"';

const HUB_AGENTS_BOOTSTRAP = [
  "set -euo pipefail",
  "bash .github/scripts/allow-bubblewrap-userns.sh",
  "uid=$(id -u)",
  'sudo loginctl enable-linger "$(id -un)"',
  'sudo systemctl start "user@$uid.service"',
  "{",
  'echo "XDG_RUNTIME_DIR=/run/user/$uid"',
  'echo "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus"',
  '} >> "$GITHUB_ENV"',
].join("\n");

function validatePackageRunSteps(
  steps: readonly WorkflowStep[],
  runner: WorkflowStep,
  problems: string[],
): void {
  const bootstrap = steps.find((candidate) => candidate.id === "hub-agents");
  if (
    bootstrap &&
    shellLines(bootstrap.run).join("\n") !== HUB_AGENTS_BOOTSTRAP
  )
    problems.push(
      "packages bootstrap step must only prepare the user service manager and isolation",
    );
  const allowed = new Set([
    runner,
    steps.find((candidate) => candidate.id === "install"),
    steps.find((candidate) => candidate.id === "hub-postgres"),
    bootstrap,
    steps.find((candidate) => candidate.name === "Run package boundary checks"),
  ]);
  for (const candidate of steps) {
    if (candidate.run !== undefined && !allowed.has(candidate))
      problems.push("packages job has an unexpected executable step");
  }
}

function validateShardRunnerStep(
  steps: readonly WorkflowStep[],
  pgIdx: number,
  problems: string[],
): void {
  const matches = steps.filter((step) => step.id === "package-tests");
  const [step] = matches;
  if (matches.length !== 1 || !step) {
    problems.push(
      `packages job must have exactly one step executing '${SHARD_RUN}' (found ${matches.length})`,
    );
    return;
  }
  validatePackageRunSteps(steps, step, problems);
  const idx = steps.indexOf(step);
  const lines = shellLines(step.run);
  const expectedIf = `${EXPR_OPEN} !cancelled() && steps.hub-postgres.outcome == 'success' }}`;
  if (pgIdx >= 0 && idx <= pgIdx)
    problems.push(`packages test step must run after hub-postgres`);
  if (step["continue-on-error"] !== undefined)
    problems.push(`packages test step must not set continue-on-error`);
  validateShell(step.shell, `packages test step`, problems);
  if (step.if !== expectedIf)
    problems.push(`packages test step if must be ${expectedIf}`);
  if (String(step.run ?? "").includes(EXPR_OPEN))
    problems.push(`packages test step must pass expressions via env:`);
  if (
    lines.length !== 2 ||
    !PG_URL_GUARD_LINE.test(lines[0] ?? "") ||
    lines[1] !== SHARD_RUN
  )
    problems.push(
      `packages test step must guard JIG_HUB_POSTGRES_TEST_URL and run only '${SHARD_RUN}'`,
    );
  const env = isRecord(step.env) ? step.env : {};
  if (env.PACKAGE_SHARD !== `${EXPR_OPEN} matrix.shard }}`)
    problems.push(
      `packages test step must set PACKAGE_SHARD from matrix.shard`,
    );
  if (
    env.JIG_HUB_POSTGRES_TEST_URL !==
    `${EXPR_OPEN} steps.hub-postgres.outputs.url }}`
  )
    problems.push(
      `packages test step must set JIG_HUB_POSTGRES_TEST_URL from hub-postgres`,
    );
}

const PACKAGES_VERDICT_BLOCK = [
  'if [ "$PACKAGES_SELECTED" = true ]; then',
  '[ "$PACKAGES" = success ] || failed="$failed packages($PACKAGES)"',
  "else",
  '[ "$PACKAGES" = skipped ] || failed="$failed packages($PACKAGES)"',
  "fi",
];

const VERDICT_TAIL = [
  'if [ -n "$failed" ]; then',
  'echo "::error::required jobs did not pass:$failed"',
  "exit 1",
  "fi",
];

function hasContiguousLines(
  lines: readonly string[],
  block: readonly string[],
): boolean {
  for (let i = 0; i <= lines.length - block.length; i++) {
    if (block.every((expected, j) => lines[i + j] === expected)) return true;
  }
  return false;
}

function validateVerdictScript(
  lines: readonly string[],
  problems: string[],
): void {
  const hasStart = lines[0] === 'failed=""';
  const hasPkg = hasContiguousLines(lines, PACKAGES_VERDICT_BLOCK);
  const tail = lines.slice(-VERDICT_TAIL.length);
  const hasTail =
    tail.length === VERDICT_TAIL.length &&
    VERDICT_TAIL.every((expected, i) => tail[i] === expected);
  const body = lines.slice(1, Math.max(1, lines.length - VERDICT_TAIL.length));
  const hasEarlyExit = body.some(
    (line) =>
      /\b(?:exit|return)\b/.test(line) || /^failed=\s*(?:""|''|)$/.test(line),
  );
  if (!hasStart || !hasPkg || !hasTail || hasEarlyExit)
    problems.push(
      "'Require every selected job' must verify PACKAGES is success when selected, skipped otherwise, and exit 1 when failed is non-empty",
    );
}

function validateSummaryGatesJob(
  gates: WorkflowJob | undefined,
  problems: string[],
): void {
  if (!gates) {
    problems.push("workflow defines no 'gates' summary job");
    return;
  }
  if (gates["continue-on-error"] !== undefined)
    problems.push("summary job 'gates' must not set continue-on-error");
  validateDefaultsShell(
    gates as Record<string, unknown>,
    "summary job 'gates'",
    problems,
  );
  if (!asNeeds(gates.needs).includes("packages"))
    problems.push("summary job 'gates' must list 'packages' in needs");
  if (gates.if !== `${EXPR_OPEN} !cancelled() }}`)
    problems.push("summary job 'gates' if must be !cancelled()");
  const steps = (gates.steps ?? []).filter(isRecord);
  const req = steps.find((s) => s.name === "Require every selected job");
  if (!req) {
    problems.push(
      "summary job 'gates' has no 'Require every selected job' step",
    );
    return;
  }
  if (req["continue-on-error"] !== undefined)
    problems.push(
      "'Require every selected job' must not set continue-on-error",
    );
  validateShell(req.shell, "'Require every selected job'", problems);
  const expectedIf = `${EXPR_OPEN} !(github.event.label.name && github.event.label.name != 'ci:hold') }}`;
  if (req.if !== expectedIf)
    problems.push(`'Require every selected job' if must be ${expectedIf}`);
  const env = isRecord(req.env) ? req.env : {};
  if (env.PACKAGES !== `${EXPR_OPEN} needs.packages.result }}`)
    problems.push(
      "'Require every selected job' must bind PACKAGES to needs.packages.result",
    );
  if (
    env.PACKAGES_SELECTED !==
    `${EXPR_OPEN} contains(needs.areas.outputs.areas, '"packages"') }}`
  )
    problems.push(
      "'Require every selected job' must bind PACKAGES_SELECTED to areas",
    );
  validateVerdictScript(shellLines(req.run), problems);
}

/** Validate `.github/workflows/gates.yml` against `shards` and the `gates` summary job. */
export function validateWorkflowShards(
  root: string,
  shards?: readonly PackageShard[],
  workflowRel = ".github/workflows/gates.yml",
): string[] {
  const problems = validateShardPartition(root, shards);
  const wf = loadYaml(readFileSync(join(root, workflowRel), "utf8")) as {
    defaults?: unknown;
    jobs?: Record<string, WorkflowJob>;
  };
  validateDefaultsShell(wf as Record<string, unknown>, "workflow", problems);
  const pkg = wf.jobs?.packages;
  if (!pkg) return [...problems, "workflow defines no 'packages' job"];

  validatePackagesStrategy(
    pkg,
    (shards ?? PACKAGE_SHARDS).map((s) => s.name),
    problems,
  );
  const steps = (pkg.steps ?? []).filter(isRecord);
  validateBoundaryStep(steps, problems);
  const pgIdx = validatePostgresSetupStep(steps, problems);
  validateShardRunnerStep(steps, pgIdx, problems);

  validateSummaryGatesJob(wf.jobs?.gates, problems);
  return problems;
}

/** Normalize a JUnit suite `file` attribute to a repo-relative posix path. */
function normalizeReportFile(file: string, root: string): string {
  const posixFile = file.replaceAll("\\", "/").replace(/^\.\//, "");
  const posixRoot = `${root.replaceAll("\\", "/").replace(/\/$/, "")}/`;
  return posixFile.startsWith(posixRoot)
    ? posixFile.slice(posixRoot.length)
    : posixFile;
}

/** Resolve a case's unique normalized file across its suite ancestry, rejecting missing or conflicting files. */
function resolveCaseFile(
  c: ReturnType<typeof parseJunitReport>["cases"][number],
  suites: ReturnType<typeof parseJunitReport>["suites"],
  root: string,
  problems: string[],
): string | undefined {
  const files = new Set<string>();
  for (const idx of c.suites) {
    const file = suites[idx]?.file;
    if (file !== undefined && file !== "")
      files.add(normalizeReportFile(file, root));
  }
  if (files.size === 0) {
    problems.push(
      `case '${c.name}' has no suite file attribute in JUnit report`,
    );
    return undefined;
  }
  if (files.size > 1) {
    problems.push(
      `case '${c.name}' has conflicting suite files: ${[...files].join(", ")}`,
    );
    return undefined;
  }
  return [...files][0];
}

type SplitCaseInventory = Map<string, string[]>;

function collectPassedByFile(
  report: ReturnType<typeof parseJunitReport>,
  phase: PackageTestBatch,
  root: string,
  problems: string[],
  inventory?: SplitCaseInventory,
): Map<string, Set<string>> {
  const pattern = phase.selection && packageCasePattern(phase.selection);
  const passedByFile = new Map<string, Set<string>>();
  for (const c of report.cases) {
    const file = resolveCaseFile(c, report.suites, root, problems);
    if (!file) continue;
    if (!phase.files.includes(file)) {
      problems.push(`${file}: unexpected file in JUnit report`);
      continue;
    }
    const name = pattern ? bunCaseName(report, c) : c.name;
    if (pattern && inventory) {
      const names = inventory.get(file) ?? [];
      names.push(name);
      inventory.set(file, names);
    }
    if (!selectedCasePassed(file, name, caseResult(c), pattern, problems))
      continue;
    const set = passedByFile.get(file) ?? new Set<string>();
    set.add(name);
    passedByFile.set(file, set);
  }
  return passedByFile;
}

function selectedCasePassed(
  file: string,
  name: string,
  verdict: ReturnType<typeof caseResult>,
  pattern: RegExp | undefined,
  problems: string[],
): boolean {
  if (pattern && !pattern.test(name)) {
    if (verdict !== "skipped")
      problems.push(`${file}: unselected case '${name}' ${verdict}`);
    return false;
  }
  if (verdict === "passed") return true;
  problems.push(`${file}: case '${name}' ${verdict} (expected passed)`);
  return false;
}

// Bun's name filter joins the enclosing describe names and the test name
// with spaces. The JUnit suite tree preserves the enclosing names in order.
function bunCaseName(
  report: ReturnType<typeof parseJunitReport>,
  testCase: ReturnType<typeof parseJunitReport>["cases"][number],
): string {
  return [
    ...testCase.suites.slice(1).map((index) => report.suites[index]?.name),
    testCase.name,
  ].join(" ");
}

function checkRequiredCases(
  phase: ShardPhase,
  passedByFile: ReadonlyMap<string, ReadonlySet<string>>,
  problems: string[],
): void {
  const required: Readonly<Record<string, readonly string[]>> =
    phase.kind === "retry"
      ? { "tools/packages/hub-retry.test.ts": requiredRetryCases }
      : (phase.requiredCases ?? {});

  for (const [file, cases] of Object.entries(required)) {
    const passed = passedByFile.get(file);
    for (const name of cases) {
      if (!passed?.has(name))
        problems.push(
          `${file}: required ${phase.kind} case did not pass: ${name}`,
        );
    }
  }
}

/**
 * Verify a phase's JUnit XML report:
 * - well-formed JUnit XML;
 * - zero skipped or failed cases selected by this batch;
 * - every file in `phase.files` executed at least one passing case;
 * - every required `(file, name)` pair passed inside that exact file.
 */
export function verifyPhaseJunit(
  phase: PackageTestBatch,
  junitXml: string,
  root: string,
  inventory?: SplitCaseInventory,
): string[] {
  let report: ReturnType<typeof parseJunitReport>;
  try {
    report = parseJunitReport(junitXml);
  } catch (error) {
    const why =
      error instanceof JunitReportError || error instanceof Error
        ? error.message
        : String(error);
    return [`unreadable JUnit report: ${why}`];
  }
  const problems: string[] = [];
  const passedByFile = collectPassedByFile(
    report,
    phase,
    root,
    problems,
    inventory,
  );

  for (const file of phase.files) {
    if ((passedByFile.get(file)?.size ?? 0) === 0)
      problems.push(`${file}: executed no passing test cases`);
  }

  checkRequiredCases(phase, passedByFile, problems);
  return problems;
}

const HALF_TIMEOUT_SECONDS = 540;

async function runBatch(
  root: string,
  batch: PackageTestBatch,
  env: Record<string, string | undefined>,
  half: string,
  timeoutSeconds: number,
  inventory: SplitCaseInventory,
): Promise<boolean> {
  const prefix = env.GITHUB_ACTIONS ? "::error::" : "error: ";
  const label = `${half} (${batch.files.join(", ")})`;
  const dir = mkdtempSync(join(tmpdir(), "jig-shard-junit-"));
  const junitPath = join(dir, "junit.xml");
  const unitLog = join(dir, "units");
  const pattern = batch.selection && packageCasePattern(batch.selection);
  console.log(`${label}: starting`);
  try {
    const tree = spawnRooted(
      [
        process.execPath,
        "run",
        "test",
        "--parallel=1",
        ...(pattern ? [`--test-name-pattern=${pattern.source}`] : []),
        ...batch.files.map((file) => `./${file}`),
      ],
      {
        cwd: root,
        env: {
          ...env,
          [JUNIT_COPY_ENV]: junitPath,
          [PACKAGE_UNIT_LOG]: unitLog,
        },
        stdout: "inherit",
        stderr: "inherit",
        timeoutSec: timeoutSeconds,
      },
    );
    const done = await tree.ended;
    const timedOut = tree.timedOut();
    tree.end("SIGKILL");
    const exited = await tree.rootExited();
    const cleanupError = tree.cleanupError();
    tree.release();
    if (!exited || cleanupError) {
      console.error(
        `${prefix}${label}: process cleanup failed${cleanupError ? ` (${cleanupError})` : ""}`,
      );
      return false;
    }
    if (timedOut) {
      console.error(
        `${prefix}${label}: half exceeded its deadline and was terminated`,
      );
      return false;
    }
    if (!existsSync(junitPath)) {
      console.error(`${prefix}${label}: no JUnit report (exit ${done.code})`);
      return false;
    }
    const problems = verifyPhaseJunit(
      batch,
      readFileSync(junitPath, "utf8"),
      root,
      inventory,
    );
    for (const problem of problems)
      console.error(`${prefix}${label}: ${problem}`);
    if (!done.reported || done.code !== 0)
      console.error(
        `${prefix}${label}: test command did not pass (exit ${done.code})`,
      );
    return done.reported && done.code === 0 && problems.length === 0;
  } finally {
    try {
      await stopPackageTestUnits(unitLog, root);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function runHalf(
  root: string,
  batches: readonly PackageTestBatch[],
  env: Record<string, string | undefined>,
  half: string,
  inventory: SplitCaseInventory,
  timeoutSeconds: number,
): Promise<boolean> {
  const deadline = performance.now() + timeoutSeconds * 1000;
  let ok = true;
  for (const batch of batches) {
    const remaining = (deadline - performance.now()) / 1000;
    if (remaining <= 0) {
      console.error(
        `${half}: half exceeded ${timeoutSeconds}s before starting ${batch.files.join(", ")}`,
      );
      return false;
    }
    if (!(await runBatch(root, batch, env, half, remaining, inventory)))
      ok = false;
  }
  return ok;
}

function splitCaseMismatches(
  first: SplitCaseInventory,
  second: SplitCaseInventory,
): string[] {
  const differences: string[] = [];
  for (const file of new Set([...first.keys(), ...second.keys()])) {
    const names = (inventory: SplitCaseInventory) =>
      inventory.get(file)?.toSorted().join("\0");
    if (names(first) !== names(second))
      differences.push(
        `${file}: the two package halves reported different test case inventories`,
      );
  }
  return differences;
}

/** Run the requested phase(s) of a named PostgreSQL shard; returns exit code (0 or 1). */
export async function runShard(
  root: string,
  shardName: string,
  env: Record<string, string | undefined> = process.env,
  phaseFilter?: PhaseKind,
  timeoutSeconds = HALF_TIMEOUT_SECONDS,
): Promise<number> {
  const shard = PACKAGE_SHARDS.find((s) => s.name === shardName);
  if (!shard) {
    console.error(`unknown package shard: ${shardName}`);
    return 1;
  }
  if (!shard.postgres) {
    console.error(`shard '${shardName}' is not a PostgreSQL test shard`);
    return 1;
  }
  if (!env.JIG_HUB_POSTGRES_TEST_URL) {
    console.error("JIG_HUB_POSTGRES_TEST_URL is empty or unset");
    return 1;
  }
  const discovered =
    shard.name === "program" ? discoverPostgresPackageTests(root) : [];
  const planned = withDiscoveredPackageTests(PACKAGE_SHARDS, discovered);
  const allPhases =
    planned.find((candidate) => candidate.name === shardName)?.phases ??
    shard.phases;
  const phases = phaseFilter
    ? allPhases.filter((phase) => phase.kind === phaseFilter)
    : allPhases;
  if (phases.length === 0) {
    console.error(`shard '${shardName}' has no '${phaseFilter}' phase`);
    return 1;
  }
  const halves = planPackageHalves(phases);
  const problems = validatePackageHalves(phases, halves);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`${shardName}: ${problem}`);
    return 1;
  }
  await prepareProtocol();
  return await runHalves(root, shardName, halves, env, timeoutSeconds);
}

async function runHalves(
  root: string,
  shardName: string,
  halves: ReturnType<typeof planPackageHalves>,
  env: Record<string, string | undefined>,
  timeoutSeconds: number,
): Promise<number> {
  const first: SplitCaseInventory = new Map();
  const second: SplitCaseInventory = new Map();
  const done = await Promise.allSettled([
    runHalf(root, halves[0], env, `${shardName} half 1`, first, timeoutSeconds),
    runHalf(
      root,
      halves[1],
      env,
      `${shardName} half 2`,
      second,
      timeoutSeconds,
    ),
  ]);
  for (const [index, result] of done.entries()) {
    if (result.status === "rejected")
      console.error(`${shardName} half ${index + 1}: ${String(result.reason)}`);
  }
  if (!done.every((result) => result.status === "fulfilled" && result.value))
    return 1;
  const mismatches = splitCaseMismatches(first, second);
  for (const detail of mismatches) console.error(`${shardName}: ${detail}`);
  return mismatches.length === 0 ? 0 : 1;
}

/** Validate the workflow shard contract and print a one-line status summary. */
export function checkPackageShards(root = ".", label = "ci-shards"): number {
  const problems = validateWorkflowShards(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`${label}: ${problem}`);
    return 1;
  }
  console.log(
    `${label}: OK — ${PACKAGE_SHARDS.length} shards cover every PostgreSQL test file`,
  );
  return 0;
}

const VALID_PHASES = new Set<string>(["walkthrough", "retry", "checkpoint"]);

async function runCli(
  root: string,
  shard: string,
  opt?: string,
  optVal?: string,
): Promise<number> {
  if (opt === undefined) return await runShard(root, shard);
  if (opt === "--phase" && optVal && VALID_PHASES.has(optVal))
    return await runShard(root, shard, process.env, optVal as PhaseKind);
  console.error(`unknown --phase option: ${String(opt)} ${String(optVal)}`);
  return 2;
}

async function main(argv: readonly string[]): Promise<number> {
  const root = resolve(import.meta.dir, "../..");
  const [flag, arg, opt, optVal] = argv;
  if (flag === "--check") return checkPackageShards(root, "ci-shards");
  if (flag === "--run" && arg) return await runCli(root, arg, opt, optVal);
  console.error(
    "usage: bun tools/packages/ci-shards.ts (--check | --run <shard> [--phase <walkthrough|retry|checkpoint>])",
  );
  return 2;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
