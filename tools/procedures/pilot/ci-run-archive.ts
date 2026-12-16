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
 *       "event": {"name": "pull_request", "label": null, "labels": ["area:ci"]},
 *       "pull_request": {"repository": "example/app", "base": "<commit>",
 *                        "head": "<commit>", "merged_as": "<commit>"},
 *       "merge": {"commit": "<commit>", "base": "<commit>",
 *                 "head": "<commit>", "tree": "<tree>"},
 *       "workflow": {"path": ".github/workflows/gates.yml",
 *                    "revision": "<commit>"},
 *       "jobs": [{"name": "gates", "conclusion": "success", "seconds": 5}]
 *     }]}
 *
 * - `event` is what started the run: `label` the label of a `labeled` or
 *   `unlabeled` event and null for any other, `labels` all the pull request
 *   had then.
 * - `pull_request` names the base and head commits in the event, and
 *   `merged_as` the commit it later became on the base branch.
 * - `merge` is the commit the run checked out, GitHub's merge of the pull
 *   request into its base: both parents and its tree.
 * - `workflow` is the file that ran and the commit it was read from.
 * - `jobs` is every job under the name GitHub shows, with its conclusion and
 *   its duration in whole seconds.
 *
 * A squash-merged change is another commit than the one its run tested, so an
 * equal head proves nothing and is never there. A run is the change's only
 * when all of this holds:
 *
 * - the pull request was merged as the change's commit, in this repository;
 * - the run's merge has the change's parent as its base and the pull
 *   request's head as its other parent;
 * - the merge's tree is the tree of the change's commit, so the run tested
 *   the very files the change left, against the very commit it is compared
 *   with;
 * - the workflow was read from that merge;
 * - every job of the workflow has an ended result, and no other job has one.
 *
 * A pull request merged after its base moved on fails the second or third
 * rule, although its run may have tested the same edit. It stays unknown: the
 * files around the edit were others, and a selection depends on them. Two
 * runs of one change settle nothing either, since each could be the one that
 * let it merge. The host archives that one.
 */
import { isRecord } from "../../../lib/record.ts";
import { COMMIT_ID } from "../history.ts";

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
  /** Each job's display name by job: its fixed parts in order, with anything where the workflow has an expression between two. */
  jobs: ReadonlyMap<string, readonly string[]>;
  /** The label that holds a run back; null when the workflow knows none. */
  hold: string | null;
}

/** What one job of the workflow came to over all its legs. */
export interface JobResult {
  job: string;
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
  const named = [...jobs].filter(([, parts]) => isNamed(name, parts));
  return named.length === 1 ? (named[0]?.[0] ?? null) : null;
}

/** What the recorded legs of one job came to. */
function resultOf(job: string, legs: Fields[]): JobResult {
  const results: Record<string, number> = {};
  for (const { conclusion } of legs) {
    const ended = String(conclusion);
    results[ended] = (results[ended] ?? 0) + 1;
  }
  const took = legs.map(({ seconds }) => seconds).filter(isDuration);
  return {
    job,
    results,
    seconds:
      took.length === legs.length
        ? took.reduce((sum, seconds) => sum + seconds, 0)
        : null,
  };
}

/** The results of each job of the workflow, or what is wrong with the record of them. */
function jobResults(
  value: unknown,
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
    results: [...jobs.keys()].map((job) => resultOf(job, legs.get(job) ?? [])),
    faults: [
      ...(ended ? [] : ["missing:jobs.conclusion"]),
      ...(legs.has(null) ? ["mismatch:jobs"] : []),
      ...[...jobs.keys()]
        .filter((job) => !legs.has(job))
        .map((job) => `missing:jobs.${job}`),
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
  const [run, ...others] = runs.filter(
    ({ pull_request, merge }) =>
      fieldsOf(pull_request).merged_as === expected.head ||
      fieldsOf(merge).tree === expected.tree,
  );
  if (run === undefined) return unknown("missing:run");
  if (others.length > 0) return unknown("several:run");
  const { results, faults } = jobResults(run.jobs, expected.jobs);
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
