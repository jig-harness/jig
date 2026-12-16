/**
 * The evidence this check reads, held to the form it knows. All of it comes
 * from the case under review, so nothing is taken on trust: a value of any
 * other form makes the whole evidence unknown, and the check then says that
 * its answer is incomplete. An empty list of findings would read as "nothing
 * is wrong".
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
}

export interface Evidence {
  /** Every changed name, both names of a rename. */
  changed: string[];
  groups: Group[];
  /** Why every test is selected; empty when it is not. */
  causes: Cause[];
  workflow: string;
  suites: Suite[];
  /** The jobs that the archived run of this change skipped in all their legs; none without such a run. */
  skippedJobs: string[];
}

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

/** Reads fields one by one and remembers whether all of them had the form they were asked for. */
class Reading {
  known = true;

  private is<T>(fits: boolean, value: unknown, other: T): T {
    this.known &&= fits;
    return fits ? (value as T) : other;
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
    this.known &&= so;
  }
}

/** A list that may be left out. */
const optional = (value: unknown): unknown => value ?? [];

function readChanged(read: Reading, value: unknown): string[] {
  const names = read.list(read.fields(value).changes, (item) => {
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

const readSuite = (read: Reading, value: unknown): Suite => {
  const { suite, state, job, because } = read.fields(value);
  return {
    suite: read.text(suite),
    state: read.oneOf(state, STATES),
    job: job === undefined ? null : read.text(job),
    because: because === undefined ? null : read.text(because),
  };
};

/** The jobs an archived run skipped. A run that was held, or only mirrored another, says nothing of them. */
function readSkipped(read: Reading, value: unknown): string[] {
  const { state, held, mirrored, jobs } = read.fields(value);
  if (read.oneOf(state, ["unknown", "recorded"]) === "unknown") return [];
  const quiet = [read.flag(held), read.flag(mirrored)].includes(true);
  const skipped = read.list(jobs, (item) => {
    const { job, results } = read.fields(item);
    const ended = Object.keys(read.fields(results));
    return { job: read.text(job), all: ended.join() === "skipped" };
  });
  return quiet ? [] : skipped.filter(({ all }) => all).map(({ job }) => job);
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

/** The evidence of a case from its parsed files, by name; null when any of it has a form this check does not know. */
export function readEvidence(files: Fields): Evidence | null {
  const read = new Reading();
  const changed = readChanged(read, files.changed_paths);
  const groups = read.list(read.fields(files.test_ownership).groups, (item) =>
    readGroup(read, item),
  );
  const plan = read.fields(files.validation_plan);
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
  const scope = read.fields(files.workflow_scope);
  const evidence: Evidence = {
    changed,
    groups,
    causes,
    workflow: read.text(scope.workflow),
    suites: read.list(scope.suites, (item) => readSuite(read, item)),
    skippedJobs: readSkipped(read, scope.execution),
  };
  return read.known ? evidence : null;
}
