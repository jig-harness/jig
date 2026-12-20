// Scope: whether git ignores a path, answered without running a process. The
// rules are the `.gitignore` files the checked-out commit holds (read from its
// objects, never from the disk, so nothing can swap them) and the shared
// repository's `info/exclude`. The person's global ignore file and
// `core.excludesFile` are not read. Patterns come from repository content, so
// they are matched by iterative matchers with no exponential case: one over
// the bytes of a path segment, one over the segments of a path. The scan
// records `info/exclude` when it reads it, so the handoff can recheck that
// the rules which authorized a directory are still the same.
import { readRegularSync } from "./bounded.ts";
import { digestOf } from "./digest.ts";
import type { GitObjects } from "./git-objects.ts";
import { type Checkpoint, checkPoint, yieldInput } from "./time.ts";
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

/** How the shared repository's `info/exclude` looked when the scan read it: a digest, or `absent`. */
export type ExcludeKey = string;

export interface GitIgnore {
  /** Whether git ignores `path` (relative to the worktree, `/`-separated). */
  check(path: string, isDirectory: boolean): Promise<IgnoreAnswer>;
  /** The `info/exclude` state the scan read, or `undefined` when it never read it. */
  readonly excludeKey?: ExcludeKey | undefined;
}

export interface IgnoreSource {
  readonly objects: GitObjects;
  /** The files of the checked-out commit by path. */
  readonly files: ReadonlyMap<string, IgnoreEntry>;
  /** The shared git directory, whose `info/exclude` is read. */
  readonly commonDir: string;
  readonly checkpoint?: Checkpoint | undefined;
}

/** The largest rule file read; a path is never longer than a line is allowed to be. */
const MAX_RULE_FILE_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 4096;
/** The most rule bytes one scan holds, each distinct rule file counted once. */
const MAX_RULE_BYTES = 512 * 1024;
const REGULAR_MODES = new Set([0o100644, 0o100755]);
/** How many lines or rules are taken between two looks at the checkpoint. */
const CHECK_EVERY = 16;

const STAR = -1;
const ANY = -2;
/** The bytes a bracket expression accepts: one bit per byte value. */
type ByteTable = Uint8Array;
type Token = number | ByteTable;
type Segment =
  | {
      readonly globstar: true;
      /** Whether it may take no directory: not so before an escaped slash, which git reads as a literal one. */
      readonly zero: boolean;
    }
  | { readonly globstar: false; readonly tokens: readonly Token[] };

interface Rule {
  readonly negate: boolean;
  readonly dirOnly: boolean;
  /** No slash anywhere: matched against the name alone, at any depth. */
  readonly nameOnly: boolean;
  readonly segments: readonly Segment[];
}

const TABLE_BYTES = 32;
/** A table that accepts nothing: a pattern that can never match. */
const NEVER: ByteTable = new Uint8Array(TABLE_BYTES);
const SLASH = 0x2f;
const BACKSLASH = 0x5c;
const OPEN = 0x5b;
const CLOSE = 0x5d;
const COLON = 0x3a;
const DASH = 0x2d;

function isDigit(b: number): boolean {
  return b >= 0x30 && b <= 0x39;
}

function isAlpha(b: number): boolean {
  return (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
}

const POSIX: Readonly<Record<string, (b: number) => boolean>> = {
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

/** The first `]` at or after a place, remembered so a run of `[:` never rescans the same bytes. */
interface CloseScan {
  from: number;
  found: number;
}

function closeAfter(text: Buffer, from: number, scan: CloseScan): number {
  const known = scan.from <= from && (scan.found < 0 || scan.found >= from);
  if (known) return scan.found;
  scan.from = from;
  scan.found = text.indexOf(CLOSE, from);
  return scan.found;
}

/** Where a member of a bracket expression ended, and the byte a range may start from. */
interface Taken {
  readonly previous: number;
  readonly next: number;
}

/** Adds `byte` to `table`. */
function add(table: ByteTable, byte: number): void {
  table[byte >> 3] = (table[byte >> 3] as number) | (1 << (byte & 7));
}

/** Adds the bytes `test` accepts to `table`. */
function fill(table: ByteTable, test: (b: number) => boolean): void {
  for (let b = 0; b < 256; b += 1) if (test(b)) add(table, b);
}

/**
 * The `[:name:]` class at `at`, as git reads it: up to the first `]`. Without
 * a closing `:]` the `[` is a plain member; an unknown name, or no `]` at all,
 * ends the whole pattern.
 */
function takePosix(
  text: Buffer,
  at: number,
  table: ByteTable,
  scan: CloseScan,
): Taken | "never" | undefined {
  if (text[at] !== OPEN || text[at + 1] !== COLON) return undefined;
  const close = closeAfter(text, at + 2, scan);
  if (close < 0) return "never";
  if (close === at + 2 || text[close - 1] !== COLON) return undefined;
  const name = text.toString("latin1", at + 2, close - 1);
  const test = Object.hasOwn(POSIX, name) ? POSIX[name] : undefined;
  if (test === undefined) return "never";
  fill(table, test);
  return { previous: -1, next: close + 1 };
}

function invert(table: ByteTable): void {
  for (let at = 0; at < TABLE_BYTES; at += 1)
    table[at] = ~(table[at] as number);
}

/** A range whose dash is at `dash`, from the byte before it; `"never"` when it is cut short. */
function takeRange(
  text: Buffer,
  dash: number,
  low: number,
  table: ByteTable,
): Taken | "never" {
  let place = dash + 1;
  let high = text[place] as number;
  if (high === BACKSLASH) {
    place += 1;
    high = text[place] ?? -1;
    if (high < 0) return "never";
  }
  fill(table, (b) => b >= low && b <= high);
  return { previous: -1, next: place + 1 };
}

/** The member of a bracket expression at `at`, or `"never"` when it never closes. */
function takeMember(
  text: Buffer,
  at: number,
  previous: number,
  table: ByteTable,
  scan: CloseScan,
): Taken | "never" {
  const posix = takePosix(text, at, table, scan);
  if (posix !== undefined) return posix;
  const place = text[at] === BACKSLASH ? at + 1 : at;
  const byte = text[place];
  if (byte === undefined) return "never";
  const after = text[place + 1];
  if (byte === DASH && previous >= 0 && after !== CLOSE && after !== undefined)
    return takeRange(text, place, previous, table);
  add(table, byte);
  return { previous: byte, next: place + 1 };
}

/** A bracket expression starting at the `[` at `start`, or `"never"` when it never closes. */
function readClass(
  text: Buffer,
  start: number,
  scan: CloseScan,
): { readonly table: ByteTable; readonly next: number } | "never" {
  let at = start + 1;
  const negate = text[at] === 0x21 || text[at] === 0x5e;
  if (negate) at += 1;
  const table = new Uint8Array(TABLE_BYTES);
  let previous = -1;
  for (let first = true; at < text.length; first = false) {
    if (text[at] === CLOSE && !first) {
      if (negate) invert(table);
      return { table, next: at + 1 };
    }
    const taken = takeMember(text, at, previous, table, scan);
    if (taken === "never") return "never";
    previous = taken.previous;
    at = taken.next;
  }
  return "never";
}

/** The token at `at` and where the next begins, or `"never"` when nothing can match from there. */
function tokenAt(
  text: Buffer,
  at: number,
  scan: CloseScan,
):
  | {
      readonly token: Token;
      readonly next: number;
      readonly escaped?: true;
    }
  | "never" {
  const byte = text[at] as number;
  if (byte === 0x2a) return { token: STAR, next: at + 1 };
  if (byte === 0x3f) return { token: ANY, next: at + 1 };
  if (byte === OPEN) {
    const read = readClass(text, at, scan);
    return read === "never" ? read : { token: read.table, next: read.next };
  }
  if (byte !== BACKSLASH) return { token: byte, next: at + 1 };
  const escaped = text[at + 1];
  return escaped === undefined
    ? "never"
    : { token: escaped, next: at + 2, escaped: true };
}

/** A segment: a run of two or more stars is a globstar, unless the pattern is a lone name; neighbouring stars are one. */
function segmentOf(
  raw: readonly Token[],
  whole: boolean,
  escapedAfter: boolean,
): Segment {
  if (!whole && raw.length >= 2 && raw.every((token) => token === STAR))
    return { globstar: true, zero: !escapedAfter };
  const tokens = raw.filter(
    (token, at) => token !== STAR || raw[at - 1] !== STAR,
  );
  return { globstar: false, tokens };
}

const NO_MATCH: readonly Segment[] = [{ globstar: false, tokens: [NEVER] }];

/** The segments of a pattern, split at each slash outside a bracket expression, an escaped slash included. */
function segmentsOf(text: Buffer, nameOnly: boolean): readonly Segment[] {
  const scan: CloseScan = { from: Number.MAX_SAFE_INTEGER, found: -1 };
  const segments: Segment[] = [];
  let current: Token[] = [];
  for (let at = 0; at < text.length; ) {
    const read = tokenAt(text, at, scan);
    if (read === "never") return NO_MATCH;
    if (read.token === SLASH) {
      segments.push(segmentOf(current, nameOnly, read.escaped === true));
      current = [];
    } else current.push(read.token);
    at = read.next;
  }
  segments.push(segmentOf(current, nameOnly, false));
  return segments;
}

function matchesOne(token: Token, byte: number): boolean {
  if (token === ANY) return true;
  return typeof token === "number"
    ? token === byte
    : ((token[byte >> 3] as number) & (1 << (byte & 7))) !== 0;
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
      starText = segment.zero ? t : t + 1;
      t = starText;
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

/** The rule a line of a rule file states, or `undefined` for a blank or comment line. */
function ruleOf(raw: Buffer): Rule | undefined {
  // Git takes the carriage return off the line's end, then reads the line as a
  // C string: a NUL byte ends it.
  const crless = raw[raw.length - 1] === 0x0d ? raw.subarray(0, -1) : raw;
  const nul = crless.indexOf(0);
  const whole = nul < 0 ? crless : crless.subarray(0, nul);
  if (whole.length === 0 || whole[0] === 0x23) return undefined;
  let text = trimmed(whole);
  const negate = text[0] === 0x21;
  if (negate) text = text.subarray(1);
  const dirOnly = text[text.length - 1] === SLASH;
  if (dirOnly) text = text.subarray(0, -1);
  if (text.length === 0) return undefined;
  const nameOnly = !text.includes(SLASH);
  if (text[0] === SLASH) text = text.subarray(1);
  return { negate, dirOnly, nameOnly, segments: segmentsOf(text, nameOnly) };
}

/** The rules a rule file holds, in file order; `"long-line"` when a line is longer than a path can be. */
function rulesOf(
  bytes: Buffer,
  checkpoint?: Checkpoint,
): readonly Rule[] | "long-line" {
  const start =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const rules: Rule[] = [];
  let lines = 0;
  for (let from = start; from < bytes.length; ) {
    if (++lines % CHECK_EVERY === 0) checkPoint(checkpoint);
    const newline = bytes.indexOf(0x0a, from);
    const end = newline < 0 ? bytes.length : newline;
    if (end - from > MAX_LINE_BYTES) return "long-line";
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

/**
 * What the last matching rule says: ignored, not ignored (a negation), or
 * nothing. Pending input runs between the rules, so a cancel is seen.
 */
async function verdict(
  rules: readonly Rule[],
  below: readonly Uint8Array[],
  isDirectory: boolean,
  checkpoint?: Checkpoint,
): Promise<boolean | undefined> {
  for (let at = rules.length - 1; at >= 0; at -= 1) {
    if (at % CHECK_EVERY === 0) {
      await yieldInput();
      checkPoint(checkpoint);
    }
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
  /** The rules of each object read, so directories with the same file share them. */
  readonly #byObject = new Map<string, readonly Rule[]>();
  readonly #directories = new Map<string, boolean>();
  #ruleBytes = 0;
  #exclude: readonly Rule[] | undefined;
  #excludeKey: ExcludeKey | undefined;

  constructor(source: IgnoreSource) {
    this.#source = source;
  }

  get excludeKey(): ExcludeKey | undefined {
    return this.#excludeKey;
  }

  async check(path: string, isDirectory: boolean): Promise<IgnoreAnswer> {
    const names = path.split("/");
    const bytes = names.map((name) => Buffer.from(name, "utf8"));
    for (let depth = 1; depth < names.length; depth += 1) {
      const above = await this.#directoryIgnored(names, bytes, depth);
      if (!above.ok || above.ignored) return above;
    }
    return this.#decide(names, bytes, names.length, isDirectory);
  }

  /** Whether the directory of the first `depth` names is ignored by a rule of its own. */
  async #directoryIgnored(
    names: readonly string[],
    bytes: readonly Uint8Array[],
    depth: number,
  ): Promise<IgnoreAnswer> {
    const path = names.slice(0, depth).join("/");
    const known = this.#directories.get(path);
    if (known !== undefined) return { ok: true, ignored: known };
    const answer = await this.#decide(names, bytes, depth, true);
    if (answer.ok) this.#directories.set(path, answer.ignored);
    return answer;
  }

  /** What the rules say of the path of the first `depth` names, deepest rule file first. */
  async #decide(
    names: readonly string[],
    bytes: readonly Uint8Array[],
    depth: number,
    isDirectory: boolean,
  ): Promise<IgnoreAnswer> {
    const checkpoint = this.#source.checkpoint;
    for (let above = depth - 1; above >= 0; above -= 1) {
      if (above % CHECK_EVERY === 0) await yieldInput();
      checkPoint(checkpoint);
      const dir = names.slice(0, above).join("/");
      const rules = this.#rulesIn(dir);
      if (!rules.ok) return rules;
      const said = await verdict(
        rules.rules,
        bytes.slice(above, depth),
        isDirectory,
        checkpoint,
      );
      if (said !== undefined) return { ok: true, ignored: said };
    }
    const exclude = this.#excludeRules();
    if (!exclude.ok) return exclude;
    const said = await verdict(
      exclude.rules,
      bytes.slice(0, depth),
      isDirectory,
      checkpoint,
    );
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
    const shared = this.#byObject.get(entry.sha);
    if (shared !== undefined) return this.#remember(dir, shared);
    const what = `the ignore file ${path}`;
    const body = this.#blobOf(entry.sha, what);
    if (!body.ok) return body;
    const parsed = this.#parsed(what, body.bytes);
    if (!parsed.ok) return parsed;
    this.#byObject.set(entry.sha, parsed.rules);
    return this.#remember(dir, parsed.rules);
  }

  /** The bytes of the blob `sha`, or why it cannot be read as a rule file. */
  #blobOf(
    sha: string,
    what: string,
  ):
    | { readonly ok: true; readonly bytes: Buffer }
    | { readonly ok: false; readonly problem: string } {
    const read = this.#source.objects.read(sha, this.#source.checkpoint);
    const refuse = (why: string) => ({
      ok: false as const,
      problem: `cannot read ${what} (${why})`,
    });
    if (!read.ok) return refuse(read.problem);
    if (read.object === undefined)
      return refuse(`the object ${sha} is missing`);
    if (read.object.type !== "blob")
      return refuse(`it is a ${read.object.type}, not a file`);
    if (read.object.body.length > MAX_RULE_FILE_BYTES)
      return refuse(`it is larger than ${MAX_RULE_FILE_BYTES} bytes`);
    return { ok: true, bytes: read.object.body };
  }

  /** The rules of a rule file's bytes, or the refusal for a line or a total over its limit. */
  #parsed(what: string, bytes: Buffer): Rules {
    this.#ruleBytes += bytes.length;
    if (this.#ruleBytes > MAX_RULE_BYTES)
      return {
        ok: false,
        problem: `cannot read ${what} (the ignore files together are larger than ${MAX_RULE_BYTES} bytes)`,
      };
    const rules = rulesOf(bytes, this.#source.checkpoint);
    return rules === "long-line"
      ? {
          ok: false,
          problem: `cannot read ${what} (it has a line longer than ${MAX_LINE_BYTES} bytes)`,
        }
      : { ok: true, rules };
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
    const parsed: Rules = read.ok
      ? this.#parsed("the repository's info/exclude", read.bytes)
      : { ok: true, rules: [] };
    if (parsed.ok) {
      this.#exclude = parsed.rules;
      this.#excludeKey = read.ok ? digestOf(read.bytes) : ABSENT_EXCLUDE;
    }
    return parsed;
  }
}

const ABSENT_EXCLUDE = "absent";
const EXCLUDE_CHANGED =
  "has changed the repository's info/exclude since it was verified";

/** A matcher over the rules the commit and the shared repository hold, reading them on first use. */
export function gitIgnore(source: IgnoreSource): GitIgnore {
  return new Ignorer(source);
}

/**
 * Why the shared repository's `info/exclude` is no longer what the scan read,
 * or `undefined` when the scan never read it or it is unchanged.
 */
export function excludeProblem(
  commonDir: string,
  expected: ExcludeKey | undefined,
  checkpoint?: Checkpoint,
): string | undefined {
  if (expected === undefined) return undefined;
  checkPoint(checkpoint);
  const read = readRegularSync(
    join(commonDir, "info", "exclude"),
    "the repository's info/exclude",
    MAX_RULE_FILE_BYTES,
    false,
    checkpoint,
  );
  if (!read.ok) {
    if (read.missing !== true) return read.problem;
    return expected === ABSENT_EXCLUDE ? undefined : EXCLUDE_CHANGED;
  }
  return digestOf(read.bytes) === expected ? undefined : EXCLUDE_CHANGED;
}
