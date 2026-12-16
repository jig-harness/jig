/**
 * The two evidence readers that say which tests a change would select and
 * why. Both tell of one reconstruction (`routing.ts`).
 *
 * `test_ownership` groups every changed path, both names of a rename, by the
 * areas that hold it and says who tests the group.
 *
 * `validation_plan` gives the simulated selection. When that is every test it
 * lists each reason that would be enough alone, since putting one right
 * narrows nothing while another stands. A reason counts its paths where
 * `test_ownership` lists them, and names them where nothing else does.
 */
import {
  countTestFiles,
  type Leg,
  MAX_TEST_PATHS_LENGTH,
  type Matrix,
  runsWholeSuite,
  TEST_PATH,
} from "../../../scripts/area-validation.ts";
import { deepestProfile } from "../../../plugin/skills/change-areas/scripts/lib/catalog.ts";
import type { EvidenceReader, ReaderResult } from "../readers.ts";
import { type Routing, routingOf } from "./routing.ts";
import { Ownership } from "./routing-ownership.ts";

/** One reason that is enough alone for every test to be owed. */
type Cause =
  /** Paths with no test owner, or in no area: `test_ownership` says where. */
  | { cause: "missing-test-owner" | "no-area"; paths: number }
  /** Areas that ask for every test, or that name no profile and get every test for it. */
  | { cause: "deepest-profile" | "no-profile"; areas: string[] }
  /** Changed files that every test run loads. */
  | { cause: "loaded-by-every-run"; under: string[] }
  /** Code every run loads could not be scanned, so the router counts every change as loaded by them. */
  | { cause: "unscannable-code" }
  /** The list of selected tests is over the length a leg can carry. */
  | { cause: "list-too-long"; most: number }
  /** Selected tests with names a leg cannot carry. */
  | { cause: "unlistable-test"; under: string[] };

/** The legs that run tests. */
const testLegs = ({ include }: Matrix): Leg[] =>
  include.filter((leg) => leg.part === "tests");

/** What the test legs of `matrix` run: everything, or the directories and single files they list. */
function selectionOf(matrix: Matrix, { tracked, everyTest }: Routing) {
  const legs = testLegs(matrix);
  const listed = (legs[0]?.paths ?? "")
    .split(" ")
    .filter(Boolean)
    .map((path) => path.slice(2));
  const directories = listed.filter((path) => path.endsWith("/"));
  const dependents = listed.length - directories.length;
  return {
    legs: legs.length,
    directories,
    dependents,
    files: runsWholeSuite(matrix)
      ? everyTest
      : (directories.length > 0 ? countTestFiles(tracked, directories) : 0) +
        dependents,
  };
}

/** Why the router would give up a list of tests for every test; null when a leg can carry the list. */
function listFault({ narrowed, dependents }: Routing): Cause | null {
  if (!runsWholeSuite(narrowed(dependents))) return null;
  const listable = dependents.filter((test) => TEST_PATH.test(`./${test}`));
  return runsWholeSuite(narrowed(listable))
    ? { cause: "list-too-long", most: MAX_TEST_PATHS_LENGTH }
    : {
        cause: "unlistable-test",
        under: dependents.filter((test) => !listable.includes(test)),
      };
}

/** The areas a change touches that run every test: by their word, or for want of one. */
function deepAreas({ catalog, resolution }: Routing): Cause[] {
  const deepest = deepestProfile(catalog);
  const whose = (profile: string | undefined) =>
    resolution.seedAreas.filter(
      (id) => catalog.areas[id]?.validation?.profile === profile,
    );
  const found: Cause[] = [
    { cause: "deepest-profile", areas: whose(deepest) },
    { cause: "no-profile", areas: whose(undefined) },
  ];
  return found.filter((cause) => "areas" in cause && cause.areas.length > 0);
}

/** Every reason that is enough alone for the change to be owed every test. */
function causesOf(routing: Routing): Cause[] {
  const groups = new Ownership(routing).groups();
  const pathsOf = (wanted: string) =>
    groups
      .filter(({ owner }) => owner === wanted)
      .reduce((sum, { paths }) => sum + paths, 0);
  const unowned: Cause[] = [
    { cause: "missing-test-owner", paths: pathsOf("missing") },
    { cause: "no-area", paths: pathsOf("no-area") },
  ];
  const { loadedByEveryRun, unscannable } = routing;
  const fault = listFault(routing);
  return [
    ...unowned.filter((cause) => "paths" in cause && cause.paths > 0),
    ...deepAreas(routing),
    ...(loadedByEveryRun.length > 0
      ? [{ cause: "loaded-by-every-run" as const, under: loadedByEveryRun }]
      : []),
    ...(unscannable ? [{ cause: "unscannable-code" as const }] : []),
    ...(fault === null ? [] : [fault]),
  ];
}

/** The facts of a selection: what would run, and for a whole run why and what the change would select without those reasons. */
function planFacts(routing: Routing) {
  const { matrix, catalog, areas, profiles, everyTest } = routing;
  const { legs, files, directories, dependents } = selectionOf(matrix, routing);
  const whole = runsWholeSuite(matrix);
  const some = legs === 0 ? "no-test" : "some-tests";
  const narrowed = routing.narrowed(routing.dependents);
  const rest = selectionOf(narrowed, routing);
  const causes = whole ? causesOf(routing) : [];
  const fallback = causes.some(
    ({ cause }) => cause === "list-too-long" || cause === "unlistable-test",
  );
  return {
    kind: "simulated",
    selects: whole ? "every-test" : some,
    legs,
    test_files: { selected: files, all: everyTest },
    ...(some === "some-tests" && !whole
      ? { directories, dependent_tests: dependents }
      : {}),
    profiles,
    separate_suites: areas.filter(
      (id) => catalog.areas[id]?.validation?.separateSuite === true,
    ),
    ...(whole
      ? {
          causes,
          otherwise: {
            legs: rest.legs,
            test_files: rest.files,
            ...(fallback ? { fallback: "list" } : {}),
          },
        }
      : {}),
  };
}

/** The changed paths by who tests them. */
export const testOwnershipReader: EvidenceReader = {
  name: "test_ownership",
  version: "1",
  async read(history): Promise<ReaderResult> {
    const routing = await routingOf(history);
    if (!routing.ok)
      return { coverage: "unavailable", gap: routing.failure.reason };
    const groups = new Ownership(routing.value).groups();
    return {
      coverage: "complete",
      facts: { paths: routing.value.names.length, groups },
    };
  },
};

/** The simulated selection of tests, and every reason for a whole run. */
export const validationPlanReader: EvidenceReader = {
  name: "validation_plan",
  version: "1",
  async read(history): Promise<ReaderResult> {
    const routing = await routingOf(history);
    if (!routing.ok)
      return { coverage: "unavailable", gap: routing.failure.reason };
    const facts = planFacts(routing.value);
    const { gap } = routing.value;
    return gap === null
      ? { coverage: "complete", facts }
      : { coverage: "partial", facts, gap };
  },
};
