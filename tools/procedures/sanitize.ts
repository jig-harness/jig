/**
 * Clears text of what no evidence, response or request may carry, and says
 * what it found, so a caller decides between masking, marking evidence
 * partial and refusing. It looks for three things:
 *
 * - the exact values the caller's policy names (a host marker, the home
 *   directory, an inherited secret);
 * - fixed patterns: credential shapes, email addresses, account identifiers;
 * - characters a reader does not see: control characters other than newline
 *   and tab, halves of a surrogate pair, the marks that make displayed text
 *   read in another order, and those a display ignores. The joiners and
 *   selectors inside some emoji are among the last, so evidence that holds
 *   such an emoji is partial: a joiner can as well split a secret.
 *
 * The first two are looked for in the text and in what it says once its
 * escapes are decoded: those of JSON (`\/`, `\u002f`), a two-digit `\x2f` and
 * a braced `\u{2f}`, again and again, as JSON held in JSON needs. What only decoding
 * shows has no place in the text that could be masked, so the whole text is,
 * and so is one with escapes left after the last pass. Any other encoding,
 * such as base64 or a URL's `%2F`, is not decoded.
 *
 * `sanitizeText` and `sanitizeValue` depend on the text and the policy alone,
 * so one input has one result in every process. `unsafeString`,
 * `forbiddenString` and `maskForRecord` also know the secrets this process
 * remembers (`plugin/shared/credentials.ts`) and take part in no digest.
 *
 * Each string is judged by its own text. A secret under a telling field name
 * (`{"password": …}`) whose value has no shape of its own is not recognised:
 * a reader does not collect such a value, or the policy names it.
 */
import { scryptSync } from "node:crypto";
import { byCodeUnit } from "../../plugin/dispatch/lib/progress-review-digest.ts";
import { isMapping } from "../../plugin/shared/config-layers.ts";
import {
  exactSecretReserve,
  maskCredentialShapes,
  occurrenceRanges,
  redactExact,
  redactRanges,
} from "../../plugin/shared/credentials.ts";
import { failed, ok, type Outcome } from "../../plugin/shared/outcome.ts";
import { redact } from "../../plugin/shared/redact.ts";
import { canonicalJson } from "./canonical.ts";

export interface SanitizePolicy {
  version: 1;
  /** Exact sensitive values the caller names. An empty one names nothing. */
  exact: readonly string[];
}

export interface Sanitized {
  /** The text without control characters, every exact value and pattern hit masked; only the mark when an escape hides one. */
  text: string;
  /** Whether it held a value the policy names. */
  exact: boolean;
  /** How many pattern hits were masked; 0 when the patterns changed nothing. */
  masked: number;
  /** Whether control characters, or others a reader does not see, were removed. */
  control: boolean;
}

/** What stands in for a masked value. `redact` writes the same one. */
const MARK = "<redacted>";

/** The version of the fixed patterns. Raise it when they mask something else: the policy's digest names it. */
const RULES = 3;

const CONTROL =
  /[[\p{Cc}--[\n\t]]\p{Cs}\p{Bidi_Control}\p{Default_Ignorable_Code_Point}]/gv;

/** The most masking passes before a text that still changes is masked whole. */
const MOST_PASSES = 8;

/** The most times a text's escapes are decoded; one with more left is masked whole. */
const MOST_DECODINGS = 8;

/** The most levels of a value that are walked; a deeper place counts as unsafe. */
const MOST_LEVELS = 100;

const withoutControls = (text: string): string => text.replace(CONTROL, "");

/** An escape as JSON writes it, `\xXX`, or `\u{X}` of any length a script may give it. */
const ESCAPE =
  /\\(?:u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|u\{0*([0-9A-Fa-f]{1,6})\}|(["\\/bfnrt]))/g;

const LAST_CHARACTER = 0x10ffff;

const SHORT_ESCAPES: Record<string, string> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

const decodeEscapes = (text: string): string =>
  text.replace(
    ESCAPE,
    (_, four?: string, two?: string, braced?: string, short = ""): string => {
      const code = four ?? two ?? braced;
      if (code === undefined) return SHORT_ESCAPES[short] ?? short;
      const point = Number.parseInt(code, 16);
      // Past the last character there is nothing to decode, and nothing to keep.
      return point > LAST_CHARACTER ? "" : String.fromCodePoint(point);
    },
  );

/**
 * What `text` says once its escapes are decoded, then once those of the
 * result are, and so on, each without control characters. `deeper` says that
 * some are left after the last.
 */
function decodings(text: string): { texts: string[]; deeper: boolean } {
  const texts: string[] = [];
  let at = text;
  for (;;) {
    const next = withoutControls(decodeEscapes(at));
    if (next === at) return { texts, deeper: false };
    if (texts.length === MOST_DECODINGS) return { texts, deeper: true };
    texts.push(next);
    at = next;
  }
}

/**
 * An identifier of the policy that gives none of its values away: one digest
 * over the whole set, so no value can be tried alone, through a deliberately
 * slow derivation, since a home directory or a host name can be guessed.
 */
export function policyDigest(policy: SanitizePolicy): string {
  const exact = [...new Set(policy.exact)].filter((value) => value !== "");
  const named = {
    version: policy.version,
    rules: RULES,
    exact: exact.sort(byCodeUnit),
  };
  return scryptSync(canonicalJson(named), "jig-sanitize-policy", 32).toString(
    "hex",
  );
}

/** Every spelling of the policy's values a text is searched for: as written, as JSON escapes it, and both without their control characters. */
function spellings(policy: SanitizePolicy): string[] {
  const written = policy.exact.flatMap((value) => [
    value,
    JSON.stringify(value).slice(1, -1),
  ]);
  const all = new Set([...written, ...written.map(withoutControls)]);
  all.delete("");
  return [...all];
}

/** A private key's block, whole or cut off at its end, and an access key's identifier: shapes the shared masks leave. */
const KEYS =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)|(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z2-7]{16}(?![A-Z0-9])/g;

const marksIn = (text: string): number => text.split(MARK).length - 1;

/**
 * `text` with every pattern hit masked, and how many there were. Masking one
 * value can make its neighbour readable as another, so it repeats until
 * nothing changes: text it returns is text it leaves alone.
 */
function maskPatterns(text: string): { text: string; masked: number } {
  let at = text;
  for (let pass = 0; pass < MOST_PASSES; pass++) {
    const next = redact(maskCredentialShapes(at.replace(KEYS, MARK), MARK));
    if (next === at)
      return {
        text: at,
        masked: at === text ? 0 : Math.max(1, marksIn(at) - marksIn(text)),
      };
    at = next;
  }
  return { text: MARK, masked: 1 };
}

/** What masked text still says behind its escapes: a value of `exact`, a pattern hit or too many escapes to read, or nothing. */
function hiddenIn(
  text: string,
  exact: readonly string[],
): "exact" | "pattern" | null {
  const { texts, deeper } = decodings(text);
  if (texts.some((one) => exact.some((value) => one.includes(value))))
    return "exact";
  const hit = deeper || texts.some((one) => maskPatterns(one).masked > 0);
  return hit ? "pattern" : null;
}

function sanitizeWith(text: string, exact: readonly string[]): Sanitized {
  const plain = withoutControls(text);
  const ranges = occurrenceRanges(plain, exact);
  const cleared = redactRanges(
    plain,
    ranges.map((range) => ({ ...range, mark: MARK })),
  );
  const clean = maskPatterns(cleared);
  const found = {
    // Removing a control character can join a value or break one that holds it.
    exact: ranges.length > 0 || exact.some((value) => text.includes(value)),
    control: plain !== text,
  };
  const hidden = hiddenIn(clean.text, exact);
  if (hidden === null) return { ...clean, ...found };
  return {
    text: MARK,
    masked: clean.masked + (hidden === "pattern" ? 1 : 0),
    exact: found.exact || hidden === "exact",
    control: found.control,
  };
}

/** `text` cleared of what the policy and the fixed patterns name, and what was found in it. */
export function sanitizeText(text: string, policy: SanitizePolicy): Sanitized {
  return sanitizeWith(text, spellings(policy));
}

/** A walk's result: the value with each string replaced, or the rest of the path to the first string refused. */
type Walked = { value: unknown } | { at: string };

/** What a walk does with one string: its replacement, or null to refuse it. */
type Visit = (text: string) => string | null;

const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** A field's step in a path, given its key and what `visit` made of it. A key it changed or refused, or that is no plain identifier, is named by its position: a key is data too. */
const step = (key: string, name: string | null, index: number): string =>
  name === key && PLAIN_KEY.test(key) ? `.${key}` : `.<key ${index + 1}>`;

function walkList(list: unknown[], visit: Visit, levels: number): Walked {
  const value: unknown[] = [];
  for (const [index, item] of list.entries()) {
    const walked = walk(item, visit, levels);
    if ("at" in walked) return { at: `[${index}]${walked.at}` };
    value.push(walked.value);
  }
  return { value };
}

function walkFields(
  fields: Record<string, unknown>,
  visit: Visit,
  levels: number,
): Walked {
  const entries: [key: string, name: string, value: unknown][] = [];
  for (const [index, key] of Object.keys(fields).entries()) {
    const name = visit(key);
    const at = step(key, name, index);
    if (name === null) return { at };
    const walked = walk(fields[key], visit, levels);
    if ("at" in walked) return { at: at + walked.at };
    entries.push([key, name, walked.value]);
  }
  // Two keys can be masked alike: which one stays may not depend on the order they came in.
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  return {
    value: Object.fromEntries(entries.map(([, name, value]) => [name, value])),
  };
}

/** A text as `visit` leaves it, or a number whose text it lets pass. */
function walkText(value: string | number, visit: Visit): Walked {
  const text = visit(String(value));
  if (text === null) return { at: "" };
  return { value: typeof value === "string" ? text : value };
}

/** Visit every string in `value`, keys and the text of numbers included. What it cannot walk, such as a map or a function, is refused. */
function walk(value: unknown, visit: Visit, levels: number): Walked {
  if (typeof value === "string" || typeof value === "number")
    return walkText(value, visit);
  if (value === null || value === undefined || typeof value === "boolean")
    return { value };
  if (levels === 0) return { at: "" };
  if (Array.isArray(value)) return walkList(value, visit, levels - 1);
  return isMapping(value) ? walkFields(value, visit, levels - 1) : { at: "" };
}

/** A value with every string in it sanitized, and what that changed. */
export interface SanitizedValue {
  value: unknown;
  masked: number;
  control: boolean;
}

/**
 * `value` with every string in it sanitized, keys included, or the place of
 * the first that holds a value the policy names.
 */
export function sanitizeValue(
  value: unknown,
  policy: SanitizePolicy,
): Outcome<SanitizedValue, "exact-value"> {
  const exact = spellings(policy);
  let masked = 0;
  let control = false;
  const walked = walk(
    value,
    (text) => {
      const clean = sanitizeWith(text, exact);
      masked += clean.masked;
      control ||= clean.control;
      return clean.exact ? null : clean.text;
    },
    MOST_LEVELS,
  );
  return "at" in walked
    ? failed("exact-value", `$${walked.at}`)
    : ok({ value: walked.value, masked, control });
}

/** Whether `text` holds a secret this process remembers, as written or once its escapes are decoded. */
function holdsRemembered(text: string): boolean {
  const plain = withoutControls(text);
  return [text, plain, ...decodings(plain).texts].some(
    (one) => redactExact(one, "") !== one,
  );
}

/** The JSON path of the first string in `value` that `bad` refuses; null when there is none. */
function firstPlace(
  value: unknown,
  policy: SanitizePolicy,
  bad: (found: Sanitized) => boolean,
): string | null {
  const exact = spellings(policy);
  const visit: Visit = (text) => {
    if (holdsRemembered(text)) return null;
    const found = sanitizeWith(text, exact);
    return bad(found) ? null : found.text;
  };
  const walked = walk(value, visit, MOST_LEVELS);
  return "at" in walked ? `$${walked.at}` : null;
}

/**
 * The JSON path of the first string in `value`, keys and values alike, that
 * holds an exact value, a secret this process remembers, a credential shape,
 * an address, an account identifier or a control character; null when it is
 * clean. Text `sanitizeText` returned is clean. An unsafe key, and any that
 * is no plain identifier, is named by its position, so a path quotes nothing.
 */
export function unsafeString(
  value: unknown,
  policy: SanitizePolicy,
): string | null {
  return firstPlace(
    value,
    policy,
    (found) => found.exact || found.control || found.masked > 0,
  );
}

/** Like `unsafeString`, leaving to the caller pattern hits and a text with too many escapes to read: only exact values, remembered secrets and control characters. */
export function forbiddenString(
  value: unknown,
  policy: SanitizePolicy,
): string | null {
  return firstPlace(value, policy, (found) => found.exact || found.control);
}

/** Whether `text` holds an exact value or a remembered secret, as written or behind as many escapes as are decoded. */
export function holdsSecret(text: string, policy: SanitizePolicy): boolean {
  return holdsRemembered(text) || sanitizeText(text, policy).exact;
}

/** The most characters an escape writes one character with (`\u{10ffff}`), leading zeros aside. */
const LONGEST_ESCAPE = 10;

/**
 * A masked text whose end was cut off before it was masked, without what can
 * be the first part of a longer value there. That is as many characters as
 * the longest value the policy names or this process remembers may take, each
 * written as an escape, and then all of the last word, since a credential
 * shape holds no space unless a quote opens it, and an open quote is masked
 * to the end.
 */
export function withoutCutEnd(masked: string, policy: SanitizePolicy): string {
  const lengths = policy.exact.map((value) => value.length);
  const longest = Math.max(exactSecretReserve(), ...lengths);
  let end = Math.max(0, masked.length - longest * LONGEST_ESCAPE);
  while (end > 0 && /\S/.test(masked[end - 1] ?? "")) end--;
  return masked.slice(0, end);
}

/** `text` with everything `unsafeString` would refuse masked or removed, for a local record. */
export function maskForRecord(text: string, policy: SanitizePolicy): string {
  const plain = withoutControls(redactExact(text, MARK));
  const clear = sanitizeText(redactExact(plain, MARK), policy).text;
  return holdsRemembered(clear) ? MARK : clear;
}
