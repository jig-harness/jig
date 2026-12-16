/**
 * The evidence reader that sets a simulated selection beside the workflow
 * that was to run it. For each suite the change selects it names the job that
 * runs it, or says that none does, or that it cannot tell.
 *
 * Every answer is about an ordinary run of the workflow for a pull request,
 * one that is neither held back by a label nor a mirror of an earlier run.
 * Whether this change's run was one, and whether it happened at all, is under
 * `execution`, which stays unknown without archived records that are this
 * change's (`ci-run-archive.ts`). What a narrower selection would have saved
 * is never known from one run.
 */
import {
  ownTestDirs,
  runsWholeSuite,
} from "../../../scripts/area-validation.ts";
import { matchesGlob } from "../../../plugin/shared/glob.ts";
import { failed, type Outcome } from "../../../plugin/shared/outcome.ts";
import type { CaseInput } from "../contract.ts";
import type { ChangedPath, History } from "../history.ts";
import type { EvidenceReader, ReaderResult } from "../readers.ts";
import {
  type Execution,
  type ExpectedJob,
  recordedRun,
} from "./ci-run-archive.ts";
import { type Routing, routingOf } from "./routing.ts";
import { neededLegs } from "./workflow-commands.ts";
import { type Condition, conditionText } from "./workflow-conditions.ts";
import {
  readWorkflow,
  type TestStep,
  type Workflow,
  type WorkflowJob,
} from "./workflow-jobs.ts";
import { legNames, legsIn, legValue, nameParts } from "./workflow-legs.ts";

const WORKFLOW = ".github/workflows/gates.yml";
const MOST_WORKFLOW_BYTES = 1024 * 1024;
/** GitHub compares a path filter with no more changed files than this. */
const MOST_FILTERED = 300;

/** What the workflow's `pull_request` event says of the change's paths. */
type Filter =
  /** The workflow does not wait for pull requests. */
  | "no-event"
  /** It does, whatever the paths. */
  | "any-path"
  /** Its path filter lets the change through. */
  | "some-path"
  /** Its path filter keeps the change out. */
  | "no-path"
  /** It has a filter that the two commits do not settle. */
  | "unknown";

/** Whether a filter's pattern has only the wildcards GitHub and this repository's globs read alike. */
const isPlain = (pattern: unknown): pattern is string =>
  typeof pattern === "string" && /^!?[^!?+[\]{}\\]+$/.test(pattern);

/** Whether the last pattern of `paths` that matches a path takes it in, for any of `names`. */
const includesAny = (names: string[], patterns: string[]): boolean =>
  names.some(
    (name) =>
      patterns.findLast((one) =>
        matchesGlob(name, one.replace(/^!/, "")),
      )?.[0] !== "!" && patterns.some((one) => matchesGlob(name, one)),
  );

/** Whether the filter lets a change of `names` through; null when its patterns are beyond what is read here. */
function letsThrough(
  names: string[],
  { paths, "paths-ignore": ignored }: Record<string, unknown>,
): boolean | null {
  const patterns: unknown = paths ?? ignored;
  if (
    !Array.isArray(patterns) ||
    !patterns.every(isPlain) ||
    names.length > MOST_FILTERED ||
    (paths !== undefined && ignored !== undefined)
  )
    return null;
  return paths === undefined
    ? !names.every((name) => patterns.some((one) => matchesGlob(name, one)))
    : includesAny(names, patterns);
}

/** The events of a pull request that a push to it sends. */
const PUSHED = ["opened", "synchronize"];

/** Whether an event with these `types` starts the workflow for a push to the pull request. */
const takesPushes = (types: unknown): boolean =>
  types === undefined ||
  (Array.isArray(types) && PUSHED.every((type) => types.includes(type)));

/** What the path filter of `event` makes of `changes`. */
function pathFilter(
  event: Record<string, unknown>,
  changes: ChangedPath[],
): Filter {
  // Whether GitHub looks at a rename's former name is not documented, so it has to make no difference.
  const now = changes.map(({ path }) => path);
  const former = changes.flatMap(({ from }) => from ?? []);
  const through = letsThrough(now, event);
  if (through === null || through !== letsThrough([...now, ...former], event))
    return "unknown";
  return through ? "some-path" : "no-path";
}

function filterOf(
  event: Workflow["pullRequest"],
  changes: ChangedPath[],
): Filter {
  if (event === null) return "no-event";
  const { types, paths, "paths-ignore": ignored, ...others } = event;
  if (Object.keys(others).length > 0 || !takesPushes(types)) return "unknown";
  return paths === undefined && ignored === undefined
    ? "any-path"
    : pathFilter(event, changes);
}

/** Whether something holds for the change; null when that is not known. */
type Holds = boolean | null;

type LegCondition = Extract<Condition, { kind: "leg" }>;

const isLeg = (condition: Condition): condition is LegCondition =>
  condition.kind === "leg";

/** Whether two texts are the same to a workflow's `==`, which does not look at case. */
const alike = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

/** Whether the legs that meet `wanted`, all of it together, are enough for the step to run all it runs; null when only some of those it needs do. */
function holdsForLegs(
  wanted: LegCondition[],
  { runs, legs: those }: TestStep,
  { matrix }: Routing,
): Holds {
  const legs = legsIn(those, matrix);
  if (legs === null) return null;
  const met = neededLegs(runs, legs).map((group) =>
    group.some((leg) =>
      wanted.every(({ key, value }) => alike(legValue(leg, key), value)),
    ),
  );
  if (met.every(Boolean)) return true;
  return met.some(Boolean) ? null : false;
}

/** Whether `condition` holds in an ordinary pull-request run of the change. */
function holds(
  condition: Exclude<Condition, LegCondition>,
  routing: Routing,
): Holds {
  switch (condition.kind) {
    case "area":
      return routing.areas.includes(condition.area);
    case "event":
      return alike(condition.event, "pull_request");
    case "not-held":
    case "not-mirrored":
      return true;
    case "never":
      return false;
    case "unknown":
      return null;
  }
}

/** Whether each part of what a step waits for holds, with the text of it. */
function conditionsOf(step: TestStep, routing: Routing): [Holds, string][] {
  const wanted = step.when.filter(isLeg);
  const others = step.when.filter((one) => !isLeg(one));
  return [
    ...others.map((one): [Holds, string] => [
      holds(one, routing),
      conditionText(one),
    ]),
    ...(wanted.length === 0
      ? []
      : [
          [
            holdsForLegs(wanted, step, routing),
            wanted.map(conditionText).join(" && "),
          ] as [Holds, string],
        ]),
  ];
}

/** One suite the change selects, and the directories of a separate one. */
interface Suite {
  suite: string;
  dirs: string[] | null;
}

const GATE_SET = "gate-set";

/** The suites the simulated selection asks for: the gate set's test legs, and each separate suite that is owed. */
function selectedSuites({ matrix, areas, catalog }: Routing): Suite[] {
  const tested = matrix.include.some(({ part }) => part === "tests");
  const separate = areas.filter(
    (id) => catalog.areas[id]?.validation?.separateSuite === true,
  );
  return [
    ...(tested ? [{ suite: GATE_SET, dirs: null }] : []),
    ...separate.map((id) => ({
      suite: id,
      dirs: ownTestDirs(catalog.areas[id]),
    })),
  ];
}

/** Whether one of `paths` holds the directory `dir`; null when they only reach into it. */
function covers(paths: string[], dir: string): Holds {
  if (paths.some((path) => dir.startsWith(path))) return true;
  return paths.some((path) => path.startsWith(dir)) ? null : false;
}

/** Whether `paths` hold every one of `dirs`; null when they hold a part of them. */
function coversAll(paths: string[], dirs: string[]): Holds {
  const covered = dirs.map((dir) => covers(paths, dir));
  if (covered.every((one) => one === true)) return true;
  return covered.every((one) => one === false) ? false : null;
}

/** Whether `step` runs all of `suite`; null when it runs a part, or when what it runs cannot be told. */
function runsSuite(
  { runs }: TestStep,
  { dirs }: Suite,
  routing: Routing,
): Holds {
  if (runs.of === "unknown") return null;
  if (runs.of === "paths")
    return dirs === null ? false : coversAll(runs.paths, dirs);
  // The gate set holds a separate suite only where it runs everything and leaves none out.
  return (
    dirs === null ||
    (runs.withSeparate &&
      (runs.of === "every-gate" || runsWholeSuite(routing.matrix)))
  );
}

/** What comes of one suite in an ordinary run. */
interface SuiteState {
  suite: string;
  state: "runs" | "skipped" | "no-job" | "unknown";
  job?: string;
  because?: string;
  /** The other jobs that run it too, or may. */
  also?: string[];
}

/** How near a state is to the suite having run: the nearest of several steps counts. */
const NEARNESS: SuiteState["state"][] = [
  "runs",
  "unknown",
  "skipped",
  "no-job",
];

/** What comes of `suite` in `step`; null when the step does not run it. A step that may run any test says nothing of one when it does not run for the change. */
function inStep(
  suite: Suite,
  step: TestStep,
  routing: Routing,
): SuiteState | null {
  const whole = runsSuite(step, suite, routing);
  if (whole === false) return null;
  const said = { suite: suite.suite, job: step.job };
  const waits = conditionsOf(step, routing);
  const stops = waits.find(([one]) => one === false);
  if (stops !== undefined)
    return whole === null
      ? null
      : { ...said, state: "skipped", because: stops[1] };
  if (whole === null)
    return {
      ...said,
      state: "unknown",
      because:
        step.runs.of === "unknown" ? step.runs.because : "a part of the suite",
    };
  const open = waits.find(([one]) => one === null);
  return open === undefined
    ? { ...said, state: "runs" }
    : { ...said, state: "unknown", because: open[1] };
}

const FILTERED: Partial<Record<Filter, Pick<SuiteState, "state" | "because">>> =
  {
    "no-event": { state: "skipped", because: "event" },
    "no-path": { state: "skipped", because: "paths" },
    unknown: { state: "unknown", because: "the event's filters" },
  };

function stateOf(
  suite: Suite,
  workflow: Workflow,
  filter: Filter,
  routing: Routing,
): SuiteState {
  const kept = FILTERED[filter];
  if (kept !== undefined) return { suite: suite.suite, ...kept };
  const states = workflow.steps
    .map((step) => inStep(suite, step, routing))
    .filter((state) => state !== null)
    .sort((a, b) => NEARNESS.indexOf(a.state) - NEARNESS.indexOf(b.state));
  const [nearest] = states;
  if (nearest === undefined) return { suite: suite.suite, state: "no-job" };
  const jobs = new Set(
    workflow.steps
      .filter((step) => runsSuite(step, suite, routing) !== false)
      .map(({ job }) => job)
      .filter((job) => job !== nearest.job),
  );
  return jobs.size === 0 ? nearest : { ...nearest, also: [...jobs] };
}

/** What a step runs, as the evidence names it. */
function suiteNames({ runs }: TestStep): string[] {
  switch (runs.of) {
    case "routed-gates":
      return [GATE_SET];
    case "every-gate":
      return ["every-test"];
    case "paths":
      return runs.paths;
    case "unknown":
      return ["unknown"];
  }
}

/** The execution as the evidence states it, with what stays unknown. No record says whether somebody asked for a full run. */
const executionFacts = (execution: Execution) => ({
  ...execution,
  unknown: [
    ...(execution.state === "recorded" ? [] : ["held", "mirrored"]),
    "deliberately-full",
    "savings",
  ],
});

/** What the archived records of the job `id` have to match. */
const expectedJob = (
  id: string,
  { name, matrix, legs, needs }: WorkflowJob,
  routing: Routing,
): ExpectedJob => ({
  parts: nameParts(id, name, matrix),
  needs,
  legs: matrix ? legNames(id, name, legsIn(legs, routing.matrix)) : "one",
});

async function readText(
  history: History,
  path: string,
): Promise<Outcome<Workflow, "unavailable">> {
  const what = "the workflow at the head";
  const file = await history.readFile("head", path, MOST_WORKFLOW_BYTES);
  if (!file.ok)
    return failed(
      "unavailable",
      `${what} is ${file.failure.code === "not-found" ? "missing" : "unreadable"}`,
      file.failure.cause ?? file.failure,
    );
  if (file.value.truncated)
    return failed("unavailable", `${what} is not of a size that is read`);
  const read = readWorkflow(new TextDecoder().decode(file.value.bytes));
  return read.ok
    ? read
    : failed(
        "unavailable",
        `${what} is ${read.failure.reason}`,
        read.failure.cause,
      );
}

/** What a workflow reader is made for. */
export interface WorkflowOptions {
  /** The workflow's path. */
  workflow?: string;
  /** The archive the host loaded, as its JSON says (`ci-run-archive.ts`); none when there is none. */
  archive?: unknown;
}

/** The jobs that run tests, the conditions each runs under, and what becomes of each selected suite. */
export function workflowScopeReader({
  workflow: path = WORKFLOW,
  archive = null,
}: WorkflowOptions = {}): EvidenceReader {
  return {
    name: "workflow_scope",
    version: "1",
    async read(history: History, input: CaseInput): Promise<ReaderResult> {
      const read = await readText(history, path);
      if (!read.ok)
        return { coverage: "unavailable", gap: read.failure.reason };
      const routed = await routingOf(history);
      if (!routed.ok)
        return { coverage: "unavailable", gap: routed.failure.reason };
      const changes = await history.changedPaths();
      if (!changes.ok)
        return { coverage: "unavailable", gap: changes.failure.reason };
      const [workflow, routing] = [read.value, routed.value];
      const filter = filterOf(workflow.pullRequest, changes.value);
      const execution = recordedRun(archive, {
        repository: input.repository,
        base: history.base,
        head: history.head,
        tree: history.trees.head,
        workflow: path,
        jobs: new Map(
          [...workflow.jobs].map(([id, job]) => [
            id,
            expectedJob(id, job, routing),
          ]),
        ),
        hold: workflow.hold,
      });
      const facts = {
        workflow: path,
        events: workflow.events,
        pull_request: filter,
        jobs: workflow.steps.map((step) => ({
          job: step.job,
          suites: suiteNames(step),
          when: step.when.map(conditionText),
        })),
        suites: selectedSuites(routing).map((suite) =>
          stateOf(suite, workflow, filter, routing),
        ),
        execution: executionFacts(execution),
      };
      return routing.gap === null
        ? { coverage: "complete", facts }
        : { coverage: "partial", facts, gap: routing.gap };
    },
  };
}
