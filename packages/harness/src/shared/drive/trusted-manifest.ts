/**
 * The update type a `package.json` change shows: the full base and head
 * manifests parsed strictly and compared as JSON documents, as
 * `trusted-automation.ts`'s fourth rule reads them.
 *
 * No top-level field outside the four root dependency sections may be
 * added, removed or changed, whatever its formatting or indentation, so a
 * change to `scripts`, `overrides`, `exports` or a nested key is refused.
 * Inside those sections, every changed entry is an update of an existing
 * string version range, classified by `typeOfChange`; formatting-only
 * changes neither hide a semantic edit nor count as one.
 */
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";

/** The update types a manifest diff can show, from the smallest change to the largest. */
export const UPDATE_TYPES = [
  "lockfile",
  "pin",
  "patch",
  "minor",
  "major",
] as const;
export type UpdateType = (typeof UPDATE_TYPES)[number];

/** The manifest whose base and head documents the policy compares. */
export const MANIFEST = "package.json";

/** The root sections that hold dependency version ranges. */
const DEPENDENCY_SECTIONS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
]);

/** The most nested objects or arrays a manifest may hold. */
const MAX_JSON_DEPTH = 64;

/**
 * A JSON number by its exact decimal value, in one spelling per value: a
 * JavaScript number rounds, so two different values could compare equal.
 */
class JsonNumber {
  readonly exact: string;

  constructor(exact: string) {
    this.exact = exact;
  }
}

/** A parsed JSON value: objects keep their keys in a map, so `__proto__` is an ordinary key. */
type Json = Map<string, Json> | Json[] | string | JsonNumber | boolean | null;

/** A manifest's root object, as strictly parsed JSON holds it. */
export type ManifestDocument = Map<string, Json>;

/** A JSON number token, anchored at the parser's position. */
const NUMBER = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?/;

/** The largest absolute exponent `exactNumber` holds. */
const MAX_EXPONENT = /* @__PURE__ */ BigInt(Number.MAX_SAFE_INTEGER);

/**
 * The exact value of a matched number token as `<sign><digits>e<exponent>`,
 * without leading or trailing zeros, so `1`, `1.0` and `10e-1` read alike;
 * `null` where the exponent is too large to hold exactly.
 */
function exactNumber(match: RegExpExecArray): JsonNumber | null {
  const fraction = match[3] ?? "";
  const digits = `${match[2] ?? ""}${fraction}`;
  let start = 0;
  while (digits[start] === "0") start++;
  if (start === digits.length) return new JsonNumber("0");
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const written = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(written)) return null;
  const exponent =
    BigInt(written) - BigInt(fraction.length) + BigInt(digits.length - end);
  return exponent >= -MAX_EXPONENT && exponent <= MAX_EXPONENT
    ? new JsonNumber(`${match[1] ?? ""}${digits.slice(start, end)}e${exponent}`)
    : null;
}

/** A strict JSON reader that refuses duplicate keys, trailing text and deep nesting. */
class StrictJson {
  private at = 0;
  private problem: string | null = null;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  result(): Outcome<Json, "unread"> {
    const value = this.value(0);
    if (this.problem === null) this.space();
    if (this.problem === null && this.at !== this.text.length)
      this.fail("has text after the JSON document");
    return this.problem !== null
      ? failed("unread", this.problem)
      : ok(value as Json);
  }

  private fail(reason: string): undefined {
    this.problem ??= reason;
    return undefined;
  }

  private space(): void {
    while (this.at < this.text.length) {
      const ch = this.text[this.at];
      if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") break;
      this.at++;
    }
  }

  private value(depth: number): Json | undefined {
    if (this.problem !== null) return undefined;
    this.space();
    const ch = this.text[this.at];
    if (ch === "{") return this.object(depth + 1);
    if (ch === "[") return this.array(depth + 1);
    if (ch === '"') return this.string();
    if (ch === "t") return this.literal("true", true);
    if (ch === "f") return this.literal("false", false);
    if (ch === "n") return this.literal("null", null);
    if (ch === "-" || (ch !== undefined && ch >= "0" && ch <= "9"))
      return this.number();
    return this.fail("is not JSON");
  }

  private object(depth: number): Json | undefined {
    if (depth > MAX_JSON_DEPTH) return this.fail("is nested too deeply");
    const map: ManifestDocument = new Map();
    const whole = this.members(
      "}",
      "has an object without a comma or a closing brace",
      () => this.entry(map, depth),
    );
    return whole ? map : undefined;
  }

  private array(depth: number): Json | undefined {
    if (depth > MAX_JSON_DEPTH) return this.fail("is nested too deeply");
    const list: Json[] = [];
    const whole = this.members(
      "]",
      "has an array without a comma or a closing bracket",
      () => {
        const value = this.value(depth);
        if (value === undefined) return false;
        list.push(value);
        return true;
      },
    );
    return whole ? list : undefined;
  }

  /** Read comma-separated members through `close`, each by `member`; whether all of them read. */
  private members(
    close: "}" | "]",
    unclosed: string,
    member: () => boolean,
  ): boolean {
    this.at++;
    this.space();
    if (this.text[this.at] === close) {
      this.at++;
      return true;
    }
    while (member()) {
      this.space();
      const ch = this.text[this.at];
      if (ch !== "," && ch !== close) {
        this.fail(unclosed);
        return false;
      }
      this.at++;
      if (ch === close) return true;
    }
    return false;
  }

  /** Read one key and its value into `map`; whether they read. */
  private entry(map: ManifestDocument, depth: number): boolean {
    this.space();
    if (this.text[this.at] !== '"') {
      this.fail("has an object key that is not a string");
      return false;
    }
    const key = this.string();
    if (key === undefined) return false;
    if (map.has(key)) {
      this.fail(`repeats the key ${JSON.stringify(key)}`);
      return false;
    }
    this.space();
    if (this.text[this.at] !== ":") {
      this.fail("has an object key without a value");
      return false;
    }
    this.at++;
    const value = this.value(depth);
    if (value === undefined) return false;
    map.set(key, value);
    return true;
  }

  private string(): string | undefined {
    const start = this.at;
    this.at++;
    while (this.at < this.text.length) {
      const ch = this.text.charAt(this.at);
      if (ch === '"') {
        this.at++;
        try {
          const parsed: unknown = JSON.parse(this.text.slice(start, this.at));
          return typeof parsed === "string"
            ? parsed
            : this.fail("is not a JSON string");
        } catch {
          return this.fail("has a malformed string escape");
        }
      }
      if (ch === "\\") {
        this.at += 2;
        continue;
      }
      if (ch < " ") return this.fail("has an unescaped control character");
      this.at++;
    }
    return this.fail("has an unterminated string");
  }

  private number(): JsonNumber | undefined {
    const match = NUMBER.exec(this.text.slice(this.at));
    if (match === null) return this.fail("has a malformed number");
    this.at += match[0].length;
    return (
      exactNumber(match) ??
      this.fail("has a number whose exponent is too large")
    );
  }

  private literal(word: string, value: Json): Json | undefined {
    if (!this.text.startsWith(word, this.at)) return this.fail("is not JSON");
    this.at += word.length;
    return value;
  }
}

/**
 * Parse one manifest document strictly: JSON only, no duplicate keys, and a
 * plain object at the top level; `unread` names why it cannot be read.
 */
export function parseManifestDocument(
  text: string,
): Outcome<ManifestDocument, "unread"> {
  const parsed = new StrictJson(text).result();
  if (!parsed.ok) return parsed;
  return parsed.value instanceof Map
    ? ok(parsed.value)
    : failed("unread", "is not a JSON object");
}

/** Whether two parsed JSON values are equal, ignoring object key order, whitespace and number spelling. */
function sameJson(a: Json, b: Json): boolean {
  if (a instanceof Map) return b instanceof Map && sameMap(a, b);
  if (Array.isArray(a)) return Array.isArray(b) && sameList(a, b);
  if (a instanceof JsonNumber)
    return b instanceof JsonNumber && a.exact === b.exact;
  return a === b;
}

function sameMap(a: ManifestDocument, b: ManifestDocument): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    const other = b.get(key);
    if (other === undefined || !sameJson(value, other)) return false;
  }
  return true;
}

function sameList(a: readonly Json[], b: readonly Json[]): boolean {
  return (
    a.length === b.length &&
    a.every((value, index) => {
      const other = b[index];
      return other !== undefined && sameJson(value, other);
    })
  );
}

/** One root dependency section's entries, none where the document lacks it; `null` where it is not an object. */
function sectionOf(
  document: ManifestDocument,
  section: string,
): ManifestDocument | null {
  const value = document.get(section);
  if (value === undefined) return new Map();
  return value instanceof Map ? value : null;
}

/** One dependency's update type, `null` where it did not change, or why it does not read. */
function compareEntry(
  key: string,
  old: Json | undefined,
  next: Json | undefined,
): Outcome<UpdateType | null, "unread"> {
  if (old === undefined || next === undefined)
    return failed("unread", `${key} is added or removed, not updated`);
  if (sameJson(old, next)) return ok(null);
  if (typeof old !== "string" || typeof next !== "string")
    return failed("unread", `${key} is not a string version range`);
  const type = typeOfChange(old, next);
  return type === null
    ? failed(
        "unread",
        `${key} goes from ${old} to ${next}, which is not a version update the policy can classify`,
      )
    : ok(type);
}

/** Compare one root dependency section, collecting its update types or returning why it does not read. */
function compareSection(
  section: string,
  before: ManifestDocument,
  after: ManifestDocument,
  types: Set<UpdateType>,
): string | null {
  const was = sectionOf(before, section);
  const now = sectionOf(after, section);
  if (was === null || now === null) return `${section} is not a JSON object`;
  for (const key of new Set([...was.keys(), ...now.keys()])) {
    const type = compareEntry(key, was.get(key), now.get(key));
    if (!type.ok) return type.failure.reason;
    if (type.value !== null) types.add(type.value);
  }
  return null;
}

/** The update types a full manifest change shows, or why its documents do not read. */
export function manifestUpdateTypes(
  beforeText: string,
  afterText: string,
): Outcome<Set<UpdateType>, "unread"> {
  const before = parseManifestDocument(beforeText);
  if (!before.ok)
    return failed("unread", `the base manifest ${before.failure.reason}`);
  const after = parseManifestDocument(afterText);
  if (!after.ok)
    return failed("unread", `the head manifest ${after.failure.reason}`);
  const types = new Set<UpdateType>();
  for (const key of new Set([...before.value.keys(), ...after.value.keys()])) {
    if (DEPENDENCY_SECTIONS.has(key)) {
      const problem = compareSection(key, before.value, after.value, types);
      if (problem !== null) return failed("unread", problem);
      continue;
    }
    const old = before.value.get(key);
    const next = after.value.get(key);
    if (old === undefined || next === undefined || !sameJson(old, next))
      return failed(
        "unread",
        `${key} is outside the dependency sections and changed`,
      );
  }
  return types.size === 0
    ? failed("unread", "changes no dependency's version")
    : ok(types);
}

/** A version range's numbers: its operator, whether all three parts are written, and major, minor and patch. */
interface Version {
  op: string;
  full: boolean;
  parts: [number, number, number];
}

const VERSION =
  /^(\^|~|>=|>|<=|<|=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

function versionOf(text: string): Version | null {
  const m = VERSION.exec(text.trim());
  // A prerelease sorts below its release and its numbers say nothing of
  // that, so the policy does not classify one.
  if (m === null || m[5] !== undefined) return null;
  const full = m[3] !== undefined && m[4] !== undefined;
  const written = m[1] === "=" ? "" : (m[1] ?? "");
  // A bare partial version (`1.3`) is a range, not the exact version a bare
  // full one is, so it carries an operator of its own.
  const op = written === "" && !full ? "partial" : written;
  const parts: Version["parts"] = [
    Number(m[2]),
    Number(m[3] ?? 0),
    Number(m[4] ?? 0),
  ];
  // A larger part rounds, so two different versions could compare equal.
  return parts.every(Number.isSafeInteger) ? { op, full, parts } : null;
}

const compareParts = (a: Version, b: Version): number =>
  a.parts[0] - b.parts[0] || a.parts[1] - b.parts[1] || a.parts[2] - b.parts[2];

/** A range made exact at the same numbers, with all three parts written, where the range allowed that version. */
const pinOf = (a: Version, b: Version): UpdateType | null =>
  // An exclusive bound does not allow its own number, so pinning to it is a
  // different version than any the old range allowed.
  a.op !== "" && a.op !== ">" && a.op !== "<" && b.op === "" && b.full
    ? "pin"
    : null;

/**
 * One dependency's update type, from its range before and after: `null`
 * where the change is not one the policy can classify (a range operator that
 * changes with the numbers, a decrease, a pin to a partial version).
 */
function typeOfChange(before: string, after: string): UpdateType | null {
  const a = versionOf(before);
  const b = versionOf(after);
  if (a === null || b === null) return null;
  const order = compareParts(a, b);
  if (order > 0) return null;
  if (order === 0) return pinOf(a, b);
  if (a.op !== b.op) return null;
  if (a.parts[0] !== b.parts[0]) return "major";
  return a.parts[1] !== b.parts[1] ? "minor" : "patch";
}
