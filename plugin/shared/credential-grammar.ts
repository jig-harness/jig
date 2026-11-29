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
 * have, so neither reading leaves part of a value in clear. A credential
 * assignment glued to a value (after a separator, a backslash-newline, or at
 * the value's start) is read the same way. A quote glued to a bare prefix
 * that nothing closes nearby takes its line, and a bare key inside a quoted string
 * (`"token=$TOKEN"`, a JSON log line's message) ends at that string's
 * closing quote.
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
  open: { start: number; resume: string; bracketDepth?: number } | null;
}

const WHITESPACE = /\s/;
const KEY_CHAR = new RegExp(KEY_CLASS);
const ASSIGNMENT_TAIL = /\s*[:=]\s*/y;
const ONLY_WHITESPACE = /\s*$/y;
const ONLY_LEADING_SPACE = /\s*/y;
const ASSIGNMENT_START = new RegExp(
  `(?:(["'])(${KEY_CLASS}+)\\1|(${KEY_CLASS}+))\\s*[:=]`,
  "y",
);
/** A value an earlier mask already replaced, followed by more text. */
const MARKED = /(?:<redacted>|\[(?:redacted|launch token)\])(?=\s)/y;
/** The most characters of a credential name still incomplete at the end of the text. */
const NAME_TAIL = 12;

function isSpace(c: string | undefined): boolean {
  return c !== undefined && WHITESPACE.test(c);
}

function isKeyChar(c: string | undefined): boolean {
  return c !== undefined && KEY_CHAR.test(c);
}

function isQuote(c: string | undefined): c is string {
  return c === '"' || c === "'";
}

/** Whether a field of any name starts at `at`. */
function fieldStartsAt(text: string, at: number): boolean {
  ASSIGNMENT_START.lastIndex = at;
  return ASSIGNMENT_START.test(text);
}

/** Whether a credential-named assignment starts at `at`, in the grammar the scan reads. */
function credentialAssignmentAt(text: string, at: number): boolean {
  ASSIGNMENT_START.lastIndex = at;
  const m = ASSIGNMENT_START.exec(text);
  return m !== null && isCredentialKey(m[2] ?? m[3] ?? "");
}

/** Whether a credential assignment starts at `i`: at a quote, or at a name not inside a longer one. */
function keyStartsAt(text: string, i: number): boolean {
  const c = text[i];
  const starts = isQuote(c) || (isKeyChar(c) && !isKeyChar(text[i - 1]));
  return starts && credentialAssignmentAt(text, i);
}

/** A credential assignment's key: where it starts, its name and quote, the quote enclosing it, and where its value starts. */
interface Assignment {
  index: number;
  valueStart: number;
  name: string;
  quote: string;
  enclosing: string;
}

/** The quote either side of a name run, or `""`. */
function quoteAround(text: string, run: RegExpExecArray): string {
  const before = text[run.index - 1];
  return isQuote(before) && text[run.index + run[0].length] === before
    ? before
    : "";
}

/**
 * Read one maximal run of name characters as a credential assignment, quoted
 * (the same quote either side) or bare. `"open"` is a credential name with
 * only whitespace after it: its separator may still come. A bare key right
 * after a quote (`"token=$TOKEN"`) is enclosed by it: that quote ends the
 * value.
 */
function assignmentAt(
  text: string,
  run: RegExpExecArray,
): Assignment | "open" | null {
  const name = run[0];
  if (!isCredentialKey(name)) return null;
  const quote = quoteAround(text, run);
  const tailAt = run.index + name.length + quote.length;
  ASSIGNMENT_TAIL.lastIndex = tailAt;
  if (ASSIGNMENT_TAIL.test(text)) {
    const before = text[run.index - 1];
    const enclosing = quote === "" && isQuote(before) ? before : "";
    const index = run.index - quote.length;
    const valueStart = ASSIGNMENT_TAIL.lastIndex;
    return { index, valueStart, name, quote, enclosing };
  }
  ONLY_WHITESPACE.lastIndex = tailAt;
  return ONLY_WHITESPACE.test(text) ? "open" : null;
}

/** The key as the scan re-reads it, with the whitespace before its value, for an open value's `resume`. */
function keyText(text: string, a: Assignment): string {
  const key =
    a.quote === ""
      ? `${a.enclosing}${a.name}=`
      : `${a.quote}${a.name}${a.quote}:`;
  return isSpace(text[a.valueStart - 1]) ? `${key} ` : key;
}

/** How a value is read: under a quoted key, inside an enclosing quote, and whether an ambiguous key cuts it. */
interface ValueRule {
  quotedKey: boolean;
  enclosing: string;
  cuts: boolean;
  glued: GluedKeys;
  /** The nesting depth represented by this value's one-bracket continuation stand-in. */
  resumeBracketDepth?: number;
}

/**
 * Credential assignments glued inside a value (after a separator, or inside
 * a quoted segment): the value reaches at least as far as theirs, the inner
 * key masked with it. At most `GLUED_KEYS` are read per value; past them the
 * value takes its line.
 */
interface GluedKeys {
  extend: number;
  open: string | null;
  left: number;
}

/** Where a value ends, how far a reading that ignores ambiguity reaches, and the state it is in when it runs to the end. */
interface Value {
  end: number;
  reach: number;
  open: string | null;
  /** Exact bracket depth retained separately from the bounded continuation text. */
  resumeBracketDepth?: number;
}

/** One step through a value: the value read, or where reading goes on. */
type Step =
  | { value: Value }
  | { next: number; afterQuote: boolean; unresolved?: string | undefined };

/** How a quoted segment ended: closed at `end`, cut before an assignment at `cut`, or still open at the end of the text. */
type Segment =
  | { end: number; unresolved?: string | undefined }
  | { cut: number }
  | { open: string };

function closedAt(i: number): Step {
  return { value: { end: i, reach: i, open: null } };
}

function openValue(
  text: string,
  resume: string,
  resumeBracketDepth?: number,
): Value {
  return {
    end: text.length,
    reach: text.length,
    open: resume,
    ...(resumeBracketDepth === undefined ? {} : { resumeBracketDepth }),
  };
}

/** Skip a backslash escape at `i`, a line break (`\r\n` included) taking the place of any character; `-1` when the text ends inside it. */
function skipEscape(text: string, i: number): number {
  if (i + 1 >= text.length) return -1;
  return text.startsWith("\r\n", i + 1) ? i + 3 : i + 2;
}

/** Inside a quoted segment, what the whitespace run at `j` is: a cut before a credential assignment, or where reading goes on. */
function quotedSpace(text: string, j: number, cuts: boolean): number | Segment {
  let k = j + 1;
  while (isSpace(text[k])) k++;
  return cuts && credentialAssignmentAt(text, k) ? { cut: j } : k;
}

/** One character of a quoted segment closed by `q`. */
function quotedChar(
  text: string,
  j: number,
  q: string,
  rule: ValueRule,
): number | Segment {
  const c = text[j];
  if (c === "\\") {
    const next = skipEscape(text, j);
    return next < 0 ? { open: `${q}\\` } : next;
  }
  if (c === q) return text[j + 1] === q ? j + 2 : { end: j + 1 };
  if (isSpace(c)) return quotedSpace(text, j, rule.cuts);
  // After whitespace, `quotedSpace` has already read the key as a cut.
  if (isSpace(text[j - 1]) || !keyStartsAt(text, j)) return j + 1;
  if (cutsBeforeGlued(text, j, rule)) return { cut: j };
  noteGluedKey(text, j, rule);
  return j + 1;
}

/** The first line break in `text` from `from` to `to`, or `-1`. */
function lineBreakIn(text: string, from: number, to: number): number {
  const at = text.slice(from, to).indexOf("\n");
  return at < 0 ? -1 : from + at;
}

/**
 * The quoted segment opening at `start`, see the module comment. A quote
 * glued to a bare prefix that nothing in the text closes takes its line
 * only, but remains unresolved: a later chunk can still close it and make
 * every intervening line part of the credential value.
 */
function quotedSegment(
  text: string,
  start: number,
  glued: boolean,
  rule: ValueRule,
): Segment {
  const q = text[start] as string;
  let firstBreak = -1;
  let j = start + 1;
  while (j < text.length) {
    const step = quotedChar(text, j, q, rule);
    if (typeof step !== "number") return step;
    if (firstBreak < 0 && isSpace(text[j]))
      firstBreak = lineBreakIn(text, j, step);
    j = step;
  }
  if (!glued || firstBreak < 0) return { open: glued ? `x${q}` : q };
  return { end: firstBreak, unresolved: `x${q}` };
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
    fieldStartsAt(text, i + 1)
  );
}

/**
 * Whether the enclosing quote at `i` closes the string around the value
 * starting at `at`: after its first character, and only before a boundary,
 * not a doubled quote, more name characters (`"TOKEN=abc"def`) or a
 * separator (`"x password=abc"=more`), where the quote may not enclose it.
 */
function closesEnclosing(text: string, at: number, i: number): boolean {
  const next = text[i + 1];
  return (
    i > at &&
    next !== text[i] &&
    (next === undefined || isSpace(next) || ",;}]".includes(next))
  );
}

/**
 * Whether `text[i]`, outside any quoted segment, ends the value starting at
 * `at`. Whitespace does, and so does the enclosing quote after the first
 * character. A quoted key's value (JSON, YAML) ends at `,`
 * `}` and `]`; a bare key's only after a closed quoted segment and a
 * boundary, since a bare password may hold them.
 */
function endsValue(
  text: string,
  at: number,
  i: number,
  rule: ValueRule,
  afterQuote: boolean,
): boolean {
  const c = text[i] as string;
  if (isSpace(c) || (c === rule.enclosing && closesEnclosing(text, at, i)))
    return true;
  if (rule.quotedKey) return ",}]".includes(c);
  return afterQuote && ",;}]".includes(c) && separatorEnds(text, i);
}

/** The bracket depth after `c`. */
function bracketDepth(depth: number, c: string): number {
  if (c === "[") return depth + 1;
  return c === "]" ? Math.max(0, depth - 1) : depth;
}

/**
 * A bracketed value starting at `start` (a `[`): bracket groups may nest and
 * hold whitespace, quoted segments and backslash escapes (a backslash before
 * a line break continues the value), an unclosed one takes its line, and the
 * value ends at the first whitespace, `,` or `}` outside every group. A
 * password may contain any number of brackets, so a `]` never ends it by
 * itself. The saved open-value stand-in is one bracket, while its reader
 * retains the exact depth as continuation state.
 */
function bracketedValue(text: string, start: number, rule: ValueRule): Value {
  const inner = { ...rule, cuts: false };
  // A dropped spool segment is resumed with one `[` plus its exact depth in
  // metadata.  Keeping the count outside the stand-in avoids both an
  // unbounded prefix and a cap that can make a later `]` close too soon.
  let depth = rule.resumeBracketDepth ?? 0;
  let i = start + (rule.resumeBracketDepth === undefined ? 0 : 1);
  while (i < text.length) {
    const c = text[i] as string;
    const ends = depth === 0 && (isSpace(c) || c === "," || c === "}");
    if (c === "\n" || ends) return { end: i, reach: i, open: null };
    const step = bracketStep(text, i, depth, inner);
    if ("end" in step) return step;
    ({ next: i, depth } = step);
  }
  return openValue(text, depth > 0 ? "[" : "[]x", depth || undefined);
}

/** One step through a bracketed value at `i`: where it goes on and the depth there, or the value it ends in. */
function bracketStep(
  text: string,
  i: number,
  depth: number,
  rule: ValueRule,
): { next: number; depth: number } | Value {
  const c = text[i] as string;
  const open = "[";
  if (c === "\\") {
    const next = skipEscape(text, i);
    return next < 0 ? openValue(text, `${open}x\\`, depth) : { next, depth };
  }
  if (isQuote(c)) {
    const seg = quotedSegment(text, i, true, rule);
    if ("open" in seg) return openValue(text, `${open}${seg.open}`, depth);
    if ("end" in seg) return { next: seg.end, depth };
  }
  return { next: i + 1, depth: bracketDepth(depth, c) };
}

/** A value cut short at `end`, reaching as far as the reading that does not cut it. */
function cutAt(text: string, at: number, end: number, rule: ValueRule): Step {
  const other = readValue(text, at, { ...rule, cuts: false });
  return { value: { end, reach: Math.max(end, other.end), open: other.open } };
}

/** One step from `i` through a value starting at `at`. */
function valueStep(
  text: string,
  at: number,
  i: number,
  afterQuote: boolean,
  rule: ValueRule,
): Step {
  if (endsValue(text, at, i, rule, afterQuote)) return closedAt(i);
  if (i > at && keyStartsAt(text, i)) {
    if (cutsBeforeGlued(text, i, rule))
      return cutAt(text, at, bareCutEnd(text, at, i), rule);
    noteGluedKey(text, i, rule);
  }
  const c = text[i];
  if (isQuote(c)) {
    const seg = quotedSegment(text, i, i > at, rule);
    if ("cut" in seg) return cutAt(text, at, seg.cut, rule);
    if ("open" in seg) return { value: openValue(text, seg.open) };
    return { next: seg.end, afterQuote: true, unresolved: seg.unresolved };
  }
  if (c !== "\\") return { next: i + 1, afterQuote: false };
  const next = skipEscape(text, i);
  return next < 0
    ? { value: openValue(text, "x\\") }
    : { next, afterQuote: false };
}

/** The value starting at `at`. With `cuts` off, an ambiguous key is read as part of the value: the reach of the other reading. */
function readValue(text: string, at: number, rule: ValueRule): Value {
  const v = readSegments(text, at, rule);
  const g = rule.glued;
  if (g.extend <= v.end) return v;
  return { end: g.extend, reach: Math.max(v.reach, g.extend), open: g.open };
}

/** Read a value's segments from `at`, see `readValue`. */
function readSegments(text: string, at: number, rule: ValueRule): Value {
  if (at >= text.length) return openValue(text, "");
  if (text[at] === "[") return bracketedValue(text, at, rule);
  let i = at;
  let afterQuote = false;
  // A glued quote nothing has closed yet: the value ends at its line, but
  // later text could still close it.
  let unresolved: string | null = null;
  while (i < text.length) {
    const step = valueStep(text, at, i, afterQuote, rule);
    if ("value" in step)
      return { ...step.value, open: step.value.open ?? unresolved };
    i = step.next;
    afterQuote = step.afterQuote;
    unresolved ??= step.unresolved ?? null;
  }
  const q = text.at(-1) as string;
  return openValue(text, afterQuote ? `${q}${q}` : "x");
}

/** Read the value of the credential assignment glued in at `i` into `rule.glued`. */
function noteGluedKey(text: string, i: number, rule: ValueRule): void {
  const g = rule.glued;
  if (g.extend > i) return;
  if (g.left <= 0) {
    g.extend = Math.max(g.extend, lineEnd(text, i));
    return;
  }
  g.left--;
  const inner = gluedValueStart(text, i);
  if (inner === null || inner === "assignment") return;
  const v = readValue(text, inner.at, {
    quotedKey: inner.quotedKey,
    enclosing: "",
    cuts: false,
    glued: g,
  });
  if (v.end >= g.extend) {
    g.extend = v.end;
    g.open = v.open;
  }
}

/** Where the value of a glued credential assignment at `at` starts, when it has one of its own. */
function innerValue(
  text: string,
  at: number,
): { at: number; quotedKey: boolean } | null {
  const inner = gluedValueStart(text, at);
  return inner === "assignment" ? null : inner;
}

/**
 * Whether the value cuts before the glued key at `i`: when that key's value
 * is itself an assignment, the scan reads the key, which then masks its
 * whole value.
 */
function cutsBeforeGlued(text: string, i: number, rule: ValueRule): boolean {
  return rule.cuts && gluedValueStart(text, i) === "assignment";
}

/** Where a bare value cut before a key at `i` ends: before the line break an escape let it run across. */
function bareCutEnd(text: string, at: number, i: number): number {
  let end = i;
  while (end > at && isSpace(text[end - 1])) end--;
  return end;
}

/** No glued assignment read yet. */
function freshGlued(): GluedKeys {
  return { extend: 0, open: null, left: GLUED_KEYS };
}

/** The most credential assignments glued one into the next that are read apart; past them a value takes its line. */
const GLUED_KEYS = 8;

/** The end of the line `at` is on. */
function lineEnd(text: string, at: number): number {
  const nl = text.indexOf("\n", at);
  return nl < 0 ? text.length : nl;
}

/** Where the value of a credential assignment starting at `at` starts, and how it is read; `"assignment"` when that value is another assignment, `null` when none starts there. */
function gluedValueStart(
  text: string,
  at: number,
): { at: number; quotedKey: boolean } | "assignment" | null {
  ASSIGNMENT_START.lastIndex = at;
  const m = ASSIGNMENT_START.exec(text);
  if (m === null || !isCredentialKey(m[2] ?? m[3] ?? "")) return null;
  ONLY_LEADING_SPACE.lastIndex = ASSIGNMENT_START.lastIndex;
  const whitespace = ONLY_LEADING_SPACE.exec(text);
  if (whitespace === null) return null;
  const valueAt = ONLY_LEADING_SPACE.lastIndex;
  // A value that is itself the next assignment is that assignment's: the
  // scan reads it, not the value glued before it.
  if (credentialAssignmentAt(text, valueAt)) return "assignment";
  return { at: valueAt, quotedKey: m[1] !== undefined };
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
  take(a: Assignment, bracketDepth?: number): number {
    const { text } = this;
    const quotedKey = a.quote !== "";
    MARKED.lastIndex = a.valueStart;
    if (!quotedKey && MARKED.test(text)) return a.valueStart;
    const rule = {
      quotedKey,
      enclosing: a.enclosing,
      cuts: true,
      glued: freshGlued(),
      ...(a.index === 0 && bracketDepth !== undefined
        ? { resumeBracketDepth: bracketDepth }
        : {}),
    };
    const v = credentialAssignmentAt(text, a.valueStart)
      ? this.keyFirst(a, rule)
      : readValue(text, a.valueStart, rule);
    if (v.open !== null)
      this.open ??= {
        start: a.index,
        resume: keyText(text, a) + v.open,
        ...(v.resumeBracketDepth === undefined
          ? {}
          : { bracketDepth: v.resumeBracketDepth }),
      };
    if (v.end === a.valueStart && v.reach === v.end) return a.valueStart;
    const what = { kind: "assignment" as const, name: a.name, quote: a.quote };
    return this.add({ start: a.index, end: v.end, hold: v.reach, what });
  }

  /**
   * A value that starts with another credential assignment: after
   * whitespace, that assignment, whose key stays readable; glued to the key,
   * one value reaching as far as either reading, the inner key included.
   */
  private keyFirst(a: Assignment, rule: ValueRule): Value {
    const { text } = this;
    const at = a.valueStart;
    if (isSpace(text[at - 1])) return { end: at, reach: at, open: null };
    const whole = readValue(text, at, { ...rule, cuts: false });
    let end = whole.end;
    let open = whole.open;
    let inner = innerValue(text, at);
    for (let depth = 0; inner !== null && depth < GLUED_KEYS; depth++) {
      const v = readValue(text, inner.at, {
        quotedKey: inner.quotedKey,
        enclosing: "",
        cuts: false,
        glued: rule.glued,
      });
      if (v.end > end) ({ end, open } = v);
      inner = innerValue(text, inner.at);
    }
    if (inner !== null) end = Math.max(end, lineEnd(text, at));
    return { end, reach: end, open };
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

/**
 * A name run that reaches the end of the text may still grow into a
 * credential name: it is open, and its stand-in keeps the quote before it
 * and enough of its end to complete any name fragment.
 */
function nameOpen(
  text: string,
  run: RegExpExecArray,
): { start: number; resume: string } {
  const name = run[0];
  const quote = isQuote(text[run.index - 1])
    ? (text[run.index - 1] as string)
    : "";
  const tail = KEY_FRAGMENT.test(name) ? "token" : name.slice(-NAME_TAIL);
  return { start: run.index - quote.length, resume: quote + tail };
}

/** A complete credential name with only whitespace after it, as a stand-in. */
function separatorOpen(
  text: string,
  run: RegExpExecArray,
): { start: number; resume: string } {
  const quote = quoteAround(text, run);
  const before = isQuote(text[run.index - 1])
    ? (text[run.index - 1] as string)
    : "";
  return {
    start: run.index - quote.length,
    resume: quote === "" ? `${before}token ` : `${quote}token${quote} `,
  };
}

/**
 * Whether the scan stands inside a double-quoted string opened earlier on
 * its line (a JSON log line's `"msg":"set token=…"`), counted forward once.
 */
class LineQuotes {
  private at = 0;
  private inside = false;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  /** Whether `index` is inside such a string. */
  insideAt(index: number): boolean {
    for (; this.at < index; this.at++) {
      const c = this.text[this.at];
      if (c === "\n") this.inside = false;
      else if (c === '"') this.inside = !this.inside;
      else if (c === "\\" && this.text[this.at + 1] !== "\n") this.at++;
    }
    return this.inside;
  }
}

/** Every credential assignment in `text`. */
function scanAssignments(text: string, bracketDepth?: number): AssignmentScan {
  const scan = new AssignmentScan(text);
  const quotes = new LineQuotes(text);
  const run = new RegExp(`${KEY_CLASS}+`, "g");
  for (let r = run.exec(text); r; r = run.exec(text)) {
    if (r.index + r[0].length === text.length) {
      scan.open = bothOpen(scan.open, nameOpen(text, r));
      break;
    }
    const found = assignmentAt(text, r);
    if (found === "open") {
      scan.open = bothOpen(scan.open, separatorOpen(text, r));
      break;
    }
    if (found === null) continue;
    const enclosed = found.quote === "" && quotes.insideAt(found.index);
    if (enclosed && found.enclosing === "") found.enclosing = '"';
    run.lastIndex = scan.take(found, bracketDepth);
  }
  scan.settle();
  return scan;
}

const SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
/** A scheme whose credential may still come: its whitespace, or fewer characters than a credential has, run to the end. */
const SCHEME_OPEN = /\b(Bearer|Basic)(?:\s+[A-Za-z0-9._~+/=-]{0,7})?$/i;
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

/**
 * Both open ends as one: from the earlier, with a stand-in that reads as
 * the earlier's and then the later's, joined by a name character so the
 * later starts a word again.
 */
function bothOpen(
  a: CredentialScan["open"],
  b: CredentialScan["open"],
): CredentialScan["open"] {
  if (a === null) return b;
  if (b === null) return a;
  const [first, then] = b.start < a.start ? [b, a] : [a, b];
  return {
    start: first.start,
    resume: `${first.resume}-${then.resume}`,
    ...(first.bracketDepth === undefined
      ? {}
      : { bracketDepth: first.bracketDepth }),
  };
}

/** Every credential in `text`: assignments, `Bearer` and `Basic` values, and tokens in a known vendor's form. */
export function scanCredentials(
  text: string,
  resume?: Pick<NonNullable<CredentialScan["open"]>, "bracketDepth">,
): CredentialScan {
  const assignments = scanAssignments(text, resume?.bracketDepth);
  const scheme = SCHEME_OPEN.exec(text.trimEnd());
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
  return { spans, open: bothOpen(assignments.open, schemeOpen) };
}
