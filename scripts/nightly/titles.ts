// Whether a test bun names still exists in the source: the check that keeps
// the nightly baseline (baseline.ts) from naming tests that are gone. A
// test's full name is its `describe` titles and its own, joined by ` > `. It
// exists when a test declaration (declarations.ts) in the test file, or in a
// file it imports, directly or not, by a relative path, carries that chain
// of titles: shared suites declare tests for the files that import them. In
// prefilter mode (the default) the named test file is checked first, and
// imports are expanded one depth at a time only while the test is not
// found, so files the search never reaches are not read or parsed; with
// `prefilter: false` the whole closure is read before answering, so an
// unparsable import throws even when the named file declares the test.
// Each reached file is parsed, so a string that only looks like a title (an
// assertion's expected text, a fixture, a comment) never counts, and a test
// moved to another block no longer answers to its old name. Prefilter mode
// deliberately narrows "cannot check" coverage: a recorded test found
// before an unparsable file deeper in its import closure passes instead of
// reporting that the closure cannot be checked. Only a test not found
// sooner expands far enough to reach the unparsable file and report it. A
// test declared in a
// floating function (a shared suite, a helper) may sit under any nesting of
// the closure's blocks before its own chain, since its caller decides where
// it runs. A runner passes from one file to another only as an object
// property that is destructured. The check is an approximation that reads no
// calls or scopes: an unused helper, a computed title or a local function
// named like a runner can keep an entry here. The nightly run, which knows what ran, reports an entry
// its file's results no longer name. A title that is neither a literal nor taken from one of its
// file's string literals cannot be found, so its entry is reported: the
// remedy is to name the test with a literal.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { UNNAMED } from "./baseline.ts";
import {
  type Declaration,
  declarations,
  type Kind,
  offeredRunners,
  type Parsed,
  parse,
  type Runner,
  type Title,
  titleMatches,
  UnparsableSource,
} from "./declarations.ts";

export { UnparsableSource } from "./declarations.ts";

const EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts"];

/** The files that can declare tests: a JSON or text import declares none. */
const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Every string a JSON document holds, keys and values, where a table-driven test may take its titles. */
function jsonStrings(text: string): string[] {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") found.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object")
      for (const [key, inner] of Object.entries(value)) {
        found.push(key);
        visit(inner);
      }
  };
  try {
    visit(JSON.parse(text));
  } catch {
    // Data that is not JSON offers no rows; it declares nothing either way.
  }
  return found;
}

const LOADERS = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
  js: new Bun.Transpiler({ loader: "js" }),
};

/** The specifiers a source imports or re-exports from at run time, static and dynamic. */
function specifiers(source: string, file: string): string[] {
  const loader = file.endsWith("x")
    ? LOADERS.tsx
    : /\.[cm]?ts$/.test(file)
      ? LOADERS.ts
      : LOADERS.js;
  try {
    // The scanner refuses a script's `#!` line, which imports nothing.
    const code = source.replace(/^#![^\n]*/, "");
    return loader.scanImports(code).map((found) => found.path);
  } catch (error) {
    throw new UnparsableSource(`${file} does not parse: ${String(error)}`);
  }
}

/** Whether a resolved import is a file under `root`, outside its dependencies. */
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return (
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel) &&
    !path.split(sep).includes("node_modules")
  );
};

/** The relative imports of `file` that resolve to a file under `root`. */
function imports(root: string, file: string, source: string): string[] {
  const found: string[] = [];
  for (const specifier of specifiers(source, file)) {
    if (!/^\.{1,2}\//.test(specifier)) continue;
    const base = resolve(dirname(file), specifier);
    const path = EXTENSIONS.map((ext) => base + ext).find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    );
    if (path && inside(root, path)) found.push(path);
  }
  return found;
}

/** A run of a name's parts, as one title may hold ` > `. */
const run = (parts: string[], start: number, end: number) =>
  parts.slice(start, end).join(" > ");

/** Each start from which `chain` consumes the parts through the last, run by run. */
function starts(chain: Title[], parts: string[]): number[] {
  let ends = [parts.length];
  for (let i = chain.length - 1; i >= 0 && ends.length; i--) {
    const title = chain[i] as Title;
    const next = new Set<number>();
    for (const end of ends)
      for (let start = 0; start < end; start++)
        if (titleMatches(title, run(parts, start, end))) next.add(start);
    ends = [...next];
  }
  return ends;
}

/**
 * Whether a declaration's chain ends the parts: as the whole of them, or for
 * a floating one after a prefix that `prefixes` says is some blocks' nesting.
 */
const sits = (d: Declaration, parts: string[], prefixes: boolean[]) =>
  starts(d.chain, parts).some(
    (start) => start === 0 || (d.floating && prefixes[start]),
  );

/**
 * For each `end`, whether the first `end` parts are a nesting of `blocks`:
 * one block's own chain, or a floating one's inside another such nesting.
 * Sibling blocks never combine.
 */
function blockPrefixes(blocks: Declaration[], parts: string[]): boolean[] {
  const reachable = [true];
  for (let end = 1; end <= parts.length; end++)
    reachable[end] = blocks.some((b) =>
      sits(b, parts.slice(0, end), reachable),
    );
  return reachable;
}

/** What a test file and its imports declare. */
interface Closure {
  declarations: Declaration[];
  /** Every block the closure declares, where a floating declaration may sit. */
  blocks: Declaration[];
}

/** One file read: its tree, and its resolved script imports once scanned. */
interface Read {
  source: string;
  parsed: Parsed;
  imports?: string[];
}

/** Incremental BFS state over a test file's relative script imports. */
interface Frontier {
  paths: string[];
  seen: Set<string>;
  expanded: number;
}

export interface TitleIndexOptions {
  /**
   * Check the named test file first and expand imports lazily by depth;
   * `false` reads the whole import closure before answering. Default: `true`.
   */
  prefilter?: boolean;
}

const EMPTY_RUNNERS: ReadonlyMap<string, Runner> = new Map();
const isBlock = (declaration: Declaration): boolean =>
  declaration.kind === "block";

function matches(
  found: Declaration[],
  blocks: Declaration[],
  kind: Kind,
  parts: string[],
): boolean {
  const prefixes = blockPrefixes(blocks, parts);
  return found.some((d) => d.kind === kind && sits(d, parts, prefixes));
}

/** Finds a recorded test's declaration in a test file and what it imports; reads each file once. */
export class TitleIndex {
  private readonly perFile = new Map<string, Read>();
  private readonly perDeclarations = new Map<string, Declaration[]>();
  private readonly perOffered = new Map<string, Map<string, Runner>>();
  private readonly perFrontier = new Map<string, Frontier>();
  private readonly perTest = new Map<string, Closure>();
  private readonly root: string;
  private readonly prefilter: boolean;
  constructor(root: string, options: TitleIndexOptions = {}) {
    this.root = root;
    this.prefilter = options.prefilter ?? true;
  }

  /** Parse a file once without scanning its imports yet. */
  private readParsed(path: string): Read {
    let known = this.perFile.get(path);
    if (!known) {
      const source = readFileSync(path, "utf8");
      const parsed = parse(source, relative(this.root, path));
      known = { source, parsed };
      this.perFile.set(path, known);
    }
    return known;
  }

  /** Scan a file's imports once, loading any JSON strings it imports into its parsed strings. */
  private expandImports(path: string): string[] {
    const known = this.readParsed(path);
    if (!known.imports) {
      const all = imports(this.root, path, known.source);
      for (const data of all.filter((p) => p.endsWith(".json")))
        for (const text of jsonStrings(readFileSync(data, "utf8")))
          known.parsed.strings.add(text);
      known.imports = all.filter((p) => SCRIPT.test(p));
      known.source = "";
    }
    return known.imports;
  }

  /** The files a test file reaches by relative imports, itself first. */
  private files(file: string): string[] {
    const queue = [resolve(join(this.root, file))];
    const seen = new Set(queue);
    for (const path of queue)
      for (const imported of this.expandImports(path))
        if (!seen.has(imported)) {
          seen.add(imported);
          queue.push(imported);
        }
    return queue;
  }

  private frontier(file: string, startPath: string): Frontier {
    let state = this.perFrontier.get(file);
    if (!state) {
      state = { paths: [startPath], seen: new Set([startPath]), expanded: 0 };
      this.perFrontier.set(file, state);
    }
    return state;
  }

  /**
   * The keys of `runnerKeys` a file destructures, all that changes how it
   * reads, and a cache key for the file read with them.
   */
  private takes(path: string, runnerKeys: ReadonlyMap<string, Runner>) {
    const { destructures } = this.readParsed(path).parsed;
    const taken = [...runnerKeys]
      .filter(([key]) => destructures.has(key))
      .sort(([a], [b]) => a.localeCompare(b));
    return {
      taken: new Map(taken),
      key: `${path}\n${JSON.stringify(taken)}`,
    };
  }

  /** A file's declarations, with the declarer properties its closure offers for the keys it destructures. */
  private declared(path: string, runnerKeys: ReadonlyMap<string, Runner>) {
    const { taken, key } = this.takes(path, runnerKeys);
    let found = this.perDeclarations.get(key);
    if (!found) {
      found = declarations(this.readParsed(path).parsed, taken);
      this.perDeclarations.set(key, found);
    }
    return found;
  }

  /** The declarer properties a file offers, given those it may take. */
  private offered(path: string, runnerKeys: ReadonlyMap<string, Runner>) {
    const { taken, key } = this.takes(path, runnerKeys);
    let found = this.perOffered.get(key);
    if (!found) {
      found = offeredRunners(this.readParsed(path).parsed, taken);
      this.perOffered.set(key, found);
    }
    return found;
  }

  /** The declarer properties these files offer, followed until none forwards a new one. */
  private runnerKeys(paths: string[]): Map<string, Runner> {
    const keys = new Map<string, Runner>();
    for (let grew = true; grew; ) {
      grew = false;
      for (const path of paths)
        for (const [key, runner] of this.offered(path, keys)) {
          const known = keys.get(key);
          // A key one file offers plain and another through `.each` is `.each`.
          if (!known || (runner.each && !known.each)) {
            keys.set(key, {
              kind: known?.kind ?? runner.kind,
              each: runner.each,
            });
            grew = true;
          }
        }
    }
    return keys;
  }

  private closure(file: string): Closure {
    let all = this.perTest.get(file);
    if (all) return all;
    const paths = this.files(file);
    const runnerKeys = this.runnerKeys(paths);
    const found = paths.flatMap((path) => this.declared(path, runnerKeys));
    all = {
      declarations: found,
      blocks: found.filter(isBlock),
    };
    this.perTest.set(file, all);
    return all;
  }

  /**
   * Whether `paths` reached so far already prove `name` exists. Plain
   * declarations (without destructured runner keys) are always monotonic under
   * further import expansion; destructured runner keys are monotonic whenever
   * `name` holds neither `%` nor `$`, so a later `.each` upgrade cannot narrow
   * a literal title that already matched.
   */
  private matchesReached(
    paths: string[],
    kind: Kind,
    parts: string[],
    safeForEarlyRunnerKeys: boolean,
  ): boolean {
    const plain = paths.flatMap((path) => this.declared(path, EMPTY_RUNNERS));
    if (matches(plain, plain.filter(isBlock), kind, parts)) return true;
    if (
      safeForEarlyRunnerKeys &&
      paths.some((path) => this.readParsed(path).parsed.destructures.size > 0)
    ) {
      const keys = this.runnerKeys(paths);
      if (keys.size > 0) {
        const withRunners = paths.flatMap((path) => this.declared(path, keys));
        if (matches(withRunners, withRunners.filter(isBlock), kind, parts))
          return true;
      }
    }
    return false;
  }

  /** Expand one BFS layer of relative script imports in `state`. */
  private expandLayer(state: Frontier): void {
    const limit = state.paths.length;
    for (; state.expanded < limit; state.expanded++) {
      const current = state.paths[state.expanded] as string;
      for (const imported of this.expandImports(current)) {
        if (state.seen.has(imported)) continue;
        state.seen.add(imported);
        state.paths.push(imported);
      }
    }
  }

  /** Expand imports lazily by BFS depth until `name` matches or the closure ends. */
  private hasInImports(
    file: string,
    startPath: string,
    kind: Kind,
    parts: string[],
    safeForEarlyRunnerKeys: boolean,
  ): boolean {
    const cached = this.perTest.get(file);
    if (cached) return matches(cached.declarations, cached.blocks, kind, parts);
    const state = this.frontier(file, startPath);
    if (
      state.expanded > 0 &&
      this.matchesReached(state.paths, kind, parts, safeForEarlyRunnerKeys)
    )
      return true;
    while (state.expanded < state.paths.length) {
      this.expandLayer(state);
      if (this.matchesReached(state.paths, kind, parts, safeForEarlyRunnerKeys))
        return true;
    }
    const keys = this.runnerKeys(state.paths);
    const found = state.paths.flatMap((path) => this.declared(path, keys));
    const blocks = found.filter(isBlock);
    this.perTest.set(file, { declarations: found, blocks });
    return matches(found, blocks, kind, parts);
  }

  /**
   * Whether `name` is declared: a test's chain of titles, or for a hook's
   * failure, `(unnamed)`, a block's, matches the name's parts, a title
   * holding ` > ` matched as a run of parts. A floating declaration's chain
   * may follow any nesting of the closure's blocks. In prefilter mode (the
   * default) checks the named test file first, then expands imports one
   * depth at a time, so an import that does not parse throws an
   * UnparsableSource only when the test is not found in the files reached
   * before it; with `prefilter: false` it reads the whole closure first and
   * throws even when the named file declares the test.
   */
  has(file: string, name: string): boolean {
    const parts = name.split(" > ");
    const hook = parts.at(-1) === UNNAMED;
    if (hook) parts.pop();
    if (!this.prefilter) {
      const { declarations: found, blocks } = this.closure(file);
      return parts.length
        ? matches(found, blocks, hook ? "block" : "test", parts)
        : hook;
    }
    const startPath = resolve(join(this.root, file));
    this.readParsed(startPath);
    if (!parts.length) return hook;
    const kind: Kind = hook ? "block" : "test";
    const own = this.declared(startPath, EMPTY_RUNNERS);
    if (matches(own, own.filter(isBlock), kind, parts)) return true;
    return this.hasInImports(
      file,
      startPath,
      kind,
      parts,
      !name.includes("%") && !name.includes("$"),
    );
  }
}
