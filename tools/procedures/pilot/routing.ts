/**
 * Which tests Jig's CI would select for one past change. The answer is made
 * by the repository's own routing functions over what the change's head
 * commit held: its change-area catalog, its list of files and the code its
 * tests load. It is a simulation. Whether any test ran is another question,
 * which only the archived records of the run can answer
 * (`ci-run-archive.ts`).
 *
 * Three things make it that commit's selection and not a guess:
 *
 * - the routing rules of the head are the installed ones, or known to select
 *   as they do (`routing-rules.ts`);
 * - both names of a rename count as changed, since the router compares
 *   without looking for renames;
 * - a file the dependency walk would have read and this host could not is
 *   named as a gap. The router counts code it cannot read as reached by every
 *   change, so leaving the gap out would invent a reason.
 *
 * Unlike the router, it walks the dependencies of a change whose areas
 * already ask for every test: a file that every run loads is a reason of its
 * own, and stays one when the areas are put right.
 */
import {
  ciAreas,
  ciMatrix,
  countTestFiles,
  jigValidation,
  type Matrix,
  separateSuites,
} from "../../../scripts/area-validation.ts";
import {
  catalogProblems,
  type Document,
  type Resolution,
  resolveAreas,
} from "../../../scripts/change-areas.ts";
import {
  NO_REACH,
  runnableTests,
  testReach,
} from "../../../scripts/test-reach.ts";
import {
  attempt,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import { load } from "../../../plugin/shared/yaml.ts";
import { deepestProfile } from "../../../plugin/skills/change-areas/scripts/lib/catalog.ts";
import type { FileContent, History, ListedFile } from "../history.ts";
import { sameRules } from "./routing-rules.ts";

const CATALOG = ".config/change-areas.yaml";
const MIB = 1024 * 1024;
const MOST_CATALOG_BYTES = 4 * MIB;
/** Far over what a code file or a whole repository's code takes, so reaching either is a gap worth naming. */
const MOST_CODE_BYTES = { each: 4 * MIB, together: 256 * MIB };

/** Whether the dependency walk may read `path`: code, and the test runner's configuration. */
const isWalked = (path: string): boolean =>
  path === "bunfig.toml" || /\.[cm]?[jt]sx?$/.test(path);

/**
 * A changed name no repository can hold, walked with the real ones. The walk
 * answers that every run loads it only when the walk could not tell what
 * every run loads, and then every change counts.
 */
const NO_FILE = "\0";

/** One change as the router sees it, and what it selects. */
export interface Routing {
  catalog: Document;
  /** Every changed name in the order of the changed paths, a rename's former name before its new one. */
  names: string[];
  /** Every name at the head, links and submodules included. */
  tracked: string[];
  resolution: Resolution;
  /** The validation profiles the change selects, shallowest first. */
  profiles: string[];
  /** The changed files that every test run loads. */
  loadedByEveryRun: string[];
  /** Whether code that every run loads could not be scanned, so every change counts as loaded by them. */
  unscannable: boolean;
  /** The tests that depend on the change. */
  dependents: string[];
  /** CI's legs for the change. */
  matrix: Matrix;
  /** CI's legs were nothing asking for every test, when no more than `tests` depend on the change. */
  narrowed(tests: string[]): Matrix;
  /** The areas CI picks its other jobs by, each separate suite that is owed among them. */
  areas: string[];
  /** Every test file a run of the whole repository would load. */
  tests: string[];
  /** The test files every leg of a whole run shares, the separate suites left out. */
  everyTest: number;
  /** What the dependency walk could not read; null when it read everything. */
  gap: string | null;
}

type Reading<T> = Outcome<T, "unavailable">;

const unavailable = (reason: string, cause?: unknown) =>
  failed("unavailable", reason, cause);

const decoder = new TextDecoder();

/** The catalog at the head, valid under the installed rules. */
export async function readCatalog(
  history: Pick<History, "readFile">,
): Promise<Reading<Document>> {
  const what = "the change-area catalog at the head";
  const file = await history.readFile("head", CATALOG, MOST_CATALOG_BYTES);
  if (!file.ok)
    return unavailable(
      `${what} is ${file.failure.code === "not-found" ? "missing" : "unreadable"}`,
      file.failure,
    );
  if (file.value.truncated) return unavailable(`${what} is too large`);
  const parsed = attempt("unavailable", `${what} is not YAML`, () =>
    load(decoder.decode(file.value.bytes)),
  );
  if (!parsed.ok) {
    const [reason = ""] = parsed.failure.reason.split("\n");
    return unavailable(reason, parsed.failure.cause);
  }
  const [problem, ...others] = catalogProblems(parsed.value);
  if (problem !== undefined) {
    const more = others.length === 0 ? "" : ` and ${others.length} more`;
    return unavailable(
      `${what} is not valid under the installed rules: ${problem}${more}`,
    );
  }
  const catalog = parsed.value as Document;
  // A selection is a list of profiles. The rules accept any name for one, or none, in a catalog that defines none.
  return catalog.profiles === undefined
    ? unavailable(`${what} defines no validation profiles`)
    : ok(catalog);
}

/** The router's own spelling of a path. */
const slashes = (path: string): string => path.replaceAll("\\", "/");

/** The code of the head as the walk asks for it, and which of it this host cannot give. */
class Code {
  readonly lacking = new Set<string>();
  private readonly contents: ReadonlyMap<string, FileContent>;
  private readonly submodules: ReadonlySet<string>;

  constructor(
    contents: ReadonlyMap<string, FileContent>,
    listed: ListedFile[],
  ) {
    this.contents = contents;
    this.submodules = new Set(
      listed.filter(({ kind }) => kind === "submodule").map(({ path }) => path),
    );
  }

  /** The text of `path`. A submodule is a directory, which the router cannot read either; anything else it could have read is a gap. */
  readonly read = (path: string): string => {
    const content = this.contents.get(path);
    if (content?.ok === true) return decoder.decode(content.value);
    if (!this.submodules.has(path)) this.lacking.add(path);
    throw new JigError("unreadable", "no text of this file");
  };

  /** What is lacking, in a few words; null when nothing is. */
  gap(): string | null {
    const [first] = this.lacking;
    if (first === undefined) return null;
    const { size } = this.lacking;
    const files = size === 1 ? "1 code file" : `${size} code files`;
    const which = size === 1 ? first : `${first} and others`;
    return `${files} of the head could not be followed: ${which}`;
  }
}

/** What the change reaches, the walk's own question about `NO_FILE` taken out again. */
function reachOf(names: string[], tracked: string[], code: Code) {
  if (names.length === 0) return { ...NO_REACH, unscannable: false };
  const reach = testReach([...names, NO_FILE], tracked, code.read);
  const unscannable = reach.everyRun.includes(NO_FILE);
  return {
    tests: reach.tests,
    everyRun: unscannable ? names : reach.everyRun,
    unscannable,
  };
}

/** Run the routing functions over what was read. For a catalog that `readCatalog` accepts, anything they throw is a fault of this code and not of the change, so nothing here catches it. */
function route(
  names: string[],
  tracked: string[],
  catalog: Document,
  code: Code,
): Routing {
  const resolution = resolveAreas(names, catalog.areas);
  const plan = jigValidation({
    changedFiles: names,
    catalog,
    seed: new Set(resolution.seedAreas),
    resolved: new Set(resolution.areas),
  });
  const { unscannable, ...reach } = reachOf(names, tracked, code);
  const count = (dirs: string[]) => countTestFiles(tracked, dirs);
  const matrix = ciMatrix(plan, names, catalog, count, reach);
  const deepest = deepestProfile(catalog);
  const shallow = {
    ...plan,
    profiles: plan.profiles.filter((profile) => profile !== deepest),
  };
  const tests = runnableTests(tracked, code.read);
  const separate = separateSuites(catalog).map((glob) => glob.slice(0, -2));
  return {
    catalog,
    names,
    tracked,
    resolution,
    profiles: plan.profiles,
    loadedByEveryRun: unscannable ? [] : reach.everyRun,
    unscannable,
    dependents: reach.tests,
    matrix,
    narrowed: (tests) =>
      ciMatrix(shallow, names, catalog, count, { tests, everyRun: [] }),
    areas: ciAreas(resolution.areas, plan, catalog, reach, matrix),
    tests,
    everyTest: tests.filter(
      (test) => !separate.some((dir) => test.startsWith(dir)),
    ).length,
    gap: code.gap(),
  };
}

async function reconstruct(history: History): Promise<Reading<Routing>> {
  const rules = await sameRules(history);
  if (!rules.ok) return unavailable(rules.failure.reason, rules.failure);
  const catalog = await readCatalog(history);
  if (!catalog.ok) return catalog;
  const changes = await history.changedPaths();
  if (!changes.ok) return unavailable(changes.failure.reason, changes.failure);
  const listed = await history.listFiles("head");
  if (!listed.ok) return unavailable(listed.failure.reason, listed.failure);
  const tracked = listed.value.map(({ path }) => path);
  const contents = await history.readFiles(
    "head",
    tracked.filter(isWalked),
    MOST_CODE_BYTES,
  );
  if (!contents.ok)
    return unavailable(contents.failure.reason, contents.failure);
  const names = changes.value.flatMap(({ from, path }) =>
    from === undefined ? [path] : [from, path],
  );
  const code = new Code(contents.value, listed.value);
  return ok(
    route(
      [...new Set(names.map(slashes))],
      tracked.map(slashes),
      catalog.value,
      code,
    ),
  );
}

const routings = new WeakMap<History, Promise<Reading<Routing>>>();

/** The routing of `history`'s change, worked out once however many readers ask for it. */
export function routingOf(history: History): Promise<Reading<Routing>> {
  const known = routings.get(history);
  if (known !== undefined) return known;
  const routing = reconstruct(history);
  routings.set(history, routing);
  return routing;
}
