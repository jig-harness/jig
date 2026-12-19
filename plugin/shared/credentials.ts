/**
 * Credential-shaped text, masked: a value named by a key that says it is a
 * secret (`token`, `secret`, `password`, `api_key`, `authorization`, quoted
 * or not), a `Bearer` or `Basic` value, a token in a known vendor's form
 * (`ghp_…`, `github_pat_…`, `sk-…`, `xox…-`, `lin_api_…`) and a JSON Web
 * Token. Where each one starts and ends is the grammar in
 * `credential-grammar.ts`, which the process spool's streaming cut reads too.
 * One list serves every record that must name no secret: the steward
 * digest's durable output summary (`dispatch/lib/pass-output.ts`) and the
 * closing report (`closing-report.ts`), each with its own mark. Beside the
 * patterns, every exact secret this process holds is replaced: a provider
 * account's resolved credential (`rememberSecret`), and inside a pass the
 * values of the variables its launch names in `JIG_SECRET_VARIABLES`.
 */

import {
  type CredentialKind,
  isCredentialKey,
  scanCredentials,
} from "./credential-grammar.ts";

export { isCredentialKey };

/**
 * Exact secret values this process holds, such as a provider account's
 * credential resolved for a launch, each with the scope it was remembered
 * in (`openSecretScope`; `null` outside every scope). Pattern masking cannot
 * recognise an opaque value printed alone, so every value here is replaced
 * wherever `maskCredentials` runs in this process. Values are kept in
 * memory only, until their scope closes, and none is evicted before then: a
 * later record can still print it. What bounds them is their source: a
 * credential command whose output holds too many values is refused before
 * any is remembered (`MOST_VALUES_PER_COMMAND` in
 * `shared/machine-file/provider-credential.ts`).
 */
const remembered = new Map<string, string | null>();

/** The scope a secret remembered now belongs to; `null` outside every scope. */
let scope: string | null = null;

/**
 * Open the scope `name` (a launch's): every secret remembered until the
 * returned release runs is forgotten then, unless it was remembered outside
 * the scope first. Scopes nest: the release restores the scope in force
 * before.
 */
export function openSecretScope(name: string): () => void {
  const before = scope;
  scope = name;
  return () => {
    for (const [value, owner] of remembered)
      if (owner === name) remembered.delete(value);
    if (scope === name) scope = before;
  };
}

/**
 * The variable a launch names the environment variables in that hold a
 * resolved secret, comma-separated (`ANTHROPIC_API_KEY`). A Jig script that
 * runs inside the pass reads their values from its own environment and
 * masks them as it masks a remembered value.
 */
export const SECRET_VARIABLES = "JIG_SECRET_VARIABLES";

/** The shortest value replaced exactly: a shorter one would mask ordinary words. */
const SHORTEST_EXACT = 8;

/** Whether exact masking would replace `value`: the one eligibility test every holder of a secret shares. */
export function isMaskable(value: string): boolean {
  return value.length >= SHORTEST_EXACT;
}

/** Remember `value` as a secret this process holds, in the scope open now, so every mask replaces it until that scope is released. */
export function rememberSecret(value: string): void {
  if (!isMaskable(value)) return;
  // A value first remembered outside a scope stays outside it.
  const owner = remembered.has(value) ? (remembered.get(value) ?? null) : scope;
  remembered.set(value, owner);
}

/** The exact secrets this process masks: the remembered ones and the values of the variables `SECRET_VARIABLES` names. */
function exactSecrets(): string[] {
  const env = typeof process === "undefined" ? {} : process.env;
  const named = (env[SECRET_VARIABLES] ?? "")
    .split(",")
    .map((name) => env[name.trim()] ?? "")
    .filter((value) => value.length >= SHORTEST_EXACT);
  // The longest first, so a secret that contains another is replaced whole.
  return [...new Set([...remembered.keys(), ...named])].sort(
    (a, b) => b.length - a.length,
  );
}

/** The longest exact secret whose unfinished prefix a streaming mask must retain. */
export function exactSecretReserve(): number {
  return Math.max(0, ...exactSecrets().map((value) => value.length));
}

/** A half-open source range which contains a credential. */
export interface CredentialRange {
  start: number;
  end: number;
}

/** A source range and the text that replaces it. Overlaps prefer the redaction that covers either range. */
export interface RedactionRange extends CredentialRange {
  mark: string;
}

/** Replace overlapping source ranges without allowing one redaction to expose another's suffix. */
export function redactRanges(text: string, ranges: RedactionRange[]): string {
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: RedactionRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous !== undefined && range.start < previous.end) {
      previous.end = Math.max(previous.end, range.end);
      if (range.mark === "[redacted]") previous.mark = range.mark;
    } else merged.push({ ...range });
  }
  let last = 0;
  let redacted = "";
  for (const range of merged) {
    redacted += text.slice(last, range.start) + range.mark;
    last = range.end;
  }
  return redacted + text.slice(last);
}

/** Every occurrence of each of `values` in `text`, as source ranges of the original text. */
export function occurrenceRanges(
  text: string,
  values: Iterable<string>,
): CredentialRange[] {
  const ranges: CredentialRange[] = [];
  for (const value of values)
    for (let start = text.indexOf(value); start >= 0; ) {
      ranges.push({ start, end: start + value.length });
      start = text.indexOf(value, start + 1);
    }
  return ranges;
}

/** Find credential-bearing source ranges without first rewriting their neighbours: the shared grammar's spans and every exact secret this process holds. */
export function credentialRanges(text: string): CredentialRange[] {
  const ranges: CredentialRange[] = scanCredentials(text).spans.map(
    ({ start, end }) => ({ start, end }),
  );
  return [...ranges, ...occurrenceRanges(text, exactSecrets())];
}

/** Replace every occurrence of each of `values` (and of every secret this process holds) in `text` with `mark`. */
export function redactExact(
  text: string,
  mark: string,
  values: readonly string[] = [],
): string {
  const ranges = occurrenceRanges(
    text,
    [...values, ...exactSecrets()].filter(
      (value) => value.length >= SHORTEST_EXACT,
    ),
  );
  if (ranges.length === 0) return text;

  return redactRanges(
    text,
    ranges.map((range) => ({ ...range, mark })),
  );
}

/** Replace every credential-shaped value in `text`, and every exact secret this process holds, with `mark`. */
export function maskCredentials(text: string, mark: string): string {
  return maskCredentialShapes(redactExact(text, mark), mark);
}

/** How a masked span reads: the key kept, the value replaced by `mark`. */
function render(what: CredentialKind, mark: string): string {
  if (what.kind === "scheme") return `${what.scheme} ${mark}`;
  if (what.kind === "token") return mark;
  return what.quote === ""
    ? `${what.name}=${mark}`
    : `${what.quote}${what.name}${what.quote}: "${mark}"`;
}

/** Replace every credential-shaped value in `text` with `mark`, by pattern alone: no remembered secret or variable value takes part. */
export function maskCredentialShapes(text: string, mark: string): string {
  let out = "";
  let last = 0;
  for (const span of scanCredentials(text).spans) {
    out += text.slice(last, span.start) + render(span.what, mark);
    last = span.end;
  }
  return out + text.slice(last);
}
