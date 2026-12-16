/**
 * What the evidence of one change shows.
 *
 * - **A missing test owner.** Nobody named the tests of a changed path, so
 *   every test is selected for it. It is found whatever else asks for every
 *   test. The advice differs: an owner lets the selection narrow only when
 *   nothing else asks for the whole run.
 * - **A suite that is selected and not run.** The plan asks for it, and no
 *   job of the workflow runs it for this change.
 *
 * A suite of which the evidence does not settle that is no finding
 * (`openSuites`). The `workflow_scope` evidence holds what is known of it.
 *
 * Every other whole run has its reason in the evidence and is no finding.
 * Each claim says what is so and leaves what to do to the recommendation, so
 * either can be judged alone. Both are short: a judge reads them all in one
 * request, beside the evidence.
 */
import type { Cause, Evidence, Group, SkippedJob, Suite } from "./evidence.ts";

export interface Finding {
  id: string;
  kind: "full-suite" | "coverage";
  scope: string;
  cause: string;
  evidence: string[];
  claim: string;
  recommendation: string;
}

/** What the check is asked about. */
export interface Asked {
  /** What the case as a whole is about. */
  scope: string;
  /** Globs of the paths to look at; all of them when there is none. */
  paths: string[];
}

/** More places than this are one finding together, so a report stays short enough to judge. */
const MOST_PLACES = 8;
/** The most names a sentence lists. */
const MOST_NAMES = 4;
/** The most characters of a list of places. */
const MOST_LIST = 1_200;

/** Some of `names`, and how many more there are. */
function some(names: string[]): string {
  const more = names.length - MOST_NAMES;
  const listed = names.slice(0, MOST_NAMES).join(", ");
  return more > 0 ? `${listed} and ${more} more` : listed;
}

/** Why every test would still be selected if all paths had an owner. */
const REASONS: Partial<Record<Cause["cause"], (cause: Cause) => string>> = {
  "deepest-profile": ({ areas }) =>
    `the profile of ${some(areas)} asks for every test`,
  "no-profile": ({ areas }) =>
    `${some(areas)} names no profile, which asks for every test`,
  "loaded-by-every-run": ({ under }) => `every test run loads ${some(under)}`,
  "unscannable-code": () =>
    "code that every test run loads could not be scanned",
  "list-too-long": () =>
    "the list of selected tests is too long for a job to carry",
  "unlistable-test": ({ under }) =>
    `no job can carry the name of ${some(under)}`,
};

/** The other reasons for the whole run, as one clause; null when there is none. */
function otherReasons(causes: Cause[]): string | null {
  const reasons = causes.flatMap(
    (cause) => REASONS[cause.cause]?.(cause) ?? [],
  );
  return reasons.length === 0 ? null : reasons.join(", and ");
}

/** Places without an owner, and why they have none: their areas name no tests, or they are in no area. */
interface Gap {
  cause: (typeof GAP_CAUSES)[number];
  places: string[];
  areas: string[];
}

const GAP_CAUSES = ["missing-test-owner", "no-area"] as const;

/** What each owner that is none is a gap of. */
const CAUSE_OF: Partial<Record<Group["owner"], Gap["cause"]>> = {
  missing: "missing-test-owner",
  "no-area": "no-area",
};

/** The gap a group is; none where somebody owns its tests. */
function gapIn({ owner, under, areas }: Group): Gap[] {
  const cause = CAUSE_OF[owner];
  return cause === undefined ? [] : [{ cause, places: under, areas }];
}

const unique = (names: string[]): string[] => [...new Set(names)];

/** The gaps of each cause as one. */
const byCause = (gaps: Gap[]): Gap[] =>
  GAP_CAUSES.map((cause) => {
    const alike = gaps.filter((gap) => gap.cause === cause);
    return {
      cause,
      places: unique(alike.flatMap(({ places }) => places)),
      areas: unique(alike.flatMap(({ areas }) => areas)),
    };
  }).filter(({ places }) => places.length > 0);

/** Every place of `gaps` once for each cause, with all areas its files are in. */
const byPlace = (gaps: Gap[]): Gap[] =>
  byCause(gaps).flatMap(({ cause, places }) =>
    places.map((place) => ({
      cause,
      places: [place],
      areas: unique(
        gaps
          .filter((gap) => gap.cause === cause && gap.places.includes(place))
          .flatMap(({ areas }) => areas),
      ),
    })),
  );

const isIn = (dir: string, path: string): boolean =>
  dir.endsWith("/") && path.startsWith(dir);

/** Whether `place`, a directory or a path, holds a changed path the check is asked about. */
function isAsked(place: string, changed: string[], globs: string[]): boolean {
  if (globs.length === 0) return true;
  const wanted = globs.map((glob) => new Bun.Glob(glob));
  return changed
    .filter((path) => place === path || isIn(place, path))
    .some((path) => wanted.some((glob) => glob.match(path)));
}

/** What holds for every gap of one change. */
interface About {
  /** The scope of the case. */
  scope: string;
  /** The other reasons for the whole run; null when there is none. */
  others: string | null;
  /** Whether the change has another path without an owner. */
  several: boolean;
}

/** `places` in full where they fit, and otherwise how many and where the rest is. */
function listed(places: string[]): string {
  const all = places.join(", ");
  return all.length <= MOST_LIST
    ? all
    : `${places.length} places, which test_ownership lists`;
}

/** The one place as a scope, or the case's when there are several or the name cannot be one. */
function scopeOf([place = "", ...more]: string[], scope: string): string {
  return more.length === 0 && /^[^\n\t]{1,256}$/.test(place) ? place : scope;
}

/** What is so: no owner, and what follows from it in the simulated plan. */
function claimOf({ cause, places, areas }: Gap, { others }: About): string {
  const where = listed(places);
  const why =
    cause === "no-area"
      ? `No change area holds ${where}.`
      : `No area of ${where} (${some(areas)}) names its own tests.`;
  const also = others === null ? "" : ` So does another reason: ${others}.`;
  return `${why} In the simulated plan that selects every test.${also}`;
}

/** What an owner would change for the tests of this change. */
function effectOf({ others, several }: About): string {
  if (others !== null)
    return "Keep every test for this change, which has another reason to run them all.";
  return several
    ? "Then a change there can select fewer tests, once the other paths without an owner have one too."
    : "Then a change there can select fewer tests.";
}

function ownerFinding(gap: Gap, index: number, about: About): Finding {
  const { cause, places } = gap;
  const what = places.length === 1 ? listed(places) : "each of them";
  return {
    id: `owner-${index + 1}`,
    kind: "full-suite",
    scope: scopeOf(places, about.scope),
    cause,
    evidence: ["changed_paths", "test_ownership", "validation_plan"],
    claim: claimOf(gap, about),
    recommendation: `Give ${what} an area that names its tests, or a prose area where nothing is to be tested. ${effectOf(about)}`,
  };
}

/** One finding for each place without an owner that the check is asked about, or for each cause when they are many. */
function ownerFindings(evidence: Evidence, { scope, paths }: Asked): Finding[] {
  const gaps = byPlace(evidence.groups.flatMap(gapIn));
  const asked = gaps.filter(({ places }) =>
    places.some((place) => isAsked(place, evidence.changed, paths)),
  );
  const about: About = {
    scope,
    others: otherReasons(evidence.causes),
    several: gaps.length > 1,
  };
  return (asked.length > MOST_PLACES ? byCause(asked) : asked).map(
    (gap, index) => ownerFinding(gap, index, about),
  );
}

/** Why a job does not run, by the first word of what stops it. */
const STOPS = new Map<string, (job: string | null, what: string) => string>([
  ["event", () => "the workflow does not run it for a pull request"],
  ["paths", () => "the workflow's path filter keeps the change out"],
  [
    "area",
    (job, area) =>
      `its job ${job} waits for area ${area}, which the change does not affect`,
  ],
]);

/** Why a skipped suite is skipped. */
function stopOf({ job, because }: Suite): string {
  const [kind = "", ...rest] = (because ?? "").split(":");
  const stop = STOPS.get(kind);
  return stop === undefined
    ? `its job ${job} does not run for the change (${because})`
    : stop(job, rest.join(":"));
}

/** What the evidence says of a selected suite: that it is run, that nobody can tell, or why it is not run. */
type Verdict = "run" | "open" | { why: string };

/**
 * What an archived run that skipped every job of a suite says of it. One that
 * was skipped because a job before it failed or was cancelled leaves open
 * whether the workflow would have run the suite.
 */
function skippedVerdict(skipped: SkippedJob[]): Verdict {
  if (skipped.some(({ blocked }) => blocked)) return "open";
  const jobs = skipped.map(({ job }) => job).join(", ");
  const which =
    skipped.length === 1 ? "its job" : "every job that could run it:";
  return { why: `the archived run of this change skipped ${which} ${jobs}` };
}

const settled = (suite: Suite, workflow: string): Verdict | null => {
  if (suite.state === "no-job") return { why: `no job of ${workflow} runs it` };
  if (suite.state === "skipped") return { why: stopOf(suite) };
  return null;
};

const skippedIn = (suite: Suite, skippedJobs: SkippedJob[]): SkippedJob[] =>
  skippedJobs.filter(({ job }) => suite.jobs.includes(job));

const allSkipped = (suite: Suite, skipped: SkippedJob[]): boolean =>
  skipped.length > 0 && skipped.length === suite.jobs.length;

const runsAtLeastOne = (suite: Suite, skipped: SkippedJob[]): boolean =>
  suite.runBy.some((name) => skipped.every(({ job }) => job !== name));

/** What the evidence says of a selected suite. A job that only may run it settles nothing once those that do run it were skipped. */
function verdictOn(suite: Suite, evidence: Evidence): Verdict {
  const fixed = settled(suite, evidence.workflow);
  if (fixed !== null) return fixed;
  const skipped = skippedIn(suite, evidence.skippedJobs);
  if (allSkipped(suite, skipped)) return skippedVerdict(skipped);
  return runsAtLeastOne(suite, skipped) ? "run" : "open";
}

/** The selected suites of which the evidence does not settle whether they run. */
export const openSuites = (evidence: Evidence): string[] =>
  evidence.suites
    .filter((suite) => verdictOn(suite, evidence) === "open")
    .map(({ suite }) => suite);

/** One finding for each selected suite that is not run. */
function suiteFindings(evidence: Evidence): Finding[] {
  return evidence.suites
    .flatMap((suite) => {
      const verdict = verdictOn(suite, evidence);
      return typeof verdict === "string"
        ? []
        : [{ suite: suite.suite, why: verdict.why }];
    })
    .map(({ suite, why }, index) => ({
      id: `suite-${index + 1}`,
      kind: "coverage",
      scope: suite,
      cause: "suite-not-run",
      evidence: ["validation_plan", "workflow_scope"],
      claim: `The simulated plan selects the suite ${suite}, and ${why}.`,
      recommendation: `Let a job run ${suite} whenever the plan selects it.`,
    }));
}

/** Everything the check finds, the missing owners first. */
export const findingsOf = (evidence: Evidence, asked: Asked): Finding[] => [
  ...ownerFindings(evidence, asked),
  ...suiteFindings(evidence),
];
