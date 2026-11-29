/**
 * The grammar of credential-shaped text, read once from the start: where a
 * credential value starts, where it ends, and whether text that is still to
 * come could extend it. The masker (`credentials.ts`) renders the spans this
 * scan finds; the process spool (`dispatch/lib/runtime/process-spool.ts`)
 * cuts its stream only at a line break no span covers. Both read the one
 * grammar here, so they agree on every boundary.
 *
 * A value is a run of segments: bare characters, a backslash escape (a
 * backslash before a line break continues the value onto the next line),
 * and quoted segments anywhere in the value, which may span lines, hold
 * backslash escapes and doubled quotes, and run to the end of the text when
 * nothing closes them. Inside a quoted segment, whitespace followed by a
 * credential assignment is ambiguous: the segment may go on, or it may be an
 * unterminated quote with the next assignment after it. The value then ends
 * before that assignment, whose key stays readable, and the span of the
 * assignment after it is held to reach at least as far as the quote would
 * have, so neither reading leaves part of a value in clear.
 */

/** The names a key carries when its value is a secret. */
const KEY_CLASS = "[A-Za-z0-9_.-]";
const KEY_WORDS = "token|secret|password|passwd|api[_-]?key|authorization";
const KEY_CHARS = new RegExp(`^${KEY_CLASS}*$`);
const KEY_FRAGMENT = new RegExp(KEY_WORDS, "i");

/** Whether a structured field's name identifies a credential. */
export function isCredentialKey(key: string): boolean {
  // One pass over the allowed characters, then a plain fragment search: the single pattern backtracks over the whole name.
  return KEY_CHARS.test(key) && KEY_FRAGMENT.test(key);
}

/** What a span is, which decides how the masker renders it. */
export type CredentialKind =
  | { kind: "assignment"; name: string; quote: string }
  | { kind: "scheme"; scheme: string }
  | { kind: "token" };

/**
 * Text that holds a credential: `start` to `end` is masked. `hold` is where
 * the span's ambiguity ends: a cut of the text before it could separate a
 * value from the rest of its possible extent.
 */
export interface CredentialSpan {
  start: number;
  end: number;
  hold: number;
  what: CredentialKind;
}

/** What one scan of a text found. */
export interface CredentialScan {
  /** Sorted, not overlapping. */
  spans: CredentialSpan[];
  /**
   * Credential text at the end that later input could still extend, from
   * `start`; `resume` is a short text that reads the same way from there,
   * for a reader that drops the text but must go on scanning after it.
   */
  open: { start: number; resume: string } | null;
}

const WHITESPACE = /\s/;
const ASSIGNMENT_TAIL = /\s*[:=]\s*/y;
const ONLY_WHITESPACE = /\s*$/y;
const ASSIGNMENT_START = new RegExp(
  `(?:(["'])(${KEY_CLASS}+)\\1|(${KEY_CLASS}+))\\s*[:=]`,
  "y",
);
/** A value an earlier mask already replaced. */
const MARKED = /(?:<redacted>|\[(?:redacted|launch token)\])(?!\S)/y;

function isSpace(c: string | undefined): boolean {
  return c !== undefined && WHITESPACE.test(c);
}

/** Whether a field of any name starts at `at`, returning its name. */
function fieldNameAt(text: string, at: number): string | null {
  ASSIGNMENT_START.lastIndex = at;
  const m = ASSIGNMENT_START.exec(text);
  return m === null ? null : (m[2] ?? m[3] ?? "");
}

/** Whether a credential-named assignment starts at `at`, in the grammar the scan reads. */
function credentialAssignmentAt(text: string, at: number): boolean {
  const name = fieldNameAt(text, at);
  return name !== null && isCredentialKey(name);
}

/** A credential assignment's key: where it starts, its name and quote, and where its value starts. */
interface Assignment {
  index: number;
  valueStart: number;
  name: string;
  quote: string;
}

/**
 * Read one maximal run of name characters as a credential assignment, quoted
 * (the same quote either side) or bare. `"open"` is a credential name with
 * only whitespace after it: its separator may still come.
 */
function assignmentAt(
  text: string,
  run: RegExpExecArray,
): Assignment | "open" | null {
  const name = run[0];
  if (!isCredentialKey(name)) return null;
  const end = run.index + name.length;
  const before = text[run.index - 1] ?? "";
  const quote = (before === '"' || before === "'") && text[end] === before;
  const tailAt = quote ? end + 1 : end;
  ASSIGNMENT_TAIL.lastIndex = tailAt;
  if (ASSIGNMENT_TAIL.test(text))
    return {
      index: quote ? run.index - 1 : run.index,
      valueStart: ASSIGNMENT_TAIL.lastIndex,
      name,
      quote: quote ? before : "",
    };
  ONLY_WHITESPACE.lastIndex = tailAt;
  return ONLY_WHITESPACE.test(text) ? "open" : null;
}

/** The key as the scan re-reads it, for an open value's `resume`. */
function keyText(a: Assignment): string {
  return a.quote === "" ? `${a.name}=` : `${a.quote}${a.name}${a.quote}:`;
}

/** Where a value ends, how far a reading that ignores ambiguity reaches, and the state it is in when it runs to the end. */
interface Value {
  end: number;
  reach: number;
  open: string | null;
}

/** How a quoted segment ended: closed at `end`, cut before an assignment at `cut`, or still open at the end of the text. */
type Segment = { end: number } | { cut: number } | { open: string };

/** Skip a backslash escape at `i`, a line break (`\r\n` included) taking the place of any character; `-1` when the text ends inside it. */
function skipEscape(text: string, i: number): number {
  if (i + 1 >= text.length) return -1;
  return text.startsWith("\r\n", i + 1) ? i + 3 : i + 2;
}

/** The quoted segment opening at `start`, see the module comment. */
function quotedSegment(text: string, start: number, cuts: boolean): Segment {
  const q = text[start] as string;
  let j = start + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") {
      j = skipEscape(text, j);
      if (j < 0) return { open: `${q}\\` };
    } else if (c === q) {
      if (text[j + 1] !== q) return { end: j + 1 };
      j += 2;
    } else if (isSpace(c)) {
      let k = j + 1;
      while (isSpace(text[k])) k++;
      if (cuts && credentialAssignmentAt(text, k)) return { cut: j };
      j = k;
    } else j++;
  }
  return { open: q };
}

/**
 * After a closed quoted segment, whether the separator at `i` ends a bare
 * key's value: only when a boundary follows (end, whitespace, another
 * separator or a field), so a suffix of the same word stays masked.
 */
function separatorEnds(text: string, i: number): boolean {
  const next = text[i + 1];
  return (
    next === undefined ||
    isSpace(next) ||
    ",;}]".includes(next) ||
    fieldNameAt(text, i + 1) !== null
  );
}

/**
 * Whether `text[i]`, outside any quoted segment, ends the value. A quoted
 * key's value (JSON, YAML) ends at `,` `}` and `]`; a bare key's only after a
 * closed quoted segment and a boundary, since a bare password may hold them.
 */
function endsValue(
  text: string,
  i: number,
  quotedKey: boolean,
  afterQuote: boolean,
): boolean {
  const c = text[i] as string;
  if (isSpace(c)) return true;
  if (quotedKey) return ",}]".includes(c);
  return afterQuote && ",;}]".includes(c) && separatorEnds(text, i);
}

/**
 * A bracketed value starting at `start` (a `[`): bracket groups may nest and
 * hold whitespace, an unclosed one takes its line, and the value ends at the
 * first whitespace, `,` or `}` outside every group. A password may contain
 * any number of brackets, so a `]` never ends it by itself.
 */
function bracketedValue(text: string, start: number): Value {
  let depth = 0;
  let i = start;
  for (; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "\n") break;
    if (c === "[") depth++;
    else if (c === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (isSpace(c) || c === "," || c === "}")) break;
  }
  const open = i < text.length ? null : depth > 0 ? "[".repeat(depth) : "[]x";
  return { end: i, reach: i, open };
}

/** The state text a value open at the end resumes from, after a bare character or a closing quote. */
function bareResume(text: string, afterQuote: boolean): string {
  const q = text.at(-1) ?? '"';
  return afterQuote ? `${q}${q}` : "x";
}

/** The value starting at `at`. With `cuts` off, an ambiguous quote is read as going on: the reach of the other reading. */
function readValue(
  text: string,
  at: number,
  quotedKey: boolean,
  cuts: boolean,
): Value {
  if (text[at] === "[") return bracketedValue(text, at);
  let i = at;
  let afterQuote = false;
  while (i < text.length) {
    if (endsValue(text, i, quotedKey, afterQuote))
      return { end: i, reach: i, open: null };
    const c = text[i];
    afterQuote = c === '"' || c === "'";
    if (afterQuote) {
      const seg = quotedSegment(text, i, cuts);
      if ("cut" in seg) {
        const other = readValue(text, at, quotedKey, false);
        return { end: seg.cut, reach: other.end, open: other.open };
      }
      if ("open" in seg)
        return { end: text.length, reach: text.length, open: seg.open };
      i = seg.end;
    } else if (c === "\\") {
      i = skipEscape(text, i);
      if (i < 0) return { end: text.length, reach: text.length, open: "x\\" };
    } else i++;
  }
  return { end: i, reach: i, open: bareResume(text, afterQuote) };
}

/** The spans of credential assignments, in text order, and the open one at the end. */
class AssignmentScan {
  readonly spans: CredentialSpan[] = [];
  open: { start: number; resume: string } | null = null;
  /** A span cut short of its hold, waiting for the assignment after it. */
  private pending: CredentialSpan | null = null;

  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  /** Add the value of `a`, returning where the scan goes on. */
  take(a: Assignment): number {
    const { text } = this;
    const quotedKey = a.quote !== "";
    MARKED.lastIndex = a.valueStart;
    if (!quotedKey && MARKED.test(text)) return a.valueStart;
    const atKey =
      isSpace(text[a.valueStart - 1]) &&
      credentialAssignmentAt(text, a.valueStart);
    if (atKey) return a.valueStart;
    const v = readValue(text, a.valueStart, quotedKey, true);
    if (v.open !== null && v.reach === text.length)
      this.open = { start: a.index, resume: keyText(a) + v.open };
    if (v.end === a.valueStart) return a.valueStart;
    const what = { kind: "assignment" as const, name: a.name, quote: a.quote };
    return this.add({ start: a.index, end: v.end, hold: v.reach, what });
  }

  /**
   * Add a span, returning where it ends. A span cut short of its hold holds
   * the next one to that hold when only whitespace lies between, so both
   * keys stay readable, and takes the next one in otherwise.
   */
  private add(span: CredentialSpan): number {
    const p = this.pending;
    this.pending = null;
    if (p !== null && span.start < p.hold) {
      if (/\S/.test(this.text.slice(p.end, span.start))) {
        p.end = Math.max(p.hold, span.end);
        p.hold = Math.max(p.end, span.hold);
        if (p.end < p.hold) this.pending = p;
        return p.end;
      }
      span.end = Math.max(span.end, p.hold);
      span.hold = Math.max(span.hold, span.end);
    } else if (p !== null) p.end = p.hold;
    this.spans.push(span);
    if (span.end < span.hold) this.pending = span;
    return span.end;
  }

  /** A span cut short that no later assignment took up masks its whole hold. */
  settle(): void {
    if (this.pending !== null) this.pending.end = this.pending.hold;
    this.pending = null;
  }
}

/** Every credential assignment in `text`. */
function scanAssignments(text: string): AssignmentScan {
  const scan = new AssignmentScan(text);
  const run = new RegExp(`${KEY_CLASS}+`, "g");
  for (let r = run.exec(text); r; r = run.exec(text)) {
    const found = assignmentAt(text, r);
    if (found === null) continue;
    if (found === "open") {
      const quoted = /["']/.test(text[r.index - 1] ?? "");
      const start = quoted ? r.index - 1 : r.index;
      scan.open ??= {
        start,
        resume: text.slice(start, r.index + r[0].length + (quoted ? 1 : 0)),
      };
      break;
    }
    run.lastIndex = scan.take(found);
  }
  scan.settle();
  return scan;
}

const SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
/** A scheme whose credential may still come: its whitespace, or fewer characters than a credential has, run to the end. */
const SCHEME_OPEN = /\b(Bearer|Basic)(?:\s+[A-Za-z0-9._~+/=-]{0,7})?\s*$/i;
const TOKENS = [
  /\b(?:gh[pousr]_|github_pat_|sk-|xox[abp]-|lin_api_)[A-Za-z0-9_-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g,
];

/** The spans of one pattern. */
function patternSpans(
  text: string,
  pattern: RegExp,
  what: (m: RegExpExecArray) => CredentialKind,
): CredentialSpan[] {
  const spans: CredentialSpan[] = [];
  pattern.lastIndex = 0;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    const end = m.index + m[0].length;
    spans.push({ start: m.index, end, hold: end, what: what(m) });
  }
  return spans;
}

/** Sort spans and merge the overlapping ones, each merged span keeping the kind of its first. */
function mergeSpans(spans: CredentialSpan[]): CredentialSpan[] {
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: CredentialSpan[] = [];
  for (const span of spans) {
    const prev = merged.at(-1);
    if (prev !== undefined && span.start < prev.end) {
      prev.end = Math.max(prev.end, span.end);
      prev.hold = Math.max(prev.hold, span.hold);
    } else merged.push({ ...span });
  }
  return merged;
}

/** The earlier of two open ends. */
function earlier(
  a: CredentialScan["open"],
  b: CredentialScan["open"],
): CredentialScan["open"] {
  if (a === null) return b;
  if (b === null) return a;
  return b.start < a.start ? b : a;
}

/** Every credential in `text`: assignments, `Bearer` and `Basic` values, and tokens in a known vendor's form. */
export function scanCredentials(text: string): CredentialScan {
  const assignments = scanAssignments(text);
  const scheme = SCHEME_OPEN.exec(text);
  const schemeOpen =
    scheme === null ? null : { start: scheme.index, resume: `${scheme[1]} ` };
  const spans = mergeSpans([
    ...assignments.spans,
    ...patternSpans(text, SCHEME, (m) => ({
      kind: "scheme",
      scheme: m[1] as string,
    })),
    ...TOKENS.flatMap((p) => patternSpans(text, p, () => ({ kind: "token" }))),
  ]);
  return { spans, open: earlier(assignments.open, schemeOpen) };
}
