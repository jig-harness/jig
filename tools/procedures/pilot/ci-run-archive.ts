/**
 * Ties the archived records of one GitHub Actions run to one past change, or
 * says why none can be. What a change would select is a simulation; only the
 * records of its run say what ran, and one taken for another change's would
 * be worse than none.
 *
 * The host gathers the records and hands them over as JSON. Nothing here
 * reads a file or asks the network. An archive is
 *
 *     {"version": 1, "runs": [{
 *       "run": {"id": 123, "attempt": 1},
 *       "event": {"name": "pull_request", "label": null, "labels": ["area:ci"]},
 *       "pull_request": {"repository": "example/app", "base": "<commit>",
 *                        "head": "<commit>", "merged_as": "<commit>"},
 *       "merge": {"commit": "<commit>", "base": "<commit>",
 *                 "head": "<commit>", "tree": "<tree>"},
 *       "workflow": {"path": ".github/workflows/gates.yml",
 *                    "revision": "<commit>"},
 *       "jobs": [{"name": "gates", "conclusion": "success", "seconds": 5,
 *                 "run_id": 123, "run_attempt": 1}]
 *     }]}
 *
 * - `run` is GitHub's number of the run, and which attempt at it this is.
 * - `event` is what started the run: `label` the label of a `labeled` or
 *   `unlabeled` event and null for any other, `labels` all the pull request
 *   had then.
 * - `pull_request` names the base and head commits in the event, and
 *   `merged_as` the commit it later became on the base branch.
 * - `merge` is the commit the run checked out, GitHub's merge of the pull
 *   request into its base: both parents and its tree.
 * - `workflow` is the file that ran and the commit it was read from.
 * - `jobs` is every job under the name GitHub shows, with its conclusion, its
 *   duration in whole seconds, and the run and attempt it was part of.
 *
 * A squash-merged change is another commit than the one its run tested, so an
 * equal head proves nothing and is never there. A run is the change's only
 * when all of this holds:
 *
 * - a `pull_request` event started it, and the label and labels of that event
 *   are recorded;
 * - the pull request was merged as the change's commit, in this repository,
 *   and had the change's parent as its base;
 * - the run's merge has the change's parent as its base and the pull
 *   request's head as its other parent;
 * - the merge's tree is the tree of the change's commit, so the run tested
 *   the very files the change left, against the very commit it is compared
 *   with;
 * - the workflow is the one that is asked about, read from that merge;
 * - every job's record is of this one attempt at the run, and has ended;
 * - every job of the workflow has its records and no other job has any: one
 *   for a job without a matrix or one that was skipped as a whole, and
 *   otherwise exactly one for each leg, where the legs are those the workflow
 *   writes out or the simulated selection gives.
 *
 * A pull request merged after its base moved on fails the rules on its base
 * and tree, although its run may have tested the same edit. It stays unknown: the
 * files around the edit were others, and a selection depends on them. Two
 * runs of one change settle nothing either, since each could be the one that
 * let it merge. The host archives that one.
 */
import { isRecord } from "../../../lib/record.ts";
import { COMMIT_ID } from "../history.ts";

/** What the records of one job have to match. */
export interface ExpectedJob {
  /** The fixed parts of its display name in their order, with anything where the workflow has an expression between two. */
  parts: readonly string[];
  /** The jobs it waits for. */
  needs: readonly string[];
  /** The name of each leg; `one` without a matrix, and null when the legs are not known. */
  legs: "one" | readonly string[] | null;
}

/** What a run has to match. */
export interface ExpectedRun {
  repository: string;
  /** The change's parent and its own commit. */
  base: string;
  head: string;
  /** The tree of its own commit. */
  tree: string;
  /** The workflow's path. */
  workflow: string;
  jobs: ReadonlyMap<string, ExpectedJob>;
  /** The label that holds a run back; null when the workflow knows none. */
  hold: string | null;
}

/** What one job of the workflow came to over all its legs. */
export interface JobResult {
  job: string;
  /** The jobs it waited for. */
  needs: readonly string[];
  /** How many legs ended with each conclusion. */
  results: Record<string, number>;
  /** Their durations together; null when one is not recorded. */
  seconds: number | null;
}

export type Execution =
  /** `because` names each record that is missing or another change's. */
  | { state: "unknown"; because: string[] }
  | {
      state: "recorded";
      /** The pull request carried the hold label, so the heavy jobs were skipped. */
      held: boolean;
      /** Another label's event started the run, which then repeats an earlier run's result. */
      mirrored: boolean;
      jobs: JobResult[];
    };

const MOST_RUNS = 5_000;
const MOST_JOBS = 256;
const MOST_LABELS = 100;
const MOST_TEXT = 300;

const CONCLUSIONS: readonly unknown[] = [
  "success",
  "failure",
  "cancelled",
  "skipped",
  "timed_out",
  "neutral",
  "action_required",
  "stale",
  "startup_failure",
];

type Fields = Record<string, unknown>;

const fieldsOf = (value: unknown): Fields => (isRecord(value) ? value : {});

const isText = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && value.length <= MOST_TEXT;
const isCommit = (value: unknown): boolean =>
  isText(value) && COMMIT_ID.test(value);
const isCount = (value: unknown): boolean =>
  Number.isSafeInteger(value) && Number(value) > 0;
const isLabel = (value: unknown): boolean => value === null || isText(value);
const isLabels = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= MOST_LABELS && value.every(isText);

/** One field of a run: where it is, what it may be, and what it has to equal when that is given. */
interface Rule {
  part: string;
  field: string;
  fits: (value: unknown) => boolean;
  equals?: unknown;
}

/** The rules of every part but the jobs. */
function rulesFor(run: Fields, expected: ExpectedRun): Rule[] {
  const { base, head, tree } = expected;
  const rule = (
    part: string,
    field: string,
    fits: Rule["fits"],
    equals?: unknown,
  ): Rule => ({ part, field, fits, equals });
  return [
    rule("run", "id", isCount),
    rule("run", "attempt", isCount),
    rule("event", "name", isText, "pull_request"),
    rule("event", "label", isLabel),
    rule("event", "labels", isLabels),
    rule("pull_request", "repository", isText, expected.repository),
    rule("pull_request", "base", isCommit, base),
    rule("pull_request", "head", isCommit),
    rule("pull_request", "merged_as", isCommit, head),
    rule("merge", "commit", isCommit),
    rule("merge", "base", isCommit, base),
    rule("merge", "head", isCommit, fieldsOf(run.pull_request).head),
    rule("merge", "tree", isCommit, tree),
    rule("workflow", "path", isText, expected.workflow),
    rule("workflow", "revision", isCommit, fieldsOf(run.merge).commit),
  ];
}

/** How `run` breaks `rule`; null when it keeps it. */
function ruleFault(run: Fields, rule: Rule): string | null {
  const { part, field, fits, equals } = rule;
  if (!isRecord(run[part])) return `missing:${part}`;
  const value = fieldsOf(run[part])[field];
  if (!fits(value)) return `missing:${part}.${field}`;
  return equals === undefined || value === equals
    ? null
    : `mismatch:${part}.${field}`;
}

/** Whether `name` is the fixed `parts` in their order, with anything between two of them. */
function isNamed(name: string, parts: readonly string[]): boolean {
  const [first = "", ...between] = parts;
  const last = between.pop();
  if (last === undefined) return name === first;
  if (!name.startsWith(first) || !name.endsWith(last)) return false;
  const end = name.length - last.length;
  let at = first.length;
  for (const part of between) {
    const found = name.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return at <= end;
}

const isDuration = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

/** The job of the workflow that a record's name is of; null when that is none of them, or could be two. */
function jobNamed(name: unknown, jobs: ExpectedRun["jobs"]): string | null {
  if (!isText(name)) return null;
  const named = [...jobs].filter(([, { parts }]) => isNamed(name, parts));
  return named.length === 1 ? (named[0]?.[0] ?? null) : null;
}

/** What the recorded legs of one job came to. */
function resultOf(
  job: string,
  { needs }: ExpectedJob,
  legs: Fields[],
): JobResult {
  const results: Record<string, number> = {};
  for (const { conclusion } of legs) {
    const ended = String(conclusion);
    results[ended] = (results[ended] ?? 0) + 1;
  }
  const took = legs.map(({ seconds }) => seconds).filter(isDuration);
  return {
    job,
    needs,
    results,
    seconds:
      took.length === legs.length
        ? took.reduce((sum, seconds) => sum + seconds, 0)
        : null,
  };
}

/** How the names of a job's records differ from the legs it has to have; null when they do not. */
function legFault(
  job: string,
  expected: readonly string[] | null,
  recorded: readonly unknown[],
): string | null {
  if (new Set(recorded).size < recorded.length) return `several:jobs.${job}`;
  if (expected === null) return `unreadable:jobs.${job}.legs`;
  if (!recorded.every((name) => expected.some((leg) => leg === name)))
    return `mismatch:jobs.${job}.legs`;
  return recorded.length === expected.length
    ? null
    : `missing:jobs.${job}.legs`;
}

/**
 * Whether a record is of a job that was skipped as a whole. GitHub makes no
 * legs of one, and shows it once, with the expressions of its name as they are
 * written or left empty. A skipped record under the name of a leg is that leg's.
 */
const isWholeSkip = ({ name, conclusion }: Fields, parts: readonly string[]) =>
  conclusion === "skipped" &&
  String(name).replace(/\$\{\{[\s\S]*?\}\}/g, "") === parts.join("");

/** What is wrong with the records of one job; null when they are all it has to have. */
function jobFault(
  job: string,
  { legs, parts }: ExpectedJob,
  records: Fields[],
): string | null {
  const [first, ...others] = records;
  if (first === undefined) return `missing:jobs.${job}`;
  const isOne = legs === "one" || isWholeSkip(first, parts);
  if (isOne && others.length === 0) return null;
  return legs === "one"
    ? `several:jobs.${job}`
    : legFault(
        job,
        legs,
        records.map(({ name }) => name),
      );
}

/** How the records of the jobs are not of the one attempt at the run. */
const attemptFaults = (records: Fields[], run: Fields): string[] =>
  [
    ["run_id", run.id],
    ["run_attempt", run.attempt],
  ].flatMap(([field, value]) =>
    records.every((record) => record[String(field)] === value)
      ? []
      : [`mismatch:jobs.${field}`],
  );

/** The results of each job of the workflow, or what is wrong with the record of them. */
function jobResults(
  value: unknown,
  run: Fields,
  jobs: ExpectedRun["jobs"],
): { results: JobResult[]; faults: string[] } {
  if (!Array.isArray(value) || value.length === 0)
    return { results: [], faults: ["missing:jobs"] };
  if (value.length > MOST_JOBS)
    return { results: [], faults: ["unreadable:jobs"] };
  const records = value.map(fieldsOf);
  const legs = Map.groupBy(records, ({ name }) => jobNamed(name, jobs));
  const ended = records.every(({ conclusion }) =>
    CONCLUSIONS.includes(conclusion),
  );
  return {
    results: [...jobs].map(([job, expected]) =>
      resultOf(job, expected, legs.get(job) ?? []),
    ),
    faults: [
      ...(ended ? [] : ["missing:jobs.conclusion"]),
      ...(legs.has(null) ? ["mismatch:jobs"] : []),
      ...attemptFaults(records, run),
      ...[...jobs].flatMap(
        ([job, expected]) => jobFault(job, expected, legs.get(job) ?? []) ?? [],
      ),
    ],
  };
}

/** The runs an archive holds; null when it is no archive. */
function runsIn(archive: unknown): Fields[] | null {
  if (archive === null || archive === undefined) return [];
  const { version, runs } = fieldsOf(archive);
  if (version !== 1 || !Array.isArray(runs) || runs.length > MOST_RUNS)
    return null;
  return runs.map(fieldsOf);
}

const unknown = (...because: string[]): Execution => ({
  state: "unknown",
  because,
});

/** The one run `archive` holds of the change `expected` describes, or why there is none to claim. */
export function recordedRun(
  archive: unknown,
  expected: ExpectedRun,
): Execution {
  const runs = runsIn(archive);
  if (runs === null) return unknown("unreadable:archive");
  const [run, ...others] = runs.filter(({ pull_request, merge }) => {
    const mergedAs = fieldsOf(pull_request).merged_as;
    return mergedAs === undefined
      ? fieldsOf(merge).tree === expected.tree
      : mergedAs === expected.head;
  });
  if (run === undefined) return unknown("missing:run");
  if (others.length > 0) return unknown("several:run");
  const { results, faults } = jobResults(
    run.jobs,
    fieldsOf(run.run),
    expected.jobs,
  );
  const broken = rulesFor(run, expected)
    .map((rule) => ruleFault(run, rule))
    .filter((fault) => fault !== null);
  if (broken.length > 0 || faults.length > 0)
    return unknown(...new Set([...broken, ...faults]));
  const { label, labels } = fieldsOf(run.event);
  return {
    state: "recorded",
    held:
      expected.hold !== null &&
      isLabels(labels) &&
      labels.includes(expected.hold),
    mirrored: label !== null && label !== expected.hold,
    jobs: results,
  };
}
