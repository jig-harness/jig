/**
 * Runs the probes of one past case again at the commit that corrected it. The
 * past case is built from Git again, so both sides are observed by the same
 * code of this host. It asks no model anything, and what it records for an
 * intervention is a historical replay, which never closes a finding.
 */
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { isoFromMs } from "../../../plugin/shared/time.ts";
import { canonicalJson } from "../canonical.ts";
import type { CaseSnapshot, CheckRunner } from "../contract.ts";
import { settingBehaviorReader } from "../pilot/settings-behavior.ts";
import { type MappedSetting, SETTING_MAP } from "../pilot/settings-map.ts";
import { configurationReferenceReader } from "../pilot/settings-reference.ts";
import { changedPathsReader, type EvidenceReader } from "../readers.ts";
import {
  AuthorityChanged,
  authorityStill,
  type PreparedRun,
  runCheck,
  withAuthority,
} from "../run.ts";
import { buildSnapshot } from "../snapshot.ts";
import type { InterventionFact, StoredSettlement } from "../store/facts.ts";
import { normalizeScope } from "../store/identity.ts";
import type { RecheckRecord } from "../store/records.ts";
import { sourceOf } from "./choose.ts";
import { changeAt } from "./commits.ts";
import { changedCases, rebuildStudy, type StepCode } from "./execute.ts";
import type { StudyHost } from "./host.ts";
import { settledReport } from "./pairs.ts";
import type { CaseName } from "./prepare.ts";
import { compareProbes, type SettingFacts } from "./probes.ts";
import type { SealedStudy } from "./seal.ts";
import { caseNameOf } from "./select.ts";
import { readStudy, type Study } from "./study-file.ts";

const BEHAVIOR = "setting_behavior";

type RecheckCode =
  | StepCode
  | "unknown-case"
  | "no-report"
  | "no-evidence"
  | "range"
  | "unknown-intervention"
  | "other-scope";

export interface Asked {
  case: string;
  /** The commit that corrected it. */
  corrected: string;
  /** The intervention to record the result for; none is recorded without one. */
  intervention?: string | undefined;
}

export interface Rechecked {
  study: string;
  case: string;
  corrected: string;
  coverage: RecheckRecord["coverage"];
  gap: string | null;
  settings: { setting: string; probes: RecheckRecord["probes"] }[];
  /** Whether a recheck was recorded. */
  recorded: boolean;
}

/** The settings a snapshot's evidence observed. */
function settingsIn({ contents }: CaseSnapshot): SettingFacts[] {
  const text = contents.get(BEHAVIOR);
  return text === undefined ? [] : JSON.parse(text).settings;
}

/** The map's settings of the past case, each supplied with every value it was given then as well. */
function probedAgain(before: readonly SettingFacts[]): MappedSetting[] {
  const given = new Map(
    before.map(({ setting, runs }) => [
      setting,
      runs.flatMap(({ value }) => (value === undefined ? [] : [value])),
    ]),
  );
  return SETTING_MAP.flatMap((setting) => {
    const values = given.get(setting.name);
    if (values === undefined) return [];
    const [first, second, ...rest] = setting.supplied;
    const known = new Set([...setting.supplied].map(canonicalJson));
    const more = values.filter((one) => !known.has(canonicalJson(one)));
    return [{ ...setting, supplied: [first, second, ...rest, ...more] }];
  });
}

/** Readers that look at the settings of the past case, whether or not the corrected commit edits them. */
function readersFor(
  runner: CheckRunner,
  map: readonly MappedSetting[],
): EvidenceReader[] {
  const all = async () => ok([...map]);
  return [
    changedPathsReader,
    configurationReferenceReader(map, all),
    settingBehaviorReader(runner, map, all),
  ];
}

/** The case of the study that `name` is, when it probed settings. */
function caseOf(
  { record }: SealedStudy,
  name: string,
): Outcome<CaseName, "unknown-case"> {
  const found = record.cases.find(
    (one) =>
      one.case === name && one.inputs.some(({ reader }) => reader === BEHAVIOR),
  );
  return found === undefined
    ? failed(
        "unknown-case",
        `the study has no case ${name} that probed a machine setting`,
      )
    : ok({ instance: found.instance, case: name });
}

/** Freeze what the same probes find at `corrected`, under the past case's own scope. */
async function correctedCase(
  { study, run, runner, snapshot }: Past,
  corrected: string,
): Promise<Outcome<CaseSnapshot, "range" | "no-evidence" | "blocked">> {
  const source = sourceOf(study);
  const change = await changeAt(source, corrected);
  if (!change.ok) return change;
  const { manifest } = snapshot;
  const checked = withAuthority(runner, () => {
    if (runner.identity !== run.input.runner)
      return failed(
        "not-confined",
        "the runner is not the one this study was prepared with",
      );
    const authority = authorityStill(run);
    return authority.ok ? ok(undefined) : authority;
  });
  let built: Awaited<ReturnType<typeof buildSnapshot>>;
  try {
    built = await buildSnapshot(
      {
        study: manifest.study,
        instance: manifest.instance,
        case: caseNameOf(corrected),
        repository: manifest.repository,
        base: change.value.base,
        head: corrected,
        scope: manifest.scope,
        observedAt: manifest.observedAt,
        required: manifest.evidence.map(({ id }) => id),
      },
      source,
      readersFor(checked, probedAgain(settingsIn(snapshot))),
      run.input.policy,
    );
  } catch (error) {
    if (error instanceof AuthorityChanged)
      return failed("blocked", error.failure.reason, error.failure);
    throw error;
  }
  return built.ok
    ? built
    : failed("no-evidence", built.failure.reason, built.failure);
}

/** The intervention to record for, whose scope has to be one of the settings that were probed. */
function interventionOf(
  { store }: SealedStudy,
  key: string | undefined,
  settings: readonly SettingFacts[],
  nowMs: number,
): Outcome<InterventionFact | null, "unknown-intervention" | "other-scope"> {
  if (key === undefined) return ok(null);
  const fact = store
    .facts(nowMs)
    .interventions.find((intervention) => intervention.key === key);
  if (fact === undefined)
    return failed("unknown-intervention", `no intervention ${key}`);
  const scope = normalizeScope(fact.goal.scope);
  return settings.some(({ setting }) => normalizeScope(setting) === scope)
    ? ok(fact)
    : failed(
        "other-scope",
        `the intervention is about ${fact.goal.scope}, which the case did not probe`,
      );
}

/** Record what was found of the intervention's own setting. */
function recordFor(
  { store }: SealedStudy,
  { key, goal }: InterventionFact,
  { corrected, coverage, gap, settings }: Omit<Rechecked, "recorded">,
  nowMs: number,
) {
  const scope = normalizeScope(goal.scope);
  const own = settings.find(({ setting }) => normalizeScope(setting) === scope);
  return store.record({
    version: 1,
    type: "recheck",
    intervention: key,
    at: isoFromMs(nowMs),
    revision: corrected,
    scope: goal.scope,
    source: "historical-replay",
    coverage,
    gap,
    probes: own?.probes ?? [],
  } satisfies RecheckRecord);
}

/** What the corrected commit could not give, which leaves nothing to compare. */
function coverageOf({
  manifest,
}: CaseSnapshot): Pick<Rechecked, "coverage" | "gap"> {
  const gaps = manifest.evidence.filter(({ gap }) => gap !== null);
  if (gaps.length === 0) return { coverage: "complete", gap: null };
  return {
    coverage: gaps.every(({ coverage }) => coverage === "unavailable")
      ? "unavailable"
      : "partial",
    gap: gaps.map(({ id, gap }) => `${id}: ${gap}`).join("; "),
  };
}

/** A case of a sealed study as it was, and what is needed to look at another commit the same way. */
interface Past {
  study: Study;
  run: PreparedRun;
  runner: CheckRunner;
  snapshot: CaseSnapshot;
  /** What its check settled. */
  report: StoredSettlement;
}

/** Build the past case again and find what its check reported. */
async function pastCase(
  study: SealedStudy,
  host: StudyHost,
  name: string,
): Promise<Outcome<Past, RecheckCode>> {
  const { sealed, store } = study;
  const about = caseOf(study, name);
  if (!about.ok) return about;
  const facts = store.facts(host.now());
  const report = settledReport(facts, sealed.id, about.value, "check");
  if (report?.reportDigest == null)
    return failed("no-report", `no check of ${name} completed in this study`);
  const file = readStudy(sealed.file);
  if (!file.ok) return file;
  const ready = await rebuildStudy(sealed, host, about.value);
  if (!ready.ok) return ready;
  const { runs, runner } = ready.value;
  const { instance } = about.value;
  const [run] = runs;
  const [only] = run?.cases ?? [];
  const own = sealed.runs.find((one) => one.instance === instance);
  return run === undefined ||
    only === undefined ||
    changedCases(run, own).length > 0
    ? failed("changed", `the evidence of ${name} is not what was sealed`)
    : ok({ study: file.value, run, runner, snapshot: only.snapshot, report });
}

/** Both probes of every setting of the past case, as they come out at `corrected`. */
async function compareAt(
  past: Past,
  corrected: string,
): Promise<
  Outcome<Pick<Rechecked, "coverage" | "gap" | "settings">, RecheckCode>
> {
  const { run, runner, report } = past;
  const frozen = await correctedCase(past, corrected);
  if (!frozen.ok) return frozen;
  const before = settingsIn(past.snapshot);
  const covered = coverageOf(frozen.value);
  if (covered.coverage !== "complete") {
    const settings = before.map(({ setting }) => ({ setting, probes: [] }));
    return ok({ ...covered, settings });
  }
  const authority = authorityStill(run);
  if (!authority.ok) return failed("blocked", authority.failure.reason);
  const check = await runCheck({ prepared: run, runner }, frozen.value);
  if (!check.ok) return failed("no-evidence", check.failure.reason);
  const now = new Map(
    settingsIn(frozen.value).map((facts) => [facts.setting, facts]),
  );
  const causes = (setting: string) =>
    report.findings
      .filter(({ scope }) => normalizeScope(scope) === normalizeScope(setting))
      .map(({ cause }) => cause);
  return ok({
    ...covered,
    settings: before.map((facts) => ({
      setting: facts.setting,
      probes: compareProbes(
        facts,
        now.get(facts.setting),
        check.value.findings,
        causes(facts.setting),
      ),
    })),
  });
}

/** Compare the past case with what is observed at the corrected commit, setting by setting. */
export async function recheckCase(
  study: SealedStudy,
  host: StudyHost,
  { case: name, corrected, intervention }: Asked,
): Promise<Outcome<Rechecked, RecheckCode>> {
  const past = await pastCase(study, host, name);
  if (!past.ok) return past;
  const settings = settingsIn(past.value.snapshot);
  const wanted = interventionOf(study, intervention, settings, host.now());
  if (!wanted.ok) return wanted;
  const compared = await compareAt(past.value, corrected);
  if (!compared.ok) return compared;
  const found = {
    study: study.sealed.id,
    case: name,
    corrected,
    ...compared.value,
  };
  if (wanted.value === null) return ok({ ...found, recorded: false });
  const recorded = recordFor(study, wanted.value, found, host.now());
  return recorded.ok ? ok({ ...found, recorded: true }) : recorded;
}
