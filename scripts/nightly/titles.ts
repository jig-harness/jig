// Whether a test bun names still exists in the source: the check that keeps
// the nightly baseline (baseline.ts) from naming tests that are gone. A
// test's full name is its `describe` titles and its own, joined by ` > `. It
// exists when a test declaration (declarations.ts) in the test file, or in a
// file it imports, directly or not, by a relative path, carries that chain
// of titles: shared suites declare tests for the files that import them. The
// files are parsed, so a string that only looks like a title (an assertion's
// expected text, a fixture, a comment) never counts, and a test moved to
// another block no longer answers to its old name. A test declared in a
// floating function (a shared suite, a helper) may sit under any nesting of
// the closure's blocks before its own chain, since its caller decides where
// it runs. The check is an approximation that reads no calls or scopes: an
// unused helper, a computed title or a local function named like a runner can
// keep an entry here. The nightly run, which knows what ran, reports an entry
// its file's results no longer name. A title that is neither a literal nor taken from one of its
// file's string literals cannot be found, so its entry is reported: the
// remedy is to name the test with a literal.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { UNNAMED } from "./baseline.ts";
import {
  type Declaration,
  declarations,
  type Kind,
  type Parsed,
  parse,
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

/**
 * A source that may declare a test or offer a runner: it calls a declarer,
 * names one of its modifiers (`it(`, `test.skip`), takes one as a value
 * (`const run = test;`), or imports from `bun:test`. A match in prose only
 * costs a parse.
 */
const MAY_DECLARE =
  /(?<![.\w$])(?:describe|test|it)\s*(?:\(|\.\s*(?:skip|only|todo|if|skipIf|todoIf|each|failing|concurrent|serial)\b)|[=?:]\s*(?:describe|test|it)\s*(?:[;,:}]|$)|bun:test/m;

/** A test file, which is always read for its declarations: it may call a runner it destructures. */
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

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
const inside = (root: string, path: string) =>
  !relative(root, path).startsWith("..") &&
  !path.split(sep).includes("node_modules");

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

/** One file read: its imports, and its tree, or its source while no cue to parse it has shown. */
interface Read {
  parsed: Parsed | undefined;
  imports: string[];
  data: string[];
  source: string;
}

/** Finds a recorded test's declaration in a test file and what it imports; reads each file once. */
export class TitleIndex {
  private readonly perFile = new Map<string, Read>();
  private readonly perDeclarations = new Map<string, Declaration[]>();
  private readonly perTest = new Map<string, Closure>();
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  private read(path: string): Read {
    let known = this.perFile.get(path);
    if (!known) {
      const source = readFileSync(path, "utf8");
      const all = imports(this.root, path, source);
      known = {
        parsed: undefined,
        imports: all.filter((p) => SCRIPT.test(p)),
        data: all.filter((p) => p.endsWith(".json")),
        source,
      };
      if (TEST_FILE.test(path) || MAY_DECLARE.test(source))
        this.parse(path, known);
      this.perFile.set(path, known);
    }
    return known;
  }

  /** Parse a file read, with the strings of the JSON data it imports. */
  private parse(path: string, known: Read): void {
    known.parsed = parse(known.source, relative(this.root, path));
    for (const data of known.data)
      for (const text of jsonStrings(readFileSync(data, "utf8")))
        known.parsed.strings.add(text);
  }

  /** The files a test file reaches by relative imports, itself first. */
  private files(file: string): string[] {
    const queue = [resolve(join(this.root, file))];
    const seen = new Set(queue);
    for (const path of queue)
      for (const imported of this.read(path).imports)
        if (!seen.has(imported)) {
          seen.add(imported);
          queue.push(imported);
        }
    return queue;
  }

  /** A file's declarations, with the declarer properties its closure offers for the keys it destructures. */
  private declared(path: string, runnerKeys: Map<string, Kind>) {
    const { parsed } = this.read(path);
    if (!parsed) return [];
    const offered = [...runnerKeys]
      .filter(([key]) => parsed.destructures.has(key))
      .sort(([a], [b]) => a.localeCompare(b));
    const key = `${path}\n${JSON.stringify(offered)}`;
    let found = this.perDeclarations.get(key);
    if (!found) {
      found = declarations(parsed, new Map(offered));
      this.perDeclarations.set(key, found);
    }
    return found;
  }

  private closure(file: string): Closure {
    let all = this.perTest.get(file);
    if (all) return all;
    const paths = this.files(file);
    const runnerKeys = new Map(
      paths.flatMap((path) => [...(this.read(path).parsed?.runnerKeys ?? [])]),
    );
    // A helper that only calls a runner it destructures shows no cue of its
    // own, so one that names a runner the closure offers is parsed too.
    for (const path of paths) {
      const known = this.read(path);
      const names = (key: string) => known.source.includes(key);
      if (!known.parsed && [...runnerKeys.keys()].some(names))
        this.parse(path, known);
    }
    const found = paths.flatMap((path) => this.declared(path, runnerKeys));
    all = {
      declarations: found,
      blocks: found.filter((d) => d.kind === "block"),
    };
    this.perTest.set(file, all);
    return all;
  }

  /**
   * Whether `name` is declared: a test's chain of titles, or for a hook's
   * failure, `(unnamed)`, a block's, matches the name's parts, a title
   * holding ` > ` matched as a run of parts. A floating declaration's chain
   * may follow any nesting of the closure's blocks. Throws an
   * UnparsableSource for a file that does not parse.
   */
  has(file: string, name: string): boolean {
    const { declarations: found, blocks } = this.closure(file);
    const parts = name.split(" > ");
    const hook = parts.at(-1) === UNNAMED;
    if (hook) parts.pop();
    if (!parts.length) return hook;
    const kind: Kind = hook ? "block" : "test";
    const prefixes = blockPrefixes(blocks, parts);
    return found.some((d) => d.kind === kind && sits(d, parts, prefixes));
  }
}
