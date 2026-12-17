/**
 * The evidence this check reads, held to the form it knows. All of it comes
 * from the case under review, so nothing is taken on trust: a value of any
 * other form makes the whole evidence unknown, and the check then says that
 * its answer is incomplete and which file is to blame. An empty list of
 * findings would read as "nothing is wrong".
 */

/** The changed paths that share their areas and their test owner. */
export interface Group {
  owner: (typeof OWNERS)[number];
  areas: string[];
  /** Where the paths are. */
  under: string[];
}

/** One reason that is enough alone for every test to be selected. */
export interface Cause {
  cause: (typeof CAUSES)[number];
  areas: string[];
  under: string[];
}

/** What becomes of one selected suite in an ordinary run of the workflow. */
export interface Suite {
  suite: string;
  state: (typeof STATES)[number];
  job: string | null;
  because: string | null;
  /** Every job that runs it, or may. */
  jobs: string[];
  /** Those of them that are known to run it. */
  runBy: string[];
}

/** One job that the archived run of this change skipped in all its legs. */
export interface SkippedJob {
  job: string;
  /** Whether a job before it failed or was cancelled, so that it was skipped for that. */
  blocked: boolean;
}

export interface Evidence {
  /** Every changed name, both names of a rename. */
  changed: string[];
  groups: Group[];
  /** Why every test is selected; empty when it is not. */
  causes: Cause[];
  workflow: string;
  suites: Suite[];
  /** The jobs an archived run skipped; none without such a run. */
  skippedJobs: SkippedJob[];
}

/** The evidence, or the name of the first file of it that has another form. */
export type Read =
  | { evidence: Evidence; unfit: null }
  | { evidence: null; unfit: string };

const OWNERS = [
  "own-tests",
  "missing",
  "every-test",
  "not-needed",
  "no-area",
] as const;
const CAUSES = [
  "missing-test-owner",
  "no-area",
  "deepest-profile",
  "no-profile",
  "loaded-by-every-run",
  "unscannable-code",
  "list-too-long",
  "unlistable-test",
] as const;
const STATES = ["runs", "skipped", "no-job", "unknown"] as const;

type Fields = Record<string, unknown>;

/** Reads fields one by one and remembers the first file in which one had not the form it was asked for. */
class Reading {
  unfit: string | null = null;
  private file = "";
  private readonly files: Fields;

  constructor(files: Fields) {
    this.files = files;
  }

  private is<T>(fits: boolean, value: unknown, other: T): T {
    this.agrees(fits);
    return fits ? (value as T) : other;
  }

  /** The fields of the file `name`, which everything read until the next one is part of. */
  open(name: string): Fields {
    this.file = name;
    return this.fields(this.files[name]);
  }

  fields(value: unknown): Fields {
    return this.is<Fields>(
      typeof value === "object" && value !== null && !Array.isArray(value),
      value,
      {},
    );
  }

  text(value: unknown): string {
    return this.is(typeof value === "string" && value !== "", value, "");
  }

  list<T>(value: unknown, read: (item: unknown) => T): T[] {
    return this.is<unknown[]>(Array.isArray(value), value, []).map(read);
  }

  texts(value: unknown): string[] {
    return this.list(value, (item) => this.text(item));
  }

  flag(value: unknown): boolean {
    return this.is(typeof value === "boolean", value, false);
  }

  /** One of `names`. */
  oneOf<T extends string>(value: unknown, names: readonly [T, ...T[]]): T {
    return this.is(names.includes(value as T), value, names[0]);
  }

  /** What has to be so for the pieces of evidence to speak of one change. */
  agrees(so: boolean): void {
    if (!so) this.unfit ??= this.file;
  }
}

/** A list that may be left out. */
const optional = (value: unknown): unknown => value ?? [];

function readChanged(read: Reading): string[] {
  const names = read.list(read.open("changed_paths").changes, (item) => {
    const { path, from } = read.fields(item);
    return from === undefined
      ? [read.text(path)]
      : [read.text(from), read.text(path)];
  });
  return names.flat();
}

const readGroup = (read: Reading, value: unknown): Group => {
  const { owner, areas, under } = read.fields(value);
  return {
    owner: read.oneOf(owner, OWNERS),
    areas: read.texts(areas),
    under: read.texts(under),
  };
};

const readCause = (read: Reading, value: unknown): Cause => {
  const { cause, areas, under } = read.fields(value);
  return {
    cause: read.oneOf(cause, CAUSES),
    areas: read.texts(optional(areas)),
    under: read.texts(optional(under)),
  };
};

const optionalText = (read: Reading, value: unknown): string | null =>
  value === undefined ? null : read.text(value);

const readSuite = (read: Reading, value: unknown): Suite => {
  const { suite, state, job, because, also, may } = read.fields(value);
  const named = optionalText(read, job);
  const nearest = named === null ? [] : [named];
  const others = read.texts(optional(also));
  const comesTo = read.oneOf(state, STATES);
  return {
    suite: read.text(suite),
    state: comesTo,
    job: named,
    because: optionalText(read, because),
    jobs: [...nearest, ...others, ...read.texts(optional(may))],
    runBy: [...(comesTo === "runs" ? nearest : []), ...others],
  };
};

/** One job of an archived run. */
interface RecordedJob {
  job: string;
  needs: string[];
  /** Each conclusion that some leg of it came to. */
  ended: string[];
}

/** The conclusions of a job that let the ones after it run, or skip them for a reason of their own. */
const HARMLESS = ["success", "neutral", "skipped"];

const needsOf = (name: string, jobs: RecordedJob[]): string[] => {
  const job = jobs.find((one) => one.job === name);
  return job?.needs ?? [];
};

function beforeOf(job: string, jobs: RecordedJob[]): Set<string> {
  const before = new Set([job]);
  for (const name of before)
    for (const need of needsOf(name, jobs)) before.add(need);
  return before;
}

/** Whether a job before `job` ended in a way that keeps the ones after it from running. */
function isBlocked(job: string, jobs: RecordedJob[]): boolean {
  const before = beforeOf(job, jobs);
  before.delete(job);
  return jobs
    .filter((one) => before.has(one.job))
    .flatMap(({ ended }) => ended)
    .some((conclusion) => !HARMLESS.includes(conclusion));
}

/** The jobs an archived run skipped. A run that was held, or only mirrored another, says nothing of them. */
function readSkipped(read: Reading, value: unknown): SkippedJob[] {
  const { state, held, mirrored, jobs } = read.fields(value);
  if (read.oneOf(state, ["unknown", "recorded"]) === "unknown") return [];
  const quiet = [read.flag(held), read.flag(mirrored)].includes(true);
  const recorded = read.list(jobs, (item): RecordedJob => {
    const { job, needs, results } = read.fields(item);
    return {
      job: read.text(job),
      needs: read.texts(needs),
      ended: Object.keys(read.fields(results)),
    };
  });
  if (quiet) return [];
  return recorded
    .filter(({ ended }) => ended.join() === "skipped")
    .map(({ job }) => ({ job, blocked: isBlocked(job, recorded) }));
}

/** Whether the plan and the ownership tell of the same gaps. */
function agree(causes: Cause[], groups: Group[]): boolean {
  const named = (cause: Cause["cause"]) =>
    causes.some((one) => one.cause === cause);
  const held = (owner: Group["owner"]) =>
    groups.some((one) => one.owner === owner);
  return (
    named("missing-test-owner") === held("missing") &&
    named("no-area") === held("no-area")
  );
}

/** The evidence of a case from its parsed files, by name. */
export function readEvidence(files: Fields): Read {
  const read = new Reading(files);
  const changed = readChanged(read);
  const groups = read.list(read.open("test_ownership").groups, (item) =>
    readGroup(read, item),
  );
  const plan = read.open("validation_plan");
  read.agrees(plan.kind === "simulated");
  const selects = read.oneOf(plan.selects, [
    "every-test",
    "some-tests",
    "no-test",
  ]);
  const causes = read.list(optional(plan.causes), (item) =>
    readCause(read, item),
  );
  read.agrees((selects === "every-test") === causes.length > 0);
  read.agrees(agree(causes, groups));
  const scope = read.open("workflow_scope");
  const evidence: Evidence = {
    changed,
    groups,
    causes,
    workflow: read.text(scope.workflow),
    suites: read.list(scope.suites, (item) => readSuite(read, item)),
    skippedJobs: readSkipped(read, scope.execution),
  };
  return read.unfit === null
    ? { evidence, unfit: null }
    : { evidence: null, unfit: read.unfit };
}
