// Jig's gate set, stated once: the ordered stages `bun run gates` runs.
//
// Cheapest first. Each run prepares the shared protocol, then the
// always-loaded context budget, format, lint, types and the repository
// checks take seconds before the minutes the tests and build take, so a
// broken link is reported at the start of a run, not after the suite.
// `--fast` runs the protocol preparation and those fast stages, for the
// pre-push hook (lefthook.yml); CI runs the full set as two parts at once
// (`JIG_GATES_PART`): `checks` runs the fast checks and the remaining
// stages such as build. The `tests` part runs the test stage. Both parts
// prepare the shared protocol first.
//
// Every stage reports. The stages are independent, so a failing one does not
// end the run: each remaining stage still runs, the run ends with the list of
// what failed (each line is the command that reruns it), and the exit status
// is 1 when any stage found violations and 2 when the only failures are
// stages that could not check (a stage that threw counts as could not check).
// Two unrelated failures surface in one run rather than two.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_GENERATE } from "./generate-protocol.ts";
import { dispatchedFrom } from "../plugin/shared/launched-session.ts";
import { hasInheritedPreload, manualScope } from "./manual-gates.ts";
import {
  ciRun,
  type DispatchSelection,
  dispatchSelection,
  dispatchTestEnv,
  dispatchWorkers,
  targetedReason,
  useDispatchFastGates,
} from "./dispatch-gates.ts";
import { cli } from "../lib/cli.ts";
import { couldNotCheck } from "../lib/findings.ts";
import { checkWebsiteSyncRecord } from "./check-website-sync-record.ts";
import { checkLinks } from "./check-md-links.ts";
import { checkInstructionPaths } from "./check-instruction-paths.ts";
import { checkTables } from "./check-md-tables.ts";
import { checkGlossary } from "./check-glossary-coverage.ts";
import { checkTracker } from "./check-no-tracker-refs.ts";
import { checkControllerIsolation } from "./check-controller-isolation.ts";
import { checkHubProtocolCompat } from "./check-hub-protocol-compat.ts";
import { checkSkillGroups } from "./check-skill-groups.ts";
import { checkTrackerBoundary } from "./check-tracker-boundary.ts";
import { checkRecordsRegistry } from "./check-records-registry.ts";
import { checkLicences } from "./check-licences.ts";
import { checkChangelog } from "./check-changelog.ts";
import { checkAuditFit } from "./check-audit-fit.ts";
import { checkChangeAreas, validDocument } from "./change-areas.ts";
import { narrowSuites, separateSuites, TEST_PATH } from "./area-validation.ts";
import { effectiveSkipped } from "./gates-narrow.ts";
import { checkGeneratedFiles } from "./check-generated-files.ts";
import {
  GENERATED_STAGE,
  generatedScope,
  runPlan,
  TRACE_ENV,
} from "./gates-scope-base.ts";
import type { Plan } from "./gates-scope.ts";
import { scopeStages } from "./gates-stage-scope.ts";
import { checkWorkflowSafety } from "./check-workflow-safety.ts";
import { checkWorkflowConventions } from "./check-workflow-conventions.ts";
import { checkReleaseSigning } from "./check-release-signing.ts";
import { checkPackageShards } from "./check-package-shards.ts";
import { checkSchedulesDeclared } from "./check-schedules-declared.ts";
import { checkNightlyBaseline } from "./check-nightly-baseline.ts";
import { checkSlowTestsBaseline } from "./check-slow-tests-baseline.ts";
import { checkLifecycleMap } from "./check-lifecycle-map.ts";
import { checkRoadmap } from "./check-roadmap.ts";
import { checkReviewRisk } from "./review-risk.ts";
import {
  type RunnableStage,
  type RunStagesOptions,
  runStagesConcurrent,
} from "./gates-runner.ts";
import { checkContextBudget } from "./check-context-budget.ts";
import { checkSupplyChainLockstep } from "./check-supply-chain-lockstep.ts";
import { checkPlugin } from "./check-plugin.ts";
import { checkSkillRuntimeForms } from "./check-skill-runtime-forms.ts";
import { checkSkillShellNeutrality } from "./check-skill-shell-neutrality.ts";
import { checkSkillFallbacks } from "./check-skill-fallbacks.ts";
import { checkVoice } from "./check-voice.ts";
import { checkThrows } from "./check-throws.ts";
import { checkPortability } from "./check-portability.ts";
const root = join(import.meta.dir, "..");

/**
 * Suites that need a POSIX system: the Herdr workspace tool's serve a runtime
 * that runs on macOS and Linux; and the Orca workspace tool's reach the clone
 * through `sh`, `test` and `mkdir` on its host and the hook supervisor and
 * process records the Herdr tool shares with it, which read `/proc` or `ps`; and the gates workflow's mirror
 * step's, which runs that step's script under bash as GitHub's Linux runner
 * does; and the procedure replay's, whose checks run in a
 * Linux sandbox and whose grants file is held to its owner and mode. Windows
 * runs every other suite; a test inside one that needs POSIX skips itself on
 * win32 and names the work that lifts the skip.
 */
export const POSIX_ONLY_SUITES = [
  "tools/herdr/**",
  "tools/orca/**",
  "tools/procedures/**",
  "scripts/gates-mirror.test.ts",
];

/**
 * Suites that run in their own CI job (`.github/workflows/gates.yml` and
 * `nightly.yml`), which sets this variable in the gate job so no suite runs
 * twice: the own tests of the change areas the catalog marks
 * `validation.separateSuite` (scripts/area-validation.ts). The drive-pr
 * suite takes about twelve minutes one file at a time, so CI splits it across
 * parallel jobs; the website's parser tests need the website's own
 * dependencies, which only the website job installs. Manual gates include
 * selected separate suites unless explicitly skipped.
 */
export function separateSuitesOf(root: string): string[] {
  return separateSuites(validDocument(root));
}
export const SKIP_SEPARATE_ENV = "JIG_GATES_SKIP_SEPARATE_SUITES";
/** Set to "1" in CI's gate-set checks leg where the dedicated `packages` job runs `bun run packages`. */
export const SKIP_PACKAGES_ENV = "JIG_GATES_SKIP_PACKAGES";

/**
 * The suite patterns this platform and environment leave out of the test
 * step; `separate` is read only when the environment asks to skip them.
 */
export function skippedSuites(
  platform: string,
  env: Record<string, string | undefined>,
  separate: () => string[],
): string[] {
  const skipped = new Set<string>();
  if (platform === "win32") for (const p of POSIX_ONLY_SUITES) skipped.add(p);
  if (env[SKIP_SEPARATE_ENV] === "1")
    for (const p of separate()) skipped.add(p);
  return [...skipped];
}

/**
 * The share of the test files this run takes, as `bun test --shard` reads it
 * (`2/4`: the second of four parts). A CI job sets it where one machine
 * cannot run the whole suite within the job's budget: the Windows gate job of
 * the nightly workflow, which runs test files one at a time.
 */
export const TEST_SHARD_ENV = "JIG_GATES_TEST_SHARD";

/** A test shard the environment names in a form `bun test` cannot take. */
class ShardError extends Error {}

/** The `--shard` argument `env` asks for: none when unset; a malformed one throws. */
export function shardArgs(env: Record<string, string | undefined>): string[] {
  const value = env[TEST_SHARD_ENV];
  if (value === undefined || value === "") return [];
  const [index, count] = value.split("/").map(Number);
  if (
    !/^[1-9]\d*\/[1-9]\d*$/.test(value) ||
    index === undefined ||
    count === undefined ||
    index > count
  )
    throw new ShardError(
      `${TEST_SHARD_ENV} must name one part of several, as 2/4, not ${JSON.stringify(value)}`,
    );
  return [`--shard=${value}`];
}

/**
 * The paths this run's tests are confined to, directories as `./dir/` and
 * test files as `./dir/name.test.ts` (CI's legs for a narrowed change,
 * scripts/area-validation.ts): none when unset, the whole suite. A malformed
 * list throws.
 */
export const TEST_PATHS_ENV = "JIG_GATES_TEST_PATHS";

/** The test paths `env` names: none when unset; a malformed one throws. */
export function testPaths(env: Record<string, string | undefined>): string[] {
  const value = env[TEST_PATHS_ENV];
  if (value === undefined || value.trim() === "") return [];
  const paths = value.trim().split(/\s+/);
  const bad = paths.filter((p) => !TEST_PATH.test(p));
  if (bad.length)
    throw new ShardError(
      `${TEST_PATHS_ENV} must list directories as ./dir/ and test files as ./dir/name.test.ts, not ${JSON.stringify(bad.join(" "))}`,
    );
  return paths;
}

/**
 * The `bun run test` arguments. Bun's `--path-ignore-patterns` replaces the
 * `bunfig.toml` list rather than adding to it, so the configured patterns are
 * passed along with the skipped suites. `shard` and the test paths come last.
 */
export function testArgs(
  skipped: string[],
  configured: string[],
  shard: string[] = [],
): string[] {
  if (!skipped.length) return ["run", "test", ...shard];
  return [
    "run",
    "test",
    ...[...configured, ...skipped].map((p) => `--path-ignore-patterns=${p}`),
    ...shard,
  ];
}

function configuredIgnores(): string[] {
  const bunfig = Bun.TOML.parse(
    readFileSync(join(root, "bunfig.toml"), "utf8"),
  ) as { test?: { pathIgnorePatterns?: string[] } };
  return bunfig.test?.pathIgnorePatterns ?? [];
}

/**
 * One stage of a run, named by the command that reruns it alone: either a
 * `bun <args>` command spawned with its output inherited, or a check function
 * called in this process with the repository root.
 */
export type Stage = RunnableStage;

/**
 * An argument as a POSIX shell word: as it is when it holds no character a
 * shell treats specially, single-quoted otherwise, so a pasted stage name
 * passes a glob in an ignore pattern to bun unexpanded.
 */
export function shellWord(arg: string): string {
  if (/^[\w@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

/** A `bun <args>` stage, named by the command, each argument a shell word. */
function command(...args: string[]): Stage {
  return { name: `bun ${args.map(shellWord).join(" ")}`, command: args };
}

/** A check-function stage, named by the script that runs the same check. */
function check(
  script: string,
  run: (root: string) => number | Promise<number>,
): Stage {
  return { name: `bun scripts/${script}`, check: run };
}

/** The repository checks: seconds each, so they run before the heavy stages. */
export const CHECKS: Stage[] = [
  // First, as in CI, where it runs before the install: a change that lets
  // a package run install scripts is judged before any script can run.
  check("check-supply-chain-lockstep.ts", checkSupplyChainLockstep),
  check("check-md-links.ts", checkLinks),
  check("check-website-sync-record.ts", checkWebsiteSyncRecord),
  check("check-instruction-paths.ts", checkInstructionPaths),
  check("check-skill-fallbacks.ts", checkSkillFallbacks),
  check("check-md-tables.ts", checkTables),
  check("check-glossary-coverage.ts", checkGlossary),
  check("check-no-tracker-refs.ts", checkTracker),
  check("check-tracker-boundary.ts", checkTrackerBoundary),
  check("check-controller-isolation.ts", checkControllerIsolation),
  check("check-hub-protocol-compat.ts", checkHubProtocolCompat),
  check("check-skill-groups.ts", checkSkillGroups),
  check("check-records-registry.ts", checkRecordsRegistry),
  check("check-throws.ts", checkThrows),
  check("check-portability.ts", checkPortability),
  check("check-licences.ts", checkLicences),
  check("check-workflow-safety.ts", checkWorkflowSafety),
  check("check-workflow-conventions.ts", checkWorkflowConventions),
  check("check-release-signing.ts", checkReleaseSigning),
  check("check-package-shards.ts", checkPackageShards),
  check("check-schedules-declared.ts", checkSchedulesDeclared),
  check("check-nightly-baseline.ts", checkNightlyBaseline),
  check("check-slow-tests-baseline.ts", checkSlowTestsBaseline),
  check("check-lifecycle-map.ts", checkLifecycleMap),
  check("check-changelog.ts", checkChangelog),
  check("check-audit-fit.ts", checkAuditFit),
  check("change-areas.ts --check", checkChangeAreas),
  {
    name: "bun scripts/check-generated-files.ts",
    asyncHeavy: true,
    check: (r, ctx) => checkGeneratedFiles(r, { withSlot: ctx?.withSlot }),
  },
  // Independent of the catalog binding: the fast gate runs no tests, so a
  // catalog edit must not be the only thing that keeps this control plane.
  check("review-risk.ts --check", checkReviewRisk),
  check("check-roadmap.ts", checkRoadmap),
  {
    name: "bun scripts/check-plugin.ts",
    asyncHeavy: true,
    check: (r, ctx) => checkPlugin(r, process.env, { withSlot: ctx?.withSlot }),
  },
  check("check-skill-runtime-forms.ts", checkSkillRuntimeForms),
  check("check-skill-shell-neutrality.ts", checkSkillShellNeutrality),
  check("check-voice.ts", checkVoice),
];

/**
 * The test stage. The configured ignore patterns are read only when suites
 * are skipped; a read that fails, or a malformed shard, becomes this stage's
 * could-not-check when the stage runs, so it never stops the stages before
 * or after it.
 */
export function testStage(
  skipped: string[],
  ignores: () => string[],
  shard: () => string[] = () => [],
  narrowable: string[] = [],
): Stage {
  let configured: string[] = [];
  let part: string[];
  let effective = skipped;
  try {
    part = shard();
    effective = effectiveSkipped(skipped, narrowable, part);
    if (effective.length) configured = ignores();
  } catch (error: unknown) {
    return {
      name: command("run", "test").name,
      check: () => {
        throw error;
      },
    };
  }
  return command(...testArgs(effective, configured, part));
}

const auditStage = command("run", "audit");
const changedRatchetStage = command("run", "quality", "--changed-only");
const packagesStage = command("run", "packages");

/**
 * The protocol's generated files are inputs to tests, type checking and
 * the scanners (Fallow deadcode and audit).
 */
const protocolGenerate = command(...PROTOCOL_GENERATE);

/** The stages `--fast` leaves out. */
export function heavyStages(test: Stage): Stage[] {
  return [
    command("run", "deadcode"),
    auditStage,
    command("run", "quality"),
    test,
    command("run", "build"),
    // The workspace packages' builds, proofs and evidence (tools/packages/).
    command("run", "packages"),
  ];
}

/**
 * Which part of the gate set a run takes: both parts prepare the shared
 * protocol first; `checks` then runs every stage but the test stage and
 * `tests` runs the test stage. Unset runs both, as a local
 * `bun run gates` does. CI runs the two as parallel jobs (the matrix of
 * `.github/workflows/gates.yml`'s `gate-set` job), since the test stage is
 * most of the minutes and the rest reports in a couple. Under `--fast` the
 * part is not read.
 */
export const PART_ENV = "JIG_GATES_PART";
export const PARTS = ["checks", "tests"] as const;
export type Part = (typeof PARTS)[number];

/** A part the environment names that is not one of `PARTS`. */
class PartError extends Error {}

/** The part `env` asks for: none when unset; an unknown one throws. */
export function partOf(
  env: Record<string, string | undefined>,
): Part | undefined {
  const value = env[PART_ENV];
  if (value === undefined || value === "") return undefined;
  const part = PARTS.find((p) => p === value);
  if (part === undefined)
    throw new PartError(
      `${PART_ENV} must be one of ${PARTS.join(", ")}, not ${JSON.stringify(value)}`,
    );
  return part;
}

/**
 * What a run executes, in order: the shared protocol preparation first in
 * every part, then the stages that take seconds (the context budget first,
 * as in CI, where it runs before dependencies are installed; then format,
 * lint, types and the repository checks), and in a full run the heavy
 * stages after them. The `tests` part then runs the test stage and the
 * `checks` part runs every other stage.
 */
export function plan(
  fast: boolean,
  test: Stage,
  part?: Part,
  changedLint = fast,
): Stage[] {
  const quick: Stage[] = [
    protocolGenerate,
    check("check-context-budget.ts", checkContextBudget),
    command("run", "format:check"),
    command("scripts/gates-lint.ts", ...(changedLint ? ["--changed"] : [])),
    command("run", "typecheck"),
    command("run", "pins"),
    ...CHECKS,
  ];
  if (fast) return quick;
  if (part === "tests") return [protocolGenerate, test];
  const heavy = heavyStages(test);
  return [
    ...quick,
    ...(part === "checks" ? heavy.filter((s) => s !== test) : heavy),
  ];
}

/** What one stage of a run reported. */
export interface Outcome {
  name: string;
  status: number;
}

/**
 * Run every stage (independent stages with bounded concurrency under one
 * shared `repoFiles()` snapshot, test stages alone with inherited stdio),
 * whatever earlier ones reported, and return each stage's status in
 * declaration order. A stage that throws could not check (2), with the error
 * reported as the shared helper reports one.
 */
export function runStages(
  stages: Stage[],
  root: string,
  options?: RunStagesOptions,
): Promise<Outcome[]> {
  return runStagesConcurrent(stages, root, options);
}

/**
 * The run's exit status: 1 when any stage found violations, otherwise 2 when
 * any stage could not check (or exited with another status), otherwise 0. A
 * run in which no stage ran could not check: it is not evidence of a pass.
 */
export function verdict(outcomes: Outcome[]): number {
  if (!outcomes.length) return 2;
  if (outcomes.some((o) => o.status === 1)) return 1;
  if (outcomes.some((o) => o.status !== 0)) return 2;
  return 0;
}

/**
 * The closing report: the pass line, or how many stages failed and, one per
 * line, the command that reruns each, its status after it as a shell comment
 * so the line pasted whole still runs the command.
 */
export function summary(
  outcomes: Outcome[],
  fast: boolean,
  part?: Part,
): string {
  if (!outcomes.length) return "gates: could not check: no stage ran";
  const failed = outcomes.filter((o) => o.status !== 0);
  if (!failed.length)
    return fast
      ? "fast gates passed"
      : part
        ? `${part} gates passed`
        : "all gates passed";
  return [
    `gates: ${failed.length} of ${outcomes.length} stages failed`,
    ...failed.map((o) => `  ${o.name}  # exit ${o.status}`),
  ].join("\n");
}

export interface DispatchPlanOptions {
  packages?: boolean;
  platform?: NodeJS.Platform;
}

/**
 * A dispatched pass's stages: the fast ones (which include the shared
 * protocol preparation), the change-scoped audit, the changed-file ratchet,
 * the package gate when packages or the package toolchain changed, and the
 * reach-selected tests.
 * The tests run through the suite's own runner with bounded parallelism and a
 * share of the host's test lock sized to their workers.
 */
export function dispatchPlan(
  tests: string[],
  env: Record<string, string | undefined> = process.env,
  options: DispatchPlanOptions = {},
): Stage[] {
  const workers = dispatchWorkers(tests.length, options.platform);
  const run = command(
    "scripts/test.ts",
    `--parallel=${workers}`,
    "--timeout",
    "60000",
    ...tests.map((path) => `./${path}`),
  );
  const targeted: Stage = {
    ...run,
    env: dispatchTestEnv(env, workers),
  };
  return [
    ...plan(true, targeted),
    auditStage,
    changedRatchetStage,
    ...(options.packages ? [packagesStage] : []),
    ...(tests.length ? [targeted] : []),
  ];
}

/** What one run of the gates does: its stages and what it says first. */
export interface GateRun {
  stages: Stage[];
  notes: string[];
  /** The targeted form: a dispatched session's, or an opted-in drive's. */
  dispatch: boolean;
  /** Set when the targeted form ran because the drive opted in, with no dispatcher launch behind it. */
  optedIn?: boolean;
  scoped?: boolean;
  manualFull?: boolean;
}

/** The note naming an opted-in drive's reason, and what CI keeps. */
const OPTED_IN_NOTE =
  "targeted gates: this drive opted in to the targeted local checks (--targeted-checks); CI keeps its existing required checks and selection policy";

/** What a targeted run says about its tests: the reason (a drive's opt-in) and the files it left to CI. */
function targetedNotes(
  optedIn: boolean,
  selection: DispatchSelection | null,
): string[] {
  if (selection === null)
    return optedIn
      ? [
          OPTED_IN_NOTE,
          "targeted gates: omitted-test count unavailable (test selection failed)",
        ]
      : [];
  const { tests, leftToCi } = selection;
  const none = tests.length ? [] : ["no matching local test files"];
  if (optedIn)
    return [OPTED_IN_NOTE, ...none, `${leftToCi} test files left to CI`].map(
      (note) => (note === OPTED_IN_NOTE ? note : `targeted gates: ${note}`),
    );
  return [
    ...none,
    ...(leftToCi ? [`${leftToCi} test files left to CI`] : []),
  ].map((note) => `dispatch gates: ${note}`);
}

/**
 * The targeted run, or none outside a dispatched session and a drive that
 * opted in to it. A selection that cannot be made is a stage that could not
 * check, so the others report. A dispatcher's launch id is the reason when
 * the session has both; a drive's own opt-in says so and always counts the
 * test files it leaves to CI.
 */
function dispatchRun(
  repository: string,
  env: Record<string, string | undefined>,
): GateRun | null {
  let selection: DispatchSelection | null = null;
  let optedIn = false;
  let failure: unknown;
  try {
    if (!useDispatchFastGates(repository, env)) return null;
    optedIn = targetedReason(env) === "opted-in";
    selection = dispatchSelection(repository, env);
  } catch (error: unknown) {
    failure = error;
  }
  const reason = optedIn ? { optedIn } : {};
  if (selection === null) {
    const failed: Stage = {
      name: optedIn ? "targeted test selection" : "dispatch test selection",
      check: () => {
        throw failure;
      },
    };
    return {
      stages: [...dispatchPlan([], env), failed],
      notes: targetedNotes(optedIn, null),
      dispatch: true,
      ...reason,
    };
  }
  return {
    stages: dispatchPlan(selection.tests, env, {
      packages: selection.packages,
    }),
    notes: targetedNotes(optedIn, selection),
    dispatch: true,
    ...reason,
  };
}

function manualRun(
  root: string,
  skipped: string[],
  notes: string[],
  env: Record<string, string | undefined>,
): GateRun | null {
  const scope = manualScope(root, skipped, env);
  if (scope.full) {
    notes.push(`manual gates: full run (${scope.reason})`);
    return null;
  }
  const { areas, paths, quick } = scope;
  notes.push(
    `manual gates: areas ${areas.join(", ")}`,
    `manual gates: tests ${paths.join(" ") || "none"}`,
  );
  const test = testStage(skipped, configuredIgnores, () => paths);
  const stages = plan(quick, test);
  if (quick && paths.length) stages.push(test);
  return {
    stages: stages.filter((stage) => stage !== test || paths.length > 0),
    notes,
    scoped: true,
    dispatch: false,
  };
}

function isManual(env: Record<string, string | undefined>): boolean {
  return (
    !ciRun(env) &&
    !env[TEST_SHARD_ENV] &&
    !env[TEST_PATHS_ENV] &&
    !dispatchedFrom(env)
  );
}

/**
 * What the test step leaves out, as the command it builds does: a narrowable
 * suite whose listed test files run is named apart from the skipped ones. A
 * malformed path list leaves the notice as configured; the test stage
 * reports it.
 */
export function skipNotes(
  skipped: string[],
  narrowable: string[],
  env: Record<string, string | undefined>,
): string[] {
  let effective = skipped;
  try {
    effective = effectiveSkipped(skipped, narrowable, testPaths(env));
  } catch {
    // The test stage turns the malformed list into its own failure.
  }
  const notes = effective.length
    ? [`test step skips (see scripts/gates.ts): ${effective.join(" ")}`]
    : [];
  const listed = skipped.filter((p) => !effective.includes(p));
  if (listed.length)
    notes.push(
      `test step runs only the listed test files of: ${listed.join(" ")}`,
    );
  return notes;
}

/** The run these arguments and this environment ask for. */
export function gateRun(
  fast: boolean,
  part: Part | undefined,
  repository: string,
  env: Record<string, string | undefined> = process.env,
  full = false,
): GateRun {
  const automatic = !fast && !part && !full;
  const dispatch = automatic ? dispatchRun(repository, env) : null;
  if (dispatch) return dispatch;
  // The catalog names the separate suites; when it cannot be read, the test
  // stage could not check (the change-areas stage reports why), and every
  // other stage still runs.
  let unreadable: unknown;
  let narrowable: string[] = [];
  const skipped = fast
    ? []
    : skippedSuites(process.platform, env, () => {
        try {
          const doc = validDocument(repository);
          narrowable = narrowSuites(doc);
          return separateSuites(doc);
        } catch (error: unknown) {
          unreadable = error;
          return [];
        }
      });
  if (process.platform === "win32")
    narrowable = narrowable.filter((p) => !POSIX_ONLY_SUITES.includes(p));
  const notes = skipNotes(skipped, narrowable, env);
  let manualFull = false;
  if (automatic && unreadable === undefined && isManual(env)) {
    const manual = manualRun(repository, skipped, notes, env);
    if (manual) return manual;
    manualFull = true;
  }
  const test: Stage =
    unreadable === undefined
      ? testStage(
          skipped,
          configuredIgnores,
          () => [...shardArgs(env), ...testPaths(env)],
          narrowable,
        )
      : {
          name: command("run", "test").name,
          check: () => {
            throw unreadable;
          },
        };
  const skipPackages = !fast && env[SKIP_PACKAGES_ENV] === "1";
  if (skipPackages)
    notes.push(
      `packages step skips (see scripts/gates.ts): ${SKIP_PACKAGES_ENV}=1`,
    );
  const stages = plan(fast, test, part, fast && !ciRun(env)).filter(
    (stage) => !skipPackages || stage.name !== "bun run packages",
  );
  return {
    stages,
    notes,
    dispatch: false,
    manualFull,
  };
}

/** The closing line of a targeted run that passed: the dispatcher's, or a drive's own opt-in. */
export function targetedSummary(run: Pick<GateRun, "optedIn">): string {
  return run.optedIn ? "targeted gates passed" : "dispatch gates passed";
}

export function omittedDispatchChecks(stages: Stage[]): string {
  // The lint stage reports its effective scope itself because a changed
  // setting can expand a dispatched lint to the whole tree.
  const ran = new Set(
    stages.map((stage) =>
      stage.name === "bun scripts/gates-lint.ts --changed"
        ? "bun scripts/gates-lint.ts"
        : stage.name,
    ),
  );
  const omitted = plan(
    false,
    testStage([], () => []),
    "checks",
  )
    .filter((stage) => !ran.has(stage.name))
    .map((stage) => stage.name);
  return `CI checks omitted: ${omitted.join(", ") || "none"}`;
}

/**
 * Narrows the run to what the base's planner finds the change owes
 * (scripts/gates-scope.ts): the generated-file stage to the checks whose
 * inputs changed, and each modelled stage (scripts/gates-stage-scope.ts) to
 * a run only when the change is not docs-only or touches its inputs. Under
 * `TRACE_ENV` each check and modelled stage that runs is held to its input
 * model by the read audit. `--full`, and a CI run without a base, run them
 * all. The planner runs once per run, and its code is the base's, but this
 * runner, which chooses the base and applies the answer, is the checkout's
 * own: scoping narrows what a run does and is not a boundary the change
 * cannot reach.
 */
export function scopeRun(
  run: GateRun,
  full: boolean,
  env: Record<string, string | undefined> = process.env,
): void {
  const plans = new Map<string, Promise<Plan>>();
  const planFor = (r: string) => {
    let found = plans.get(r);
    if (found === undefined) {
      found =
        !full && hasInheritedPreload(env)
          ? Promise.resolve({
              full: true,
              reason: "test startup has an inherited preload",
            })
          : runPlan(r, env, full);
      plans.set(r, found);
    }
    return found;
  };
  const trace = env[TRACE_ENV] === "1";
  scopeStages(
    run.stages,
    run.manualFull
      ? async () => ({ full: true, reason: "manual full fallback" })
      : planFor,
    trace,
  );
  const at = run.stages.findIndex((stage) => stage.name === GENERATED_STAGE);
  if (at < 0) return;
  run.stages[at] = {
    name: GENERATED_STAGE,
    asyncHeavy: true,
    check: async (r, ctx) => {
      const { skip, note } = generatedScope(await planFor(r));
      console.log(note);
      return checkGeneratedFiles(r, { withSlot: ctx?.withSlot, skip, trace });
    },
  };
}

async function gates(fast: boolean): Promise<number> {
  let part: Part | undefined;
  try {
    part = fast ? undefined : partOf(process.env);
  } catch (error: unknown) {
    // A misspelled part would otherwise run nothing and read as a pass.
    return couldNotCheck(
      PART_ENV,
      error instanceof Error ? error.message : String(error),
    );
  }
  const full = process.argv.includes("--full");
  if (fast && full) return couldNotCheck("gates", "choose --fast or --full");
  const run = gateRun(fast, part, root, process.env, full);
  scopeRun(run, full);
  for (const note of run.notes) console.log(note);
  const outcomes = await runStages(run.stages, root);
  const status = verdict(outcomes);
  let result = summary(outcomes, fast || run.dispatch, part);
  if (!status && run.dispatch) result = targetedSummary(run);
  if (!status && run.scoped) result = "change-area gates passed";
  (status ? console.error : console.log)(
    run.dispatch ? `${result} (${omittedDispatchChecks(run.stages)})` : result,
  );
  return status;
}
if (import.meta.main) cli(() => gates(process.argv.includes("--fast")));
