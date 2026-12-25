// Scope: which test files a change can affect, derived from the repository's
// own files rather than declared in the change-area catalog. Walking back from
// the changed files, a file reaches what imports it (static imports, re-exports,
// `require` and dynamic imports with literal paths; `import type` loads nothing
// and gives no edge) and, since tests also start scripts and read data files
// by path, each file of the test code that names its file name. A Markdown file
// gives no such edge unless it is a fixture (under a `fixtures/` directory),
// so a change to prose alone reaches no test, except the documents the hub
// storage verifiers parse (design/hub-storage), which lead to the tests that
// import those verifiers. Any file of the hub design trees leads to the
// contract input set that digests them. CI's test legs run the test files the walk reaches (scripts/area-validation.ts).
//
// Every doubt falls toward running more: a code file that cannot be read or
// scanned may import anything, so it counts as reached by every change. The
// walk runs in CI's areas job, which installs nothing, so it uses Bun's own
// scanner and this repository's code alone.
import { join, posix } from "node:path";
import { readRegularFile } from "../lib/files.ts";
import { swallow } from "../plugin/shared/errors.ts";

/** A repository file's text by its relative path; throws when unreadable. */
export type ReadFile = (file: string) => string;

export interface TestReach {
  /** The test files the change reaches, a changed test file among them. */
  tests: string[];
  /** Changed files every test run loads: its configuration, launcher and preloads. */
  everyRun: string[];
}

/** The reach of a change nothing was walked for. */
export const NO_REACH: TestReach = { tests: [], everyRun: [] };

const BUNFIG = "bunfig.toml";

/** A file name Bun discovers as a test. */
export const TEST_FILE =
  /(?:\.(?:test|spec)|_(?:test|spec))\.(?:[cm]?[jt]s|[jt]sx)$/;

/** The launcher every test run goes through (`package.json`'s `test`). */
const LAUNCHER = "scripts/test.ts";

/** What a code file's extension loads as; declaration files load nothing. */
const LOADERS: Record<string, Bun.JavaScriptLoader> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
};

/** What a relative specifier may leave out, in Bun's order of trying. */
const IMPLIED = [
  ".ts",
  ".tsx",
  ".mts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

/**
 * A script's or data file's name as a test's text spells it, with any path.
 * It starts only where a name starts, so a long run of name characters is
 * scanned once rather than from every position.
 */
const FILE_NAME =
  /(?<![\w./-])[\w./-]+\.(?:tsx?|mts|cts|jsx?|mjs|cjs|sh|py|ya?ml|json|toml|txt|tsv|sql|md)\b/g;

/**
 * A directory path as a test's text spells it (two components or more), such
 * as the working directory a script starts in. It starts only where a path
 * starts, as the file-name pattern does.
 */
const DIR_PATH = /(?<![\w./-])(?:\.{0,2}\/)*[\w.-]+(?:\/[\w.-]+)+\/?/g;

/** A spelled path without its leading `./`, `../` or `/` and trailing `/`. */
const bare = (spelled: string) =>
  spelled.replace(/^(?:\.{0,2}\/)+/, "").replace(/\/$/, "");

const COMMENT = String.raw`/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*\n`;
const GAP = String.raw`(?:\s|${COMMENT})*`;

/**
 * Where an `import` or `export` that may declare types alone starts, up to the
 * end of its first string and a parenthesis closing it. Bun's parser decides
 * what the text is (`loadsNothing`). A declaration this does not span, such as
 * a type with a `;` or another string before its path, keeps its path.
 */
const TYPE_CANDIDATE = new RegExp(
  String.raw`\b(?:import|export)\b${GAP}(?:type\b|import\b|\{)(?:${COMMENT}|[^;"'\x60/])*(["'])[^"'\x60]*\1(?:${GAP}\))?`,
  "dg",
);

/** Whether Bun erases `statement` whole, so the path it spells never loads. */
function loadsNothing(statement: string): boolean {
  try {
    return transpilerOf("ts").transformSync(statement).trim() === "";
  } catch (error) {
    swallow(error, "not a statement of its own: the paths it spells count");
    return false;
  }
}

/** A candidate declaration's text, and the characters of the path it spells. */
interface Candidate {
  span: [number, number];
  path: [number, number];
}

/** `source` with the characters of each `paths` range changed, its syntax kept. */
function withPathsChanged(source: string, paths: [number, number][]): string {
  let changed = "";
  let from = 0;
  for (const [start, end] of paths) {
    const path = source.slice(start, end);
    changed +=
      source.slice(from, start) +
      (/^x*$/.test(path) ? "y" : "x").repeat(path.length);
    from = end;
  }
  return changed + source.slice(from);
}

/** What Bun makes of `source`; undefined when it does not parse. */
function transformed(
  loader: Bun.JavaScriptLoader,
  source: string,
): string | undefined {
  try {
    return transpilerOf(loader).transformSync(source);
  } catch (error) {
    swallow(error, "unparsed: every path it spells counts");
    return undefined;
  }
}

/**
 * The candidates whose path Bun drops from the whole of `source`: they are
 * declarations of it. One in a string or template literal reads as such a
 * declaration, but its path stays in what Bun makes of the literal.
 */
function erased(
  file: string,
  source: string,
  candidates: Candidate[],
): Candidate[] {
  const loader = loaderOf(file) ?? "ts";
  const whole = transformed(loader, source);
  if (whole === undefined) return [];
  const unchanged = (paths: Candidate[]) =>
    transformed(
      loader,
      withPathsChanged(
        source,
        paths.map(({ path }) => path),
      ),
    ) === whole;
  if (unchanged(candidates)) return candidates;
  return candidates.filter((candidate) => unchanged([candidate]));
}

/** `source` without the declarations of types alone: their paths name nothing that runs. */
function withoutTypeOnly(file: string, source: string): string {
  const candidates: Candidate[] = [];
  TYPE_CANDIDATE.lastIndex = 0;
  for (
    let match = TYPE_CANDIDATE.exec(source);
    match !== null;
    match = TYPE_CANDIDATE.exec(source)
  ) {
    if (/\btype\b/.test(match[0]) && loadsNothing(match[0])) {
      const open = match.indices?.[1]?.[1] ?? 0;
      candidates.push({
        span: [match.index, TYPE_CANDIDATE.lastIndex],
        path: [open, source.indexOf(match[1] ?? "", open)],
      });
    } else {
      // Prose or a value declaration may run into a declaration of types.
      TYPE_CANDIDATE.lastIndex = match.index + "import".length;
    }
  }
  if (candidates.length === 0) return source;
  let kept = "";
  let from = 0;
  for (const { span } of erased(file, source, candidates)) {
    kept += source.slice(from, span[0]);
    from = span[1];
  }
  return kept + source.slice(from);
}

/** Helpers beside the tests: they start scripts on the tests' behalf. */
const TEST_SUPPORT = /(?:^|\/)(?:__tests__|test-helpers)\//;

/**
 * Verifier sources that read the parsed documents and data files themselves;
 * the names they spell lead to them, and their importers lead to the tests.
 */
const VERIFIER_INPUTS =
  /^(?:design\/hub-storage\/[^/]+|tools\/design\/hub-freeze-inputs)\.ts$/;

/**
 * Hub design inputs and recorded digests lead to the freeze gate through
 * the contract input set.
 */
const FROZEN_INPUTS =
  /^design\/hub-(?:protocol|storage|parity|contract-digests)\//;
const INPUT_SET = "design/hub-protocol/contract-inputs.json";

/**
 * Documents a verifier parses as its input, so a change to one is a change to
 * what its test checks. Other prose reaches no test.
 */
const PARSED_DOCUMENTS = /^design\/hub-storage\/[^/]+\.md$/;

/** Prose leads to tests only as a fixture or parsed document, which a test reads as data. */
const isProse = (file: string) =>
  /\.md$/.test(file) &&
  !/(?:^|\/)fixtures\//.test(file) &&
  !PARSED_DOCUMENTS.test(file);

const isDeclaration = (file: string) => /\.d\.[cm]?ts$/.test(file);

/** Reads the repository at `root`. */
export const fileReader =
  (root: string): ReadFile =>
  (file) =>
    readRegularFile(join(root, file));

function loaderOf(file: string): Bun.JavaScriptLoader | undefined {
  return isDeclaration(file) ? undefined : LOADERS[posix.extname(file)];
}

const transpilers = new Map<Bun.JavaScriptLoader, Bun.Transpiler>();

function transpilerOf(loader: Bun.JavaScriptLoader): Bun.Transpiler {
  let transpiler = transpilers.get(loader);
  if (transpiler === undefined) {
    transpiler = new Bun.Transpiler({ loader });
    transpilers.set(loader, transpiler);
  }
  return transpiler;
}

/**
 * `make` with what it made of each file kept until the file's text changes:
 * most of a walk is parsing, and a process that walks for several changes, as
 * the tests of the plans do, then parses each file once.
 */
function perText<T>(make: (file: string, source: string) => T) {
  const made = new Map<string, { source: string; value: T }>();
  return (file: string, source: string): T => {
    const last = made.get(file);
    if (last?.source === source) return last.value;
    const value = make(file, source);
    made.set(file, { source, value });
    return value;
  };
}

/** The specifiers `source` loads at run time; throws when it does not parse. */
const scanSpecifiers = perText((file, source): readonly string[] => {
  const loader = loaderOf(file);
  if (loader === undefined) return [];
  // The scanner refuses a `#!` line, which Bun itself skips when running.
  const body = source.startsWith("#!") ? `//${source}` : source;
  return transpilerOf(loader)
    .scanImports(body)
    .map((entry) => entry.path);
});

/** The known file a relative specifier in `from` loads, if any. */
function resolveSpecifier(
  specifier: string,
  from: string,
  known: Set<string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const query = specifier.search(/[?#]/);
  const path = query < 0 ? specifier : specifier.slice(0, query);
  const target = posix.normalize(posix.join(posix.dirname(from), path));
  // TypeScript sources are imported under their compiled `.js` name too.
  const compiled = target.replace(/\.[cm]?jsx?$/, "");
  const candidates = [
    target,
    ...IMPLIED.map((suffix) => target + suffix),
    ...(compiled === target ? [] : [`${compiled}.ts`, `${compiled}.tsx`]),
  ];
  return candidates.find((candidate) => known.has(candidate));
}

function append(lists: Map<string, string[]>, key: string, value: string) {
  const list = lists.get(key);
  if (list === undefined) lists.set(key, [value]);
  else list.push(value);
}

/** What `bunfig.toml` says about test runs; undefined when it cannot be read. */
export function testConfig(
  known: Set<string>,
  read: ReadFile,
): { preload: string[]; ignored: Bun.Glob[] } | undefined {
  if (!known.has(BUNFIG)) return { preload: [], ignored: [] };
  try {
    const { test } = Bun.TOML.parse(read(BUNFIG)) as {
      test?: { preload?: string[]; pathIgnorePatterns?: string[] };
    };
    return {
      preload: (test?.preload ?? []).map((file) => posix.normalize(file)),
      ignored: (test?.pathIgnorePatterns ?? []).map((p) => new Bun.Glob(p)),
    };
  } catch (error) {
    swallow(error, `${BUNFIG} unreadable: every test run counts as affected`);
    return undefined;
  }
}

/** The files `bun test` runs: test names outside its ignored paths. */
export function runnableTests(tracked: string[], read: ReadFile): string[] {
  const ignored = testConfig(new Set(tracked), read)?.ignored ?? [];
  return tracked.filter(
    (file) => TEST_FILE.test(file) && !ignored.some((g) => g.match(file)),
  );
}

/** Whether `file` is `path` or ends in it at a directory boundary. */
const pathEndsWith = (file: string, path: string) =>
  file === path || file.endsWith(`/${path}`);

/** What the walk follows, read from the code files of the repository. */
interface Edges {
  imports: Map<string, string[]>;
  importers: Map<string, string[]>;
  /** By file name: the test code spelling it, and the path it spells. */
  namedBy: Map<string, { by: string; path: string }[]>;
  /** By test code: the directory paths it spells. */
  dirs: Map<string, Set<string>>;
  /** The code files that could not be read or scanned. */
  opaque: string[];
}

/** The directory paths and the file names (with any path) `source` spells. */
const scanSpelled = perText((file, source) => {
  const text = withoutTypeOnly(file, source);
  return {
    dirs: new Set((text.match(DIR_PATH) ?? []).map(bare)),
    files: [...new Set(text.match(FILE_NAME))].map(bare),
  };
});

/** Adds what `file` imports and, for test code, the file names it spells. */
function addEdges(
  edges: Edges,
  file: string,
  source: string,
  specifiers: readonly string[],
  known: Set<string>,
  tests: Set<string>,
) {
  const targets = specifiers.flatMap(
    (specifier) => resolveSpecifier(specifier, file, known) ?? [],
  );
  edges.imports.set(file, targets);
  for (const target of targets) append(edges.importers, target, file);
  if (
    !tests.has(file) &&
    !TEST_SUPPORT.test(file) &&
    !VERIFIER_INPUTS.test(file)
  )
    return;
  const { dirs, files } = scanSpelled(file, source);
  edges.dirs.set(file, dirs);
  for (const path of files) {
    const name = posix.basename(path);
    const named = edges.namedBy.get(name);
    if (named === undefined) edges.namedBy.set(name, [{ by: file, path }]);
    else named.push({ by: file, path });
  }
}

function readEdges(
  tracked: string[],
  known: Set<string>,
  tests: Set<string>,
  read: ReadFile,
): Edges {
  const edges: Edges = {
    imports: new Map(),
    importers: new Map(),
    namedBy: new Map(),
    dirs: new Map(),
    opaque: [],
  };
  for (const file of tracked) {
    if (loaderOf(file) === undefined) continue;
    try {
      const source = read(file);
      const specifiers = scanSpecifiers(file, source);
      addEdges(edges, file, source, specifiers, known, tests);
    } catch (error) {
      swallow(error, `${file} unscanned: it counts as reached`);
      edges.opaque.push(file);
    }
  }
  return edges;
}

/** Files every test run loads, scanned only from the test startup chain. */
export function testStartupFiles(
  tracked: string[],
  read: ReadFile,
): string[] | undefined {
  const known = new Set(tracked);
  const config = testConfig(known, read);
  if (config === undefined) return undefined;
  const loaded = new Set([BUNFIG, LAUNCHER, ...config.preload]);
  const pending = [...loaded];
  try {
    while (pending.length) {
      const file = pending.pop() as string;
      if (!known.has(file) || loaderOf(file) === undefined) continue;
      for (const specifier of scanSpecifiers(file, read(file))) {
        const target = resolveSpecifier(specifier, file, known);
        if (target !== undefined && !loaded.has(target)) {
          loaded.add(target);
          pending.push(target);
        }
      }
    }
  } catch (error) {
    swallow(
      error,
      "test startup unreadable: every test run counts as affected",
    );
    return undefined;
  }
  return [...loaded];
}

/** How many of `files` carry each file name. */
function nameCounts(files: Set<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of files) {
    const name = posix.basename(file);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

/** Whether `file` lives inside the workspace packages (`packages/`). */
const isPackage = (file: string) => file.startsWith("packages/");

/**
 * Whether `by` spelling `path` can name `file`. Across the workspace-package
 * boundary (`packages/` vs the rest of the repository), only a path spelling
 * `file` itself counts, or one that `by` also spells the rest of as a
 * directory (a working directory such as `packages/hub/src` with `main.ts`);
 * bare names and generic suffixes such as `src/index.ts` never cross it alone.
 * Relative imports (static and dynamic) add edges separately. A workspace
 * package specifier such as `@jig/protocol` resolves to no file here, so the
 * catalog's `impliedBy` edges select that package's consumers.
 */
function namesFile(
  file: string,
  by: string,
  path: string,
  shared: boolean,
  dirs: Set<string> | undefined,
): boolean {
  if (isPackage(file) !== isPackage(by))
    return (
      path === file ||
      (file.endsWith(`/${path}`) &&
        dirs?.has(file.slice(0, -path.length - 1)) === true)
    );
  return !shared || !path.includes("/") || pathEndsWith(file, path);
}

/** The test code that names `file`, as far as its text can tell. */
function namersOf(
  file: string,
  edges: Edges,
  counts: Map<string, number>,
): string[] {
  const name = posix.basename(file);
  const shared = (counts.get(name) ?? 0) > 1;
  return (edges.namedBy.get(name) ?? [])
    .filter(({ by, path }) =>
      namesFile(file, by, path, shared, edges.dirs.get(by)),
    )
    .map(({ by }) => by);
}

/** The changed files, the opaque ones and everything leading back to them. */
function walkBack(
  changed: string[],
  edges: Edges,
  known: Set<string>,
  tests: Set<string>,
): Set<string> {
  const counts = nameCounts(known);
  const reached = new Set([...changed, ...edges.opaque]);
  for (const file of reached) {
    for (const importer of edges.importers.get(file) ?? [])
      reached.add(importer);
    if (FROZEN_INPUTS.test(file) && known.has(INPUT_SET))
      reached.add(INPUT_SET);
    // A test is run, never started by another, so a name leads on from code only.
    if (tests.has(file) || isProse(file)) continue;
    for (const namer of namersOf(file, edges, counts)) reached.add(namer);
  }
  return reached;
}

/**
 * The test files `changed` can affect, walking back through `tracked`, and
 * the changed files every test run loads (`bunfig.toml`, the launcher, its
 * preloads and what they import), which no selection of tests can narrow. A file name several
 * files share leads on only where the text spells enough of the path to tell
 * which is meant; a bare or under-qualified name crosses the `packages/`
 * boundary only beside the directory it sits in, while relative imports
 * always count.
 */
export function testReach(
  changed: string[],
  tracked: string[],
  read: ReadFile,
): TestReach {
  if (changed.length === 0) return NO_REACH;
  // A deleted file is no longer tracked, and what imported it is still owed.
  const known = new Set([...tracked, ...changed]);
  const config = testConfig(known, read);
  const tests = new Set(runnableTests(tracked, read));
  const edges = readEdges(tracked, known, tests, read);
  const reached = walkBack(changed, edges, known, tests);
  return {
    tests: [...reached]
      .filter((file) => tests.has(file))
      .sort((a, b) => a.localeCompare(b)),
    everyRun: everyRunFiles(
      changed,
      config,
      edges.imports,
      new Set(edges.opaque),
    ),
  };
}

/** The changed files among what every test run loads. */
function everyRunFiles(
  changed: string[],
  config: ReturnType<typeof testConfig>,
  imports: Map<string, string[]>,
  opaque: Set<string>,
): string[] {
  if (config === undefined) return changed;
  const loaded = new Set([BUNFIG, LAUNCHER, ...config.preload]);
  for (const file of loaded)
    for (const target of imports.get(file) ?? []) loaded.add(target);
  // A preload that cannot be scanned may load any file.
  if ([...loaded].some((file) => opaque.has(file))) return changed;
  return changed.filter((file) => loaded.has(file));
}
