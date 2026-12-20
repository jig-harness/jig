/**
 * Reads the study a host trusts: one private YAML file outside every Git
 * working tree. Its `procedures` section says what runs, and is the resolver's
 * (`resolve/`). Its `study` section says over which changes, how many, and
 * what would count as enough, and is read here. A key nobody knows is refused,
 * so a misspelled one cannot quietly leave a value at another.
 *
 * `pilot/study/study.template.yaml` is an example with the values the
 * [pilot protocol](../../../docs/procedure-pilot.md) fixes.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { byCodeUnit } from "../../../plugin/shared/code-unit-order.ts";
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { type Infer, matches, s } from "../../../plugin/shared/shapes.ts";
import { isCalendarDate, parseMs } from "../../../plugin/shared/time.ts";
import { canonicalJson, sha256 } from "../canonical.ts";
import { filePlaceProblem } from "../grants.ts";
import { readTrustedStudyFile } from "../resolve/resolve.ts";
import { parseStudyProcedures } from "../resolve/schema.ts";
import type {
  CatalogPin,
  LocalCatalogSource,
  ResolvedProcedure,
} from "../resolve/types.ts";
import { parseStrictYaml } from "../resolve/yaml.ts";
import { badField } from "../store/records.ts";

const closed = { additionalProperties: false } as const;
const text = (maxLength = 1_000) => s.string({ minLength: 1, maxLength });
const commit = () => s.string({ pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" });
const commits = () => s.array(commit(), { maxItems: 2_000, uniqueItems: true });

const criteriaShape = s.object(
  {
    /** Complete ordinary pairs a verdict needs. */
    minimum_pairs: s.integer({ minimum: 1, maximum: 2_000 }),
    /** False alarms the judge may introduce. */
    most_introduced_alarms: s.integer({ minimum: 0, maximum: 2_000 }),
    /** Confirmed additions that would justify a further look at the judge. */
    least_additions: s.integer({ minimum: 0, maximum: 2_000 }),
  },
  closed,
);

const knownShape = s.object(
  {
    instance: text(64),
    /** Heads of changes known to hold a problem the procedure looks for. */
    incidents: commits(),
    /** Heads of changes a person verified to hold none. */
    clean: commits(),
    /** Comparisons from anywhere in the object store. */
    controls: s.array(s.object({ base: commit(), head: commit() }, closed), {
      maxItems: 200,
    }),
  },
  closed,
);

const sectionShape = s.object(
  {
    version: s.literal(1),
    repository: s.string({
      pattern: "^[A-Za-z0-9_-]{1,100}/[A-Za-z0-9._-]{1,100}$",
    }),
    git_dir: text(),
    observed_at: text(64),
    range: s.object(
      {
        end: commit(),
        base: commit(),
        count: s.integer({ minimum: 1, maximum: 2_000 }),
      },
      closed,
    ),
    seed: s.string({ pattern: "^[A-Za-z0-9._-]{1,64}$" }),
    sample: s.integer({ minimum: 1, maximum: 500 }),
    criteria: criteriaShape,
    run_minutes: s.integer({ minimum: 1, maximum: 10_080 }),
    catalogs: s.array(
      s.object({ repository: text(), git_dir: text() }, closed),
      { maxItems: 16 },
    ),
    ci_run_archive: s.nullable(text()),
    model_knowledge_ends: s.nullable(text(10)),
    grader: s.nullable(text(200)),
    sensitive: s.array(text(), { maxItems: 200 }),
    development: commits(),
    known: s.array(knownShape, { maxItems: 16 }),
    exclude: s.array(
      s.object(
        { instance: text(64), head: commit(), reason: text(500) },
        closed,
      ),
      { maxItems: 2_000 },
    ),
  },
  closed,
);

/** The numbers the pilot protocol fixes (docs/procedure-pilot.md). */
const PROTOCOL = {
  seed: "pilot-v1",
  sample: 30,
  range: {
    end: "798f8b3f1c6648dcc5431ab5128c7ddee6328eda",
    base: "d0658a99a7cc0878c174fb8d9dcaa511cd42940d",
    count: 500,
  },
  criteria: {
    minimum_pairs: 20,
    most_introduced_alarms: 1,
    least_additions: 2,
  },
} as const;

const PILOT_TIMEOUT_MS = 5 * 60_000;
const PILOT_ROOT = join(import.meta.dir, "..", "pilot");
const PILOT_STUDY = join(PILOT_ROOT, "study");
const PILOT_CATALOG = join(PILOT_ROOT, "catalog", "ci", "efficiency");

type PilotSettings = ResolvedProcedure["requested"]["executableSettings"];

interface PilotProcedure {
  origin: ResolvedProcedure["provenance"]["origin"];
  qualifiedName: string;
  settings: PilotSettings;
  program: readonly { path: string; sha256: string }[];
  instructions: { path: string; sha256: string };
}

const pilotFile = (root: string, path: string) => ({
  path,
  sha256: sha256(readFileSync(join(root, path))),
});

const pilotSettings = (
  name: string,
  paths: readonly string[],
  context: readonly string[],
  metric: string,
): PilotSettings => ({
  version: 1,
  name,
  requires: { procedure_api: 1 },
  triggers: ["manual"],
  selection: { source: "changes", paths: [...paths] },
  context: [...context],
  check: { runtime: "bun" },
  agent: { profile: "investigator" },
  access: ["judge.send", "snapshot.read"],
  budget: {
    timeoutMs: PILOT_TIMEOUT_MS,
    checkTimeoutMs: PILOT_TIMEOUT_MS,
    judgeTimeoutMs: PILOT_TIMEOUT_MS,
    inputTokens: null,
    outputTokens: null,
    procedureMicros: null,
  },
  outputs: ["local"],
  outcomes: { metric },
  parameters: {},
});

/** What the pilot protocol fixes for its two procedures: origin, name, settings, executable inputs and prompt. */
const PILOT_PROCEDURES: Readonly<Record<string, PilotProcedure>> = {
  "service-tests": {
    origin: "catalog",
    qualifiedName: "ci/efficiency",
    settings: pilotSettings(
      "ci/efficiency",
      ["**"],
      ["changed_paths", "test_ownership", "validation_plan", "workflow_scope"],
      "runner_minutes_per_merge",
    ),
    program: ["check.ts", "evidence.ts", "findings.ts"].map((path) =>
      pilotFile(PILOT_CATALOG, path),
    ),
    instructions: pilotFile(PILOT_CATALOG, "judge.md"),
  },
  "machine-defaults": {
    origin: "inline",
    qualifiedName: "docs/defaults",
    settings: pilotSettings(
      "docs/defaults",
      ["plugin/**", "packages/harness/src/gc/**"],
      ["changed_paths", "configuration_reference", "setting_behavior"],
      "claim_matches_behavior",
    ),
    program: [pilotFile(PILOT_STUDY, "defaults.ts")],
    instructions: pilotFile(PILOT_STUDY, "defaults.md"),
  },
};

const PROCEDURE_DEPARTURES = [
  "procedures",
  "source",
  "settings",
  "selection",
  "timeout",
  "profile",
  "check",
  "prompt",
] as const;

/** The parts of one procedure's settings that are not the pilot's, added to `found`. */
function settingsDepartures(
  settings: PilotSettings,
  pilot: PilotSettings,
  found: Set<string>,
): void {
  if (
    canonicalJson(settings.selection.paths) !==
    canonicalJson(pilot.selection.paths)
  )
    found.add("selection");
  if (
    settings.budget.timeoutMs !== pilot.budget.timeoutMs ||
    settings.budget.checkTimeoutMs !== pilot.budget.checkTimeoutMs ||
    settings.budget.judgeTimeoutMs !== pilot.budget.judgeTimeoutMs
  )
    found.add("timeout");
  if (settings.agent?.profile !== pilot.agent?.profile) found.add("profile");
  const rest: PilotSettings = {
    ...settings,
    selection: {
      source: settings.selection.source,
      paths: pilot.selection.paths,
    },
    budget: {
      ...settings.budget,
      timeoutMs: pilot.budget.timeoutMs,
      checkTimeoutMs: pilot.budget.checkTimeoutMs,
      judgeTimeoutMs: pilot.budget.judgeTimeoutMs,
    },
    agent: pilot.agent,
  };
  if (canonicalJson(rest) !== canonicalJson(pilot)) found.add("settings");
}

/** The executable inputs and source of one procedure that are not the pilot's, added to `found`. */
function assetDepartures(
  procedure: ResolvedProcedure,
  pilot: PilotProcedure,
  found: Set<string>,
): void {
  const program = procedure.executableAssets.program.map(
    ({ path, sha256: digest }) => ({ path, sha256: digest }),
  );
  if (canonicalJson(program) !== canonicalJson(pilot.program))
    found.add("check");
  const instructions =
    procedure.executableAssets.instructions === null
      ? null
      : {
          path: procedure.executableAssets.instructions.path,
          sha256: procedure.executableAssets.instructions.sha256,
        };
  if (canonicalJson(instructions) !== canonicalJson(pilot.instructions))
    found.add("prompt");
  if (
    procedure.provenance.origin !== pilot.origin ||
    procedure.provenance.qualifiedName !== pilot.qualifiedName
  )
    found.add("source");
}

/** The parts of a study's procedures that are not the pilot protocol's, with their source, settings, executable inputs and prompt. */
export function procedureDepartures(
  procedures: readonly ResolvedProcedure[],
): string[] {
  const found = new Set<string>();
  const names = procedures.map(({ id }) => id).sort(byCodeUnit);
  const expected = Object.keys(PILOT_PROCEDURES).sort(byCodeUnit);
  if (canonicalJson(names) !== canonicalJson(expected)) found.add("procedures");
  for (const procedure of procedures) {
    const pilot = PILOT_PROCEDURES[procedure.id];
    if (pilot === undefined) continue;
    settingsDepartures(
      procedure.requested.executableSettings,
      pilot.settings,
      found,
    );
    assetDepartures(procedure, pilot, found);
  }
  return PROCEDURE_DEPARTURES.filter((name) => found.has(name));
}

/** The parts of a study that are not the pilot protocol's, in the study section and in its procedures. A verdict over such a study is its own. */
export const departures = (
  study: Pick<Study, keyof typeof PROTOCOL>,
  procedures?: readonly ResolvedProcedure[],
): string[] => [
  ...(Object.keys(PROTOCOL) as (keyof typeof PROTOCOL)[]).filter(
    (name) => canonicalJson(study[name]) !== canonicalJson(PROTOCOL[name]),
  ),
  ...(procedures === undefined ? [] : procedureDepartures(procedures)),
];

export type Criteria = Infer<typeof criteriaShape>;
export type Known = Infer<typeof knownShape>;
type Section = Infer<typeof sectionShape>;

export interface Study extends Omit<Section, "catalogs"> {
  /** The study's own file. Its assets lie beside it. */
  file: string;
  /** The enabled procedure instances, in the file's order. */
  instances: string[];
  /** The catalogs the procedures are pinned to. */
  pins: CatalogPin[];
  /** Where each lies on this machine. */
  catalogs: LocalCatalogSource[];
}

const invalid = (why: string) => failed("invalid-study", why);

/** The first head that stands for two things at once in one procedure; `null` when none does. */
function twiceIn(
  { instance, incidents, clean, controls }: Known,
  development: readonly string[],
): string | null {
  const seen = new Set<string>();
  const heads = [
    ...development,
    ...incidents,
    ...clean,
    ...controls.map(({ head }) => head),
  ];
  for (const head of heads) {
    if (seen.has(head))
      return `${head} has two roles in ${instance}: a change is a development case, an incident, a clean change or a control`;
    seen.add(head);
  }
  return null;
}

/** What is wrong with a section that has its shape; `null` when nothing is. */
function sectionProblem(
  { observed_at, model_knowledge_ends, known, exclude, development }: Section,
  instances: readonly string[],
): string | null {
  if (!Number.isFinite(parseMs(observed_at)))
    return "study.observed_at is not an instant, such as 2026-01-02T03:04:05Z";
  if (model_knowledge_ends !== null && !isCalendarDate(model_knowledge_ends))
    return "study.model_knowledge_ends is not a date, such as 2026-01-02";
  const named = [...known, ...exclude].map(({ instance }) => instance);
  const stranger = named.find((instance) => !instances.includes(instance));
  if (stranger !== undefined)
    return `the study speaks of ${stranger}, which is no procedure it enables`;
  const listed = known.map(({ instance }) => instance);
  const twice = listed.find((instance, at) => listed.indexOf(instance) < at);
  if (twice !== undefined) return `study.known names ${twice} twice`;
  return (
    known
      .map((one) => twiceIn(one, development))
      .find((problem) => problem !== null) ?? null
  );
}

/** The study section of `raw`, or why it is none. */
function sectionOf(
  raw: unknown,
  instances: readonly string[],
): Outcome<Section, "invalid-study"> {
  const section = isMapping(raw) ? raw.study : undefined;
  if (!isMapping(section))
    return invalid("the file has no study section beside its procedures");
  if (!matches(sectionShape, section))
    return invalid(`study.${badField(sectionShape, section)}`);
  const problem = sectionProblem(section, instances);
  return problem === null ? ok(section) : invalid(problem);
}

/** Read the study at `path`. */
export function readStudy(path: string): Outcome<Study, "invalid-study"> {
  const file = resolve(path);
  const place = filePlaceProblem(file);
  if (place !== null) return invalid(`${file} ${place}`);
  const read = readTrustedStudyFile(file);
  if (!read.ok) return invalid(read.failure.reason);
  const procedures = parseStudyProcedures(read.value, "study.yaml");
  if (!procedures.ok) return invalid(procedures.failure.reason);
  const parsed = parseStrictYaml(read.value, "study.yaml");
  if (!parsed.ok) return invalid(parsed.failure.reason);
  const instances = procedures.value.enabled.map(({ id }) => id);
  const section = sectionOf(parsed.value, instances);
  if (!section.ok) return section;
  const at = (place: string) => resolve(dirname(file), place);
  const { git_dir, ci_run_archive, catalogs } = section.value;
  return ok({
    ...section.value,
    file,
    instances,
    pins: [...procedures.value.catalogs.values()],
    git_dir: at(git_dir),
    ci_run_archive: ci_run_archive === null ? null : at(ci_run_archive),
    catalogs: catalogs.map(({ repository, git_dir: gitDir }) => ({
      repository,
      gitDir: at(gitDir),
    })),
  });
}
