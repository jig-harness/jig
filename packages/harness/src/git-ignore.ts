// Scope: whether git ignores a path, answered without running a process. The
// rules are the `.gitignore` files the checked-out commit holds (read from its
// objects, never from the disk, so nothing can swap them) and the shared
// repository's `info/exclude`. The person's global ignore file and
// `core.excludesFile` are not read. Patterns come from repository content, so
// they are matched by iterative matchers with no exponential case: one over
// the bytes of a path segment, one over the segments of a path.
import { readRegularSync } from "./bounded.ts";
import type { GitObjects } from "./git-objects.ts";
import { type Checkpoint, checkPoint } from "./time.ts";
import { join } from "node:path";

/** What the matcher needs of an index or tree entry. */
export interface IgnoreEntry {
  readonly mode: number;
  readonly sha: string;
}

/** What answers: whether the path is ignored, or why that cannot be known. */
export type IgnoreAnswer =
  | { readonly ok: true; readonly ignored: boolean }
  | { readonly ok: false; readonly problem: string };

export interface GitIgnore {
  /** Whether git ignores `path` (relative to the worktree, `/`-separated). */
  check(path: string, isDirectory: boolean): IgnoreAnswer;
}

export interface IgnoreSource {
  readonly objects: GitObjects;
  /** The files of the checked-out commit by path. */
  readonly files: ReadonlyMap<string, IgnoreEntry>;
  /** The shared git directory, whose `info/exclude` is read. */
  readonly commonDir: string;
  readonly checkpoint?: Checkpoint | undefined;
}

const MAX_RULE_FILE_BYTES = 1 << 20;
const REGULAR_MODES = new Set([0o100644, 0o100755]);

const STAR = -1;
const ANY = -2;
/** A byte test: a bracket expression, or a pattern that can never match. */
type ByteTest = (byte: number) => boolean;
type Token = number | ByteTest;
type Segment =
  | { readonly globstar: true }
  | { readonly globstar: false; readonly tokens: readonly Token[] };

interface Rule {
  readonly negate: boolean;
  readonly dirOnly: boolean;
  /** No slash: matched against the name alone, at any depth. */
  readonly nameOnly: boolean;
  readonly segments: readonly Segment[];
}

const NEVER: ByteTest = () => false;
const SLASH = 0x2f;
const BACKSLASH = 0x5c;
const OPEN = 0x5b;
const CLOSE = 0x5d;
const COLON = 0x3a;

const POSIX: Readonly<Record<string, ByteTest>> = {
  alnum: (b) => isAlpha(b) || isDigit(b),
  alpha: (b) => isAlpha(b),
  blank: (b) => b === 0x20 || b === 0x09,
  cntrl: (b) => b < 0x20 || b === 0x7f,
  digit: (b) => isDigit(b),
  graph: (b) => b > 0x20 && b < 0x7f,
  lower: (b) => b >= 0x61 && b <= 0x7a,
  print: (b) => b >= 0x20 && b < 0x7f,
  punct: (b) => b > 0x20 && b < 0x7f && !isAlpha(b) && !isDigit(b),
  space: (b) => b === 0x20 || (b >= 0x09 && b <= 0x0d),
  upper: (b) => b >= 0x41 && b <= 0x5a,
  xdigit: (b) =>
    isDigit(b) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66),
};

function isDigit(b: number): boolean {
  return b >= 0x30 && b <= 0x39;
}

function isAlpha(b: number): boolean {
  return (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
}

interface ClassRead {
  readonly test: ByteTest;
  readonly next: number;
}

/** One member of a bracket expression, read at `at`. */
interface Member {
  readonly test?: ByteTest;
  readonly byte: number;
  readonly next: number;
}

/** The bracket expression's `[:name:]` class at `at`, when there is one. */
function posixMember(
  text: Uint8Array,
  at: number,
): Member | "unknown" | undefined {
  if (text[at] !== OPEN || text[at + 1] !== COLON) return undefined;
  for (let end = at + 2; end + 1 < text.length; end += 1) {
    if (text[end] !== COLON || text[end + 1] !== CLOSE) continue;
    const name = Buffer.from(text.subarray(at + 2, end)).toString("latin1");
    const test = POSIX[name];
    return test === undefined ? "unknown" : { test, byte: -1, next: end + 2 };
  }
  return undefined;
}

/** A member of a bracket expression read at `at`, what comes before a range, and where the next begins. */
interface Taken {
  readonly test: ByteTest;
  readonly previous: number;
  readonly next: number;
}

/** The member of a bracket expression at `at`, or `undefined` when it never closes. */
function takeMember(
  text: Uint8Array,
  at: number,
  previous: number,
): Taken | undefined {
  const posix = posixMember(text, at);
  if (posix === "unknown")
    return { test: NEVER, previous: -1, next: text.length };
  if (posix?.test !== undefined)
    return { test: posix.test, previous: -1, next: posix.next };
  let place = at;
  let byte = text[place];
  if (byte === BACKSLASH) {
    place += 1;
    byte = text[place];
  }
  if (byte === undefined) return undefined;
  const after = text[place + 1];
  if (
    byte === 0x2d &&
    previous >= 0 &&
    after !== CLOSE &&
    after !== undefined
  ) {
    place += 1;
    let top = after;
    if (top === BACKSLASH) {
      place += 1;
      top = text[place] ?? -1;
      if (top < 0) return undefined;
    }
    const [low, high] = [previous, top];
    return {
      test: (b) => b >= low && b <= high,
      previous: -1,
      next: place + 1,
    };
  }
  const literal = byte;
  return { test: (b) => b === literal, previous: literal, next: place + 1 };
}

/** A bracket expression starting at the `[` at `start`, or `undefined` when it never closes. */
function readClass(text: Uint8Array, start: number): ClassRead | undefined {
  let at = start + 1;
  const negate = text[at] === 0x21 || text[at] === 0x5e;
  if (negate) at += 1;
  const tests: ByteTest[] = [];
  let previous = -1;
  for (let first = true; ; first = false) {
    if (at >= text.length) return undefined;
    if (text[at] === CLOSE && !first) break;
    const taken = takeMember(text, at, previous);
    if (taken === undefined) return undefined;
    tests.push(taken.test);
    previous = taken.previous;
    at = taken.next;
  }
  return {
    test: (b) => tests.some((test) => test(b)) !== negate,
    next: at + 1,
  };
}

/** The token at `at` and where the next begins, or `undefined` when nothing can match from there. */
function tokenAt(
  text: Uint8Array,
  at: number,
): { readonly token: Token; readonly next: number } | undefined {
  const byte = text[at] as number;
  if (byte === 0x2a) return { token: STAR, next: at + 1 };
  if (byte === 0x3f) return { token: ANY, next: at + 1 };
  if (byte === OPEN) {
    const read = readClass(text, at);
    return read === undefined
      ? undefined
      : { token: read.test, next: read.next };
  }
  if (byte !== BACKSLASH) return { token: byte, next: at + 1 };
  const escaped = text[at + 1];
  return escaped === undefined ? undefined : { token: escaped, next: at + 2 };
}

/** The tokens of one pattern segment. */
function tokensOf(text: Uint8Array): Token[] {
  const tokens: Token[] = [];
  for (let at = 0; at < text.length; ) {
    const read = tokenAt(text, at);
    if (read === undefined) return [...tokens, NEVER];
    if (read.token !== STAR || tokens[tokens.length - 1] !== STAR)
      tokens.push(read.token);
    at = read.next;
  }
  return tokens;
}

function matchesOne(token: Token, byte: number): boolean {
  if (token === ANY) return true;
  return typeof token === "number" ? token === byte : token(byte);
}

/** Whether `tokens` match all of `text`, with the last star taking up the slack. */
function globMatch(tokens: readonly Token[], text: Uint8Array): boolean {
  let t = 0;
  let p = 0;
  let starAt = -1;
  let starText = 0;
  while (t < text.length) {
    const token = tokens[p];
    if (token === STAR) {
      starAt = p;
      starText = t;
      p += 1;
    } else if (token !== undefined && matchesOne(token, text[t] as number)) {
      p += 1;
      t += 1;
    } else if (starAt >= 0) {
      p = starAt + 1;
      starText += 1;
      t = starText;
    } else return false;
  }
  while (tokens[p] === STAR) p += 1;
  return p === tokens.length;
}

/** Whether the segments of a pattern match all of a path's segments. */
function segmentsMatch(
  segments: readonly Segment[],
  path: readonly Uint8Array[],
): boolean {
  let t = 0;
  let p = 0;
  let starAt = -1;
  let starText = 0;
  while (t < path.length) {
    const segment = segments[p];
    if (segment?.globstar === true) {
      // A trailing `**` takes everything that is left; one before it takes
      // zero or more segments.
      if (p === segments.length - 1) return true;
      starAt = p;
      starText = t;
      p += 1;
    } else if (
      segment !== undefined &&
      globMatch(segment.tokens, path[t] as Uint8Array)
    ) {
      p += 1;
      t += 1;
    } else if (starAt >= 0) {
      p = starAt + 1;
      starText += 1;
      t = starText;
    } else return false;
  }
  return p === segments.length;
}

/** A line without its trailing spaces, except those a backslash escapes. */
function trimmed(line: Buffer): Buffer {
  let end = line.length;
  let lastSpace = -1;
  for (let at = 0; at < line.length; at += 1) {
    const byte = line[at];
    if (byte === BACKSLASH) {
      at += 1;
      lastSpace = -1;
    } else if (byte === 0x20) {
      if (lastSpace < 0) lastSpace = at;
    } else lastSpace = -1;
  }
  if (lastSpace >= 0) end = lastSpace;
  return line.subarray(0, end);
}

function segmentOf(text: Uint8Array): Segment {
  const stars = text.length >= 2 && text.every((byte) => byte === 0x2a);
  return stars
    ? { globstar: true }
    : { globstar: false, tokens: tokensOf(text) };
}

/** The rule a line of a rule file states, or `undefined` for a blank or comment line. */
function ruleOf(raw: Buffer): Rule | undefined {
  const crless = raw[raw.length - 1] === 0x0d ? raw.subarray(0, -1) : raw;
  if (crless.length === 0 || crless[0] === 0x23) return undefined;
  let text = trimmed(crless);
  const negate = text[0] === 0x21;
  if (negate) text = text.subarray(1);
  const dirOnly = text[text.length - 1] === SLASH;
  if (dirOnly) text = text.subarray(0, -1);
  if (text.length === 0) return undefined;
  const nameOnly = !text.includes(SLASH);
  if (text[0] === SLASH) text = text.subarray(1);
  const parts: Buffer[] = [];
  for (let from = 0; ; ) {
    const slash = text.indexOf(SLASH, from);
    parts.push(text.subarray(from, slash < 0 ? text.length : slash));
    if (slash < 0) break;
    from = slash + 1;
  }
  return {
    negate,
    dirOnly,
    nameOnly,
    segments: nameOnly
      ? [{ globstar: false, tokens: tokensOf(text) }]
      : parts.map(segmentOf),
  };
}

/** The rules a rule file holds, in file order. */
function rulesOf(bytes: Buffer): readonly Rule[] {
  const start =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const rules: Rule[] = [];
  for (let from = start; from < bytes.length; ) {
    const newline = bytes.indexOf(0x0a, from);
    const end = newline < 0 ? bytes.length : newline;
    const rule = ruleOf(bytes.subarray(from, end));
    if (rule !== undefined) rules.push(rule);
    from = end + 1;
  }
  return rules;
}

/** Whether `rule` matches the path whose segments below the rule file's directory are `below`. */
function ruleMatches(
  rule: Rule,
  below: readonly Uint8Array[],
  isDirectory: boolean,
): boolean {
  if (rule.dirOnly && !isDirectory) return false;
  if (rule.nameOnly) {
    const name = below[below.length - 1];
    const only = rule.segments[0];
    return (
      name !== undefined &&
      only !== undefined &&
      !only.globstar &&
      globMatch(only.tokens, name)
    );
  }
  return segmentsMatch(rule.segments, below);
}

/** What the last matching rule says: ignored, not ignored (a negation), or nothing. */
function verdict(
  rules: readonly Rule[],
  below: readonly Uint8Array[],
  isDirectory: boolean,
): boolean | undefined {
  for (let at = rules.length - 1; at >= 0; at -= 1) {
    const rule = rules[at] as Rule;
    if (ruleMatches(rule, below, isDirectory)) return !rule.negate;
  }
  return undefined;
}

type Rules =
  | { readonly ok: true; readonly rules: readonly Rule[] }
  | { readonly ok: false; readonly problem: string };

class Ignorer implements GitIgnore {
  readonly #source: IgnoreSource;
  readonly #byDirectory = new Map<string, readonly Rule[]>();
  readonly #directories = new Map<string, boolean>();
  #exclude: readonly Rule[] | undefined;

  constructor(source: IgnoreSource) {
    this.#source = source;
  }

  check(path: string, isDirectory: boolean): IgnoreAnswer {
    const names = path.split("/");
    const bytes = names.map((name) => Buffer.from(name, "utf8"));
    for (let depth = 1; depth < names.length; depth += 1) {
      const above = this.#directoryIgnored(names, bytes, depth);
      if (!above.ok || above.ignored) return above;
    }
    return this.#decide(names, bytes, names.length, isDirectory);
  }

  /** Whether the directory of the first `depth` names is ignored by a rule of its own. */
  #directoryIgnored(
    names: readonly string[],
    bytes: readonly Uint8Array[],
    depth: number,
  ): IgnoreAnswer {
    const path = names.slice(0, depth).join("/");
    const known = this.#directories.get(path);
    if (known !== undefined) return { ok: true, ignored: known };
    const answer = this.#decide(names, bytes, depth, true);
    if (answer.ok) this.#directories.set(path, answer.ignored);
    return answer;
  }

  /** What the rules say of the path of the first `depth` names, deepest rule file first. */
  #decide(
    names: readonly string[],
    bytes: readonly Uint8Array[],
    depth: number,
    isDirectory: boolean,
  ): IgnoreAnswer {
    const checkpoint = this.#source.checkpoint;
    for (let above = depth - 1; above >= 0; above -= 1) {
      checkPoint(checkpoint);
      const dir = names.slice(0, above).join("/");
      const rules = this.#rulesIn(dir);
      if (!rules.ok) return rules;
      const said = verdict(rules.rules, bytes.slice(above, depth), isDirectory);
      if (said !== undefined) return { ok: true, ignored: said };
    }
    const exclude = this.#excludeRules();
    if (!exclude.ok) return exclude;
    const said = verdict(exclude.rules, bytes.slice(0, depth), isDirectory);
    return { ok: true, ignored: said ?? false };
  }

  /** The rules of the `.gitignore` the commit holds in `dir`. */
  #rulesIn(dir: string): Rules {
    const known = this.#byDirectory.get(dir);
    if (known !== undefined) return { ok: true, rules: known };
    const path = dir === "" ? ".gitignore" : `${dir}/.gitignore`;
    const entry = this.#source.files.get(path);
    if (entry === undefined || !REGULAR_MODES.has(entry.mode))
      return this.#remember(dir, []);
    const read = this.#source.objects.read(entry.sha, this.#source.checkpoint);
    const what = `the ignore file ${path}`;
    if (!read.ok)
      return { ok: false, problem: `cannot read ${what} (${read.problem})` };
    if (read.object?.type !== "blob")
      return { ok: false, problem: `cannot read ${what} (it is not a file)` };
    if (read.object.body.length > MAX_RULE_FILE_BYTES)
      return {
        ok: false,
        problem: `cannot read ${what} (it is larger than ${MAX_RULE_FILE_BYTES} bytes)`,
      };
    return this.#remember(dir, rulesOf(read.object.body));
  }

  #remember(dir: string, rules: readonly Rule[]): Rules {
    this.#byDirectory.set(dir, rules);
    return { ok: true, rules };
  }

  /** The rules of the shared repository's `info/exclude`; none when there is no such file. */
  #excludeRules(): Rules {
    if (this.#exclude !== undefined) return { ok: true, rules: this.#exclude };
    const read = readRegularSync(
      join(this.#source.commonDir, "info", "exclude"),
      "the repository's info/exclude",
      MAX_RULE_FILE_BYTES,
      false,
      this.#source.checkpoint,
    );
    if (!read.ok && read.missing !== true)
      return { ok: false, problem: read.problem };
    this.#exclude = read.ok ? rulesOf(read.bytes) : [];
    return { ok: true, rules: this.#exclude };
  }
}

/** A matcher over the rules the commit and the shared repository hold, reading them on first use. */
export function gitIgnore(source: IgnoreSource): GitIgnore {
  return new Ignorer(source);
}
