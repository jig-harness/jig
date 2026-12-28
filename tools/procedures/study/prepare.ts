/**
 * Everything a study needs before either report may exist. `selectStudy`
 * chooses the cases first, so nothing a host lacks can change them.
 * `readyStudy` then verifies the host, freezes the evidence of every case and
 * prepares each procedure's run. Neither asks a model anything, and neither
 * writes a file.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { jigHome } from "../../../plugin/shared/config-layers.ts";
import {
  attempt,
  Defect,
  failed,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import { beyondJson } from "../canonical.ts";
import { studyCheckouts } from "../checkouts.ts";
import type { CheckRunner } from "../contract.ts";
import {
  resolveStudyProcedures,
  toProcedureInstance,
} from "../resolve/resolve.ts";
import type { HostPolicy, ResolvedProcedure } from "../resolve/types.ts";
import {
  type LostAuthority,
  type PreparedRun,
  prepareRun,
  withAuthority,
} from "../run.ts";
import type { SanitizePolicy } from "../sanitize.ts";
import { authorityFor, type Blocker, blockersOf } from "./blockers.ts";
import { chooseCases, subjectOf } from "./choose.ts";
import {
  type Freezer,
  freezeCases,
  runWorkers,
  studyReaders,
} from "./freeze.ts";
import type { StudyHost } from "./host.ts";
import { type HostAuthority, type Plan, planOf, tokenOf } from "./plan.ts";
import type { Selection } from "./select.ts";
import type { Study } from "./study-file.ts";

/** A study with the cases it was found to have. */
export interface Selected {
  study: Study;
  /** The archived CI runs as their JSON says; `null` without any. */
  archive: unknown;
  selections: readonly Selection[];
}

/** A study this host can run now. */
export interface Ready {
  plan: Plan;
  token: string;
  runner: CheckRunner;
  policy: SanitizePolicy;
  procedures: ResolvedProcedure[];
  /** One for each procedure that has a case, in the study's order. */
  runs: PreparedRun[];
}

const MINUTE_MS = 60_000;

/** The archived CI runs the study names. */
export function readArchive({
  ci_run_archive: path,
}: Study): Outcome<unknown, "invalid-study"> {
  if (path === null) return ok(null);
  const read = attempt(
    "invalid-study",
    "study.ci_run_archive is no readable JSON file",
    (): unknown => JSON.parse(readFileSync(path, "utf8")),
  );
  if (!read.ok) return read;
  return read.value === null || beyondJson(read.value)
    ? failed("invalid-study", "study.ci_run_archive holds no archive")
    : read;
}

interface Resolved {
  procedures: ResolvedProcedure[];
  blockers: Blocker[];
}

/** Resolve each procedure on its own, so one that cannot be leaves the others. */
async function resolveEach(
  study: Study,
  policy?: HostPolicy,
): Promise<Resolved> {
  const found: Resolved = { procedures: [], blockers: [] };
  for (const instanceId of study.instances) {
    const resolved = await resolveStudyProcedures({
      repository: study.repository,
      studyFile: study.file,
      catalogs: study.catalogs,
      instanceId,
      policy,
    });
    if (resolved.ok) found.procedures.push(...resolved.value);
    else
      found.blockers.push({
        kind: "procedure",
        instance: instanceId,
        reason: resolved.failure.reason,
      });
  }
  return found;
}

/** Choose the cases of `study`. A procedure that cannot be resolved has none, and is a blocker later. */
export async function selectStudy(
  study: Study,
): Promise<Outcome<Selected, "invalid-study" | "range" | "selection">> {
  const archive = readArchive(study);
  if (!archive.ok) return archive;
  const { procedures } = await resolveEach(study);
  const subjects = procedures.map(subjectOf);
  const selections = await chooseCases(study, subjects, archive.value);
  return selections.ok
    ? ok({ study, archive: archive.value, selections: selections.value })
    : selections;
}

/** What no evidence may hold: where things lie on this machine, and what the study names. */
export const policyOf = (study: Study, { env }: StudyHost): SanitizePolicy => ({
  version: 1,
  exact: [
    ...new Set([
      homedir(),
      jigHome(env),
      dirname(study.file),
      study.git_dir,
      ...study.catalogs.map(({ gitDir }) => gitDir),
      ...(study.ci_run_archive === null ? [] : [study.ci_run_archive]),
      ...study.sensitive,
    ]),
  ].filter((value) => value.length > 1),
});

/** The host's rules for resolving: its grants, what it verified, and no catalog but those the study pins. */
const hostPolicy = (
  { pins }: Study,
  { grants }: StudyHost,
  runnerConfined: boolean,
): HostPolicy => ({
  grants,
  runnerConfined,
  sourceAuthorization: {
    authorizeSource: (repository, revision) =>
      pins.some(
        (pin) => pin.repository === repository && pin.revision === revision,
      )
        ? { allowed: true }
        : { allowed: false, reason: "the study pins no such catalog" },
  },
});

/** Freeze the cases of one procedure and prepare its run; `null` when it has no case. */
async function readyRun(
  resolved: ResolvedProcedure,
  freezer: Freezer,
  runner: CheckRunner,
  { grants }: StudyHost,
  selections: readonly Selection[],
  signal?: AbortSignal,
): Promise<Outcome<PreparedRun | null, Blocker["kind"] | "stopped">> {
  const cases =
    selections.find(({ instance }) => instance === resolved.id)?.cases ?? [];
  if (cases.length === 0) return ok(null);
  const instance = toProcedureInstance(resolved);
  if (!instance.ok) return failed("procedure", instance.failure.reason);
  const frozen = await freezeCases(freezer, subjectOf(resolved), cases, signal);
  if (!frozen.ok) return frozen;
  const { study, token, policy } = freezer;
  const prepared = prepareRun(
    {
      study: token,
      instance: instance.value,
      cases: frozen.value.map(({ snapshot }) => snapshot),
      grants,
      runner: runner.identity,
      policy,
      runMs: study.run_minutes * MINUTE_MS,
      checkouts: studyCheckouts(study),
    },
    frozen.value.map(({ incomplete }) => incomplete),
  );
  if (prepared.ok) return prepared;
  const { code, reason } = prepared.failure;
  return failed(code === "denied" ? "inference" : "evidence", reason);
}

/** A study that can run, or everything that keeps it from running. */
export type Readiness =
  | { ready: Ready; blockers: [] }
  | { ready: null; blockers: Blocker[] };

const blocked = (blockers: Blocker[]): Readiness => ({
  ready: null,
  blockers,
});

/** A study that is sealed, and the one case of it that is wanted; every case when none is named. */
export interface Expected {
  token: string;
  /** What the host gave it. Whether that still holds is asked of each run. */
  host: HostAuthority;
  only?: CaseName | undefined;
}

export interface CaseName {
  instance: string;
  case: string;
}

/** `selections` with no case but `only`. */
const narrowed = (
  selections: readonly Selection[],
  only: CaseName | undefined,
): readonly Selection[] =>
  only === undefined
    ? selections
    : selections.map((one) => ({
        ...one,
        cases: one.cases.filter(
          (chosen) =>
            one.instance === only.instance && chosen.case === only.case,
        ),
      }));

/** A runner that asks again before each probe launch that the host still grants this procedure. */
function heldRunner(
  runner: CheckRunner,
  resolved: ResolvedProcedure,
  { grants }: StudyHost,
): CheckRunner {
  return withAuthority(
    runner,
    (): Outcome<unknown, LostAuthority> => authorityFor(resolved, grants),
  );
}

/** What the host gives each of `procedures` at this moment. */
function hostAuthority(
  procedures: readonly ResolvedProcedure[],
  runner: CheckRunner,
  { grants }: StudyHost,
): Outcome<HostAuthority, "inference"> {
  const routes: HostAuthority["routes"] = [];
  for (const resolved of procedures) {
    const authority = authorityFor(resolved, grants);
    if (!authority.ok) return failed("inference", authority.failure.reason);
    routes.push({ instance: resolved.id, binding: authority.value.binding });
  }
  return ok({ runner: runner.identity, routes });
}

/** A procedure that resolves now and did not when the cases were chosen has none, so it would be left out in silence. */
const unselected = (
  procedures: readonly ResolvedProcedure[],
  selections: readonly Selection[],
): Blocker[] =>
  procedures
    .filter(({ id }) => !selections.some(({ instance }) => instance === id))
    .map(({ id }) => ({
      kind: "procedure",
      instance: id,
      reason: "it could not be resolved when the cases were chosen",
    }));

/** What the host gives now, or what keeps the study from running when it gives nothing. */
function authorityOrBlocker(
  procedures: readonly ResolvedProcedure[],
  runner: CheckRunner,
  host: StudyHost,
  expected: Expected | undefined,
): HostAuthority | Blocker {
  if (expected !== undefined) return expected.host;
  const given = hostAuthority(procedures, runner, host);
  return given.ok
    ? given.value
    : { kind: "inference", instance: null, reason: given.failure.reason };
}

/** How many procedures are frozen concurrently so nested case freezing stays bounded. */
const PROCEDURE_CONCURRENCY = 2;

type ProcedureOutcome = Awaited<ReturnType<typeof readyRun>>;
type Prepared = Outcome<
  { runs: PreparedRun[]; blockers: Blocker[] },
  "stopped"
>;

interface FreezeInputs {
  procedures: readonly ResolvedProcedure[];
  study: Study;
  token: string;
  policy: SanitizePolicy;
  archive: unknown;
  runner: CheckRunner;
  host: StudyHost;
  wanted: readonly Selection[];
  signal?: AbortSignal;
}

/** Freeze and prepare procedure `index`, unless the study was stopped before it. */
async function readyProcedure(
  {
    procedures,
    study,
    token,
    policy,
    archive,
    runner,
    host,
    wanted,
    signal,
  }: FreezeInputs,
  index: number,
): Promise<ProcedureOutcome> {
  const one = procedures[index];
  if (one === undefined) throw new Defect("procedure index out of range");
  if (signal?.aborted)
    return failed(
      "stopped",
      "the study was stopped before every case was frozen",
    );
  const checked = heldRunner(runner, one, host);
  const freezer: Freezer = {
    study,
    token,
    readers: studyReaders(checked, archive),
    policy,
  };
  return readyRun(one, freezer, runner, host, wanted, signal);
}

/** Whether a procedure's outcome stops the pool from claiming more. */
function stopProcedure(
  outcome: PromiseSettledResult<ProcedureOutcome>,
): boolean {
  return (
    outcome.status === "rejected" ||
    (!outcome.value.ok && outcome.value.failure.code === "stopped")
  );
}

/** Prepare the runs and blockers from each procedure's indexed outcome. */
function collectProcedures(
  procedures: readonly ResolvedProcedure[],
  outcomes: readonly (PromiseSettledResult<ProcedureOutcome> | undefined)[],
): Prepared {
  const runs: PreparedRun[] = [];
  const blockers: Blocker[] = [];
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome === undefined) continue;
    if (outcome.status === "rejected") throw outcome.reason;
    const one = procedures[index];
    if (one === undefined) continue;
    const run = outcome.value;
    if (!run.ok) {
      if (run.failure.code === "stopped")
        return failed("stopped", run.failure.reason, run.failure);
      blockers.push({
        kind: run.failure.code,
        instance: one.id,
        reason: run.failure.reason,
      });
    } else if (run.value !== null) runs.push(run.value);
  }
  return ok({ runs, blockers });
}

/** Freeze the cases of each procedure and prepare its runs, preserving procedure order. */
async function freezeProcedures(
  procedures: readonly ResolvedProcedure[],
  study: Study,
  token: string,
  policy: SanitizePolicy,
  archive: unknown,
  runner: CheckRunner,
  host: StudyHost,
  wanted: readonly Selection[],
  signal?: AbortSignal,
): Promise<Prepared> {
  if (signal?.aborted)
    return failed(
      "stopped",
      "the study was stopped before every case was frozen",
    );
  const inputs: FreezeInputs = {
    procedures,
    study,
    token,
    policy,
    archive,
    runner,
    host,
    wanted,
    ...(signal === undefined ? {} : { signal }),
  };
  const outcomes = await runWorkers(
    PROCEDURE_CONCURRENCY,
    procedures.length,
    (index) => readyProcedure(inputs, index),
    stopProcedure,
  );
  return collectProcedures(procedures, outcomes);
}

/**
 * Verify the host, freeze every case and prepare every run. Nothing of a
 * study that is `expected` to be a sealed one is frozen unless it still is.
 */
export async function readyStudy(
  { study, archive, selections }: Selected,
  host: StudyHost,
  expected?: Expected,
  signal?: AbortSignal,
): Promise<Outcome<Readiness, "changed" | "stopped">> {
  if (signal?.aborted)
    return failed("stopped", "the study was stopped before it was frozen");
  const policy = policyOf(study, host);
  const examination = await host.examine();
  const { runner } = examination;
  const resolved = await resolveEach(study, hostPolicy(study, host, runner.ok));
  const { procedures } = resolved;
  const blockers = [
    ...resolved.blockers,
    ...unselected(procedures, selections),
    ...blockersOf(study, procedures, examination, host.grants),
  ];
  if (blockers.length > 0 || !runner.ok) return ok(blocked(blockers));
  const given = authorityOrBlocker(procedures, runner.value, host, expected);
  if ("kind" in given) return ok(blocked([given]));
  const readers = studyReaders(runner.value, archive);
  const plan = planOf(
    study,
    procedures,
    selections,
    archive,
    policy,
    given,
    readers,
  );
  const token = tokenOf(plan);
  if (expected !== undefined && token !== expected.token)
    return failed(
      "changed",
      "the study file, a procedure, the archive, an evidence reader, the judge's prompt, the rubric or the protocol is no longer what was sealed: a change starts a new study",
    );
  const wanted = narrowed(selections, expected?.only);
  const frozen = await freezeProcedures(
    procedures,
    study,
    token,
    policy,
    archive,
    runner.value,
    host,
    wanted,
    signal,
  );
  if (!frozen.ok) return frozen;
  blockers.push(...frozen.value.blockers);
  return ok(
    blockers.length > 0
      ? blocked(blockers)
      : {
          ready: {
            plan,
            token,
            runner: runner.value,
            policy,
            procedures,
            runs: frozen.value.runs,
          },
          blockers: [],
        },
  );
}

/** What a person should know of a selection before the study runs, which keeps nothing from running. Once the cases are frozen, `runs` says which of them hold all their evidence. */
export function notesOn(
  { study, selections }: Selected,
  runs: readonly PreparedRun[] = [],
): string[] {
  const { minimum_pairs: minimum } = study.criteria;
  return selections.flatMap(({ instance, cases, unmatched, unread }) => {
    const ordinary = cases.filter(({ cohort }) => cohort === "ordinary");
    const lacking = new Set(
      runs
        .filter(({ input }) => input.instance.id === instance)
        .flatMap((run) => run.cases)
        .filter(({ incomplete }) => incomplete !== null)
        .map(({ snapshot }) => snapshot.manifest.case),
    );
    const usable = ordinary.filter(
      (one) => one.eligibility === "eligible" && !lacking.has(one.case),
    ).length;
    return [
      ...(unread.length > 0
        ? [
            `${instance} has ${unread.length} changes that could not be read. They stay in the pool and make no complete pair. The first is ${unread[0]?.case}: ${unread[0]?.reason}`,
          ]
        : []),
      ...(usable < minimum
        ? [
            `${usable} of the ${ordinary.length} ordinary cases of ${instance} can make a complete pair and a verdict on the judge needs ${minimum}, so it can only end in collecting evidence`,
          ]
        : []),
      ...(unmatched.length > 0
        ? [
            `${instance} has no verified clean change to run beside ${unmatched.join(", ")}`,
          ]
        : []),
    ];
  });
}
