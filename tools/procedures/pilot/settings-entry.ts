/**
 * What a configuration reference says of one setting: the table row as it is
 * written, the default the row states, whether it says that the setting is
 * ignored, and whether it says more than that.
 *
 * Prose is read by a few fixed rules. A default is the first clause of the
 * table's default column, and only when that clause is one value or a word
 * for none. Whatever else a clause holds (a condition, two values, a word
 * such as "on") is `ambiguous`, with the rule it did not fit. No reading is
 * guessed: a wrong one would turn a question of wording into a contradiction.
 */
import { attempt } from "../../../plugin/shared/outcome.ts";
import { load } from "../../../plugin/shared/yaml.ts";
import { beyondJson } from "../canonical.ts";

/** The default an entry states. A literal is the value a machine file would hold, so `6h` is text and `false` is not. */
export type DocumentedDefault =
  | { kind: "literal"; value: unknown }
  /** The entry says there is none. */
  | { kind: "none" }
  | { kind: "ambiguous"; why: string }
  /** No entry names the setting. */
  | { kind: "missing" };

export interface ReferenceEntry {
  /** The row as written, or every row that names the setting; `null` when none does. */
  text: string | null;
  default: DocumentedDefault;
  /**
   * Whether the text says the setting itself is ignored. `unclear` when words
   * of that kind are there and the rules do not settle what they are about.
   * Words about something that is plainly another thing do not count.
   */
  ignored: "stated" | "not-stated" | "unclear";
  /**
   * Whether the entry holds anything beside its default and plain words that
   * the setting is ignored. Such words can limit what the entry says to a
   * case, and these rules do not know what they mean.
   */
  more: boolean;
}

/** One row of a table, beside the table's header. */
interface Row {
  text: string;
  header: string[];
  cells: string[];
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const DELIMITER = /^\|?(?:\s*:?-+:?\s*\|)+(?:\s*:?-+:?\s*)?$/;

/** The cells of a row. A backslash keeps the character after it, so an escaped pipe ends no cell. */
function cellsOf(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  for (const part of line.trim().match(/(?:\\[\s\S]?|[^\\])/gsu) ?? []) {
    if (part === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += part === "\\|" ? "|" : part;
  }
  if (cell.trim() !== "") cells.push(cell.trim());
  return line.trim().startsWith("|") ? cells.slice(1) : cells;
}

/** The lines of `markdown` outside code blocks; a line inside one is left empty. */
function proseLines(markdown: string): string[] {
  let open: string | null = null;
  return markdown.split(/\r?\n/).map((line) => {
    const fence = FENCE.exec(line)?.[1];
    if (open === null) {
      open = fence ?? null;
      return fence === undefined ? line : "";
    }
    const closes = fence?.startsWith(open) && line.trim() === fence;
    if (closes) open = null;
    return "";
  });
}

/** Every row of every table, in order. */
function rowsOf(markdown: string): Row[] {
  const lines = proseLines(markdown);
  const rows: Row[] = [];
  let header: string[] | null = null;
  for (const [at, text] of lines.entries()) {
    if (!text.trimStart().startsWith("|")) header = null;
    else if (DELIMITER.test(text.trim())) header = cellsOf(lines[at - 1] ?? "");
    else if (header !== null) rows.push({ text, header, cells: cellsOf(text) });
  }
  return rows;
}

/** One code span in a line: where it starts and ends, and the text between its backticks. */
interface CodeSpan {
  start: number;
  end: number;
  text: string;
}

/** A line break ends a code span, so a span stays on one line. */
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/** The runs of backticks in `text`, and the end of each run for every backtick in it. */
function backtickRuns(text: string): {
  runs: [number, number][];
  runEnds: number[];
} {
  const runs: [number, number][] = [];
  const runEnds = new Array<number>(text.length).fill(-1);
  for (let at = 0; at < text.length; ) {
    if (text[at] !== "`") {
      at++;
      continue;
    }
    let end = at;
    while (text[end] === "`") end++;
    runs.push([at, end]);
    for (let place = at; place < end; place++) runEnds[place] = end;
    at = end;
  }
  return { runs, runEnds };
}

/** For each place in `text`, the place of the next line break at or after it. */
function nextBreaks(text: string): number[] {
  const next = new Array<number>(text.length + 1).fill(text.length);
  for (let at = text.length - 1; at >= 0; at--)
    next[at] = LINE_BREAK.test(text[at] ?? "")
      ? at
      : (next[at + 1] ?? text.length);
  return next;
}

/** Where a closing run of `open` backticks starts for a span opened at `at`, or -1. */
function closingOf(
  at: number,
  open: number,
  ownEnd: number,
  runs: readonly (readonly [number, number])[],
  nextBreak: readonly number[],
): number {
  const contentStart = at + open;
  const same = ownEnd - open;
  if (open < ownEnd - at && same > contentStart) return same;
  for (const [start, end] of runs) {
    if (end <= ownEnd || end - start < open) continue;
    const candidate = end - open;
    if (candidate <= contentStart) continue;
    return (nextBreak[contentStart] ?? end) < candidate ? -1 : candidate;
  }
  return -1;
}

/** The code span at `at` of `text`, or null when none opens there. */
function codeSpanAt(
  text: string,
  at: number,
  runs: readonly (readonly [number, number])[],
  runEnds: readonly number[],
  nextBreak: readonly number[],
): CodeSpan | null {
  if (text[at] !== "`") return null;
  const ownEnd = runEnds[at] ?? at;
  for (let open = ownEnd - at; open >= 1; open--) {
    const close = closingOf(at, open, ownEnd, runs, nextBreak);
    if (close >= 0)
      return {
        start: at,
        end: close + open,
        text: text.slice(at + open, close),
      };
  }
  return null;
}

/** Every code span in `text`, with the backticks that open and close it. */
function codeSpansIn(text: string): CodeSpan[] {
  const spans: CodeSpan[] = [];
  const { runs, runEnds } = backtickRuns(text);
  const nextBreak = nextBreaks(text);
  let at = 0;
  while (at < text.length) {
    const span = codeSpanAt(text, at, runs, runEnds, nextBreak);
    if (span === null) {
      at++;
      continue;
    }
    spans.push(span);
    at = span.end;
  }
  return spans;
}

/** `text` with each code span replaced by what `replace` gives for it. */
function replacingCode(
  text: string,
  replace: (span: CodeSpan) => string,
): string {
  let kept = "";
  let at = 0;
  for (const span of codeSpansIn(text)) {
    kept += text.slice(at, span.start) + replace(span);
    at = span.end;
  }
  return kept + text.slice(at);
}

/** The contents of every code span in `text`. */
const codeIn = (text: string): string[] =>
  codeSpansIn(text).map((span) => span.text.trim());

/** `text` with each code span's content replaced by as many letters, so punctuation inside one ends nothing. */
const withoutCode = (text: string): string =>
  replacingCode(text, (span) => "x".repeat(span.end - span.start));

/** The column that states what holds when a setting is left out. */
const DEFAULT_COLUMN = /^(?:default\b|when absent$)/i;

/** The first clause of a cell: up to a semicolon or the end of its first sentence. */
function firstClause(cell: string): string {
  const end = withoutCode(cell).search(/;|\.(?:\s|$)/);
  return (end < 0 ? cell : cell.slice(0, end)).trim();
}

const NONE = /^(?:none|unset|absent|not set)$/i;
const BARE = /^(?:true|false|-?\d+(?:\.\d+)?)$/;
const AROUND = /^defaults? to | by default$/gi;

const ambiguous = (why: string): DocumentedDefault => ({
  kind: "ambiguous",
  why,
});

/** Text that stands for a value given elsewhere: the dotted name of another setting, or a template to fill in. */
const STANDS_FOR_ANOTHER = /^[a-z]\w*(?:\.[\w-]+)+$|<[^<>]*>|\$/i;

/** The value that `written` is in a machine file, which is YAML. */
function literalOf(written: string): DocumentedDefault {
  if (STANDS_FOR_ANOTHER.test(written))
    return ambiguous("its default may stand for a value given elsewhere");
  // YAML reads text that ends in a colon as a mapping.
  if (/:$/.test(written))
    return ambiguous("its default is no plain value of a machine file");
  const read = attempt("not-yaml", "the default", () => load(written));
  if (!read.ok || read.value === undefined)
    return ambiguous("its default is no value a machine file can hold");
  const { value } = read;
  if (value === null) return { kind: "none" };
  const plain = !(value instanceof Date) && !beyondJson(value);
  return plain
    ? { kind: "literal", value }
    : ambiguous("its default is no value JSON can hold");
}

/** The values a clause gives, when it holds nothing but values and what separates them; `null` when it holds more. */
function valuesIn(clause: string): string[] | null {
  const values = codeIn(clause);
  if (values.length === 0) return BARE.test(clause) ? [clause] : null;
  const rest = replacingCode(clause, () => "").replace(/,|\/|\band\b/g, "");
  return rest.trim() === "" ? values : null;
}

/** The default that `cell` states for the setting at `place` of the `names` its row has. */
function statedIn(
  cell: string,
  place: number,
  names: number,
): DocumentedDefault {
  const clause = firstClause(cell).replace(AROUND, "").trim();
  if (clause === "") return ambiguous("it states no default");
  if (NONE.test(clause))
    return names === 1
      ? { kind: "none" }
      : ambiguous(`it names ${names} settings and one default`);
  const values = valuesIn(clause);
  if (values === null)
    return ambiguous("its first clause is not one plain value");
  const value = values[place];
  if (values.length !== names || value === undefined)
    return ambiguous(`it names ${names} settings and ${values.length} values`);
  return literalOf(value);
}

/** Words that speak of a default once more, after the clause that gives it. */
const DEFAULT_AGAIN =
  /\b(?:defaults?|fall(?:s|ing)? back|left out|leaving \w+ out|omitted|omitting|unset|absent|not set)\b/i;

/** A title of the default's column that limits it to no case. */
const DEFAULT_TITLE =
  /^default(?: value)?(?: ?(?:\/|and) ?(?:meaning|behaviou?r|description))?$/i;

/** Whether a row's first cell holds names and nothing else. */
const isBareKey = (cells: string[]): boolean =>
  /^(?:[\s,/]|\band\b)*$/.test(replacingCode(cells[0] ?? "", () => ""));

function defaultColumn(header: string[]): number | null {
  const columns = header.flatMap((title, at) =>
    DEFAULT_COLUMN.test(title) ? [at] : [],
  );
  return columns.length === 1 ? (columns[0] ?? null) : null;
}

const plainTitle = (title: string): boolean =>
  DEFAULT_TITLE.test(title) || /^when absent$/i.test(title);

const plainDefault = (
  header: string[],
  cells: string[],
  column: number,
): boolean => plainTitle(header[column] ?? "") && isBareKey(cells);

function defaultObjection(
  header: string[],
  cells: string[],
  cell: string,
  column: number,
): string | null {
  const rest = withoutCode(cell).slice(firstClause(cell).length);
  if (DEFAULT_AGAIN.test(rest))
    return "it speaks of a default again after its first clause";
  if (!plainDefault(header, cells, column))
    return "its column or its name has words that can limit the default";
  return null;
}

/** The default the one row that names the setting states. */
function defaultIn({ header, cells }: Row, name: string): DocumentedDefault {
  const column = defaultColumn(header);
  if (column === null)
    return ambiguous("its table has no single column for defaults");
  const names = codeIn(cells[0] ?? "");
  const cell = cells[column] ?? "";
  const stated = statedIn(cell, names.indexOf(name), names.length);
  if (stated.kind !== "literal") return stated;
  const problem = defaultObjection(header, cells, cell, column);
  return problem === null ? stated : ambiguous(problem);
}

const anyOf = (...words: string[]) => new RegExp(words.join("|"), "i");

/** Words of something that has no effect. They are many, since a missed one leaves open wording without a question. */
const WITHOUT_EFFECT = anyOf(
  String.raw`\bignor(?:e|es|ed|ing)\b`,
  String.raw`\b(?:no|any|without) (?:effect|meaning|use|difference|influence|purpose|impact|function)\b`,
  String.raw`\b(?:no code|nobody|nothing) (?:reads|uses)\b|\bnot (?:yet )?wired\b`,
  String.raw`\b(?:makes|changes|sets|controls|affects) nothing\b`,
  String.raw`\b(?:never|not|\w+n't) takes? (?:any )?effect\b`,
  String.raw`\b(?:and|then|is) (?:dropped|discarded|disregarded)\b`,
  String.raw`\bdo(?:es)? nothing\b|\bno-op\b|\binert\b`,
  // "a file that does not read" tells of a failure.
  String.raw`\b(?<!\b(?:do|does|did|cannot be|could) )(?:not|never|nothing|un)[ -]?(?:read|reads|used|uses)\b`,
  String.raw`\b(?:not|\w+n't) (?:yet )?(?:in use|implemented|supported|hono?u?red)\b`,
  String.raw`\b(?:is|was)n't (?:read|used)\b|\bdoes(?: not|n't) (?:do|change|affect)\b`,
);
/** Words of something that had an effect once. Whatever the subject beside them, they can be there because the setting is retired. */
const RETIRED = anyOf(
  String.raw`\bno longer (?:has|does|read|used|needed|supported|applies|ignored|in use)\b`,
  String.raw`\b(?:deprecated|retired|obsolete|superseded|legacy|removed)\b|~~`,
  String.raw`\b(?:reserved|planned|future use)\b`,
  String.raw`\b(?:still|only) (?:read|accepted|parsed)\b`,
  String.raw`\baccepted (?:for|but|so)\b|\bkept (?:only|so)\b|\bcompatib`,
  String.raw`\bold (?:files|configurations)\b`,
);

/** What may follow "accepted": no verb that gives the words a subject of their own, as in "read failures are logged". */
const TAKEN = String.raw`(?:read|accepted|parsed|taken|deprecated|retired)(?: (?:as|with|for)\b(?:(?!\b(?:is|are|was|were)\b).)*)?`;
/** What stands for the setting's own name in a statement. */
const NAMED = "the setting itself";
/** The names a sentence can give the setting it is about. */
const IT = `(?:${NAMED}|it|this|(?:the|this) (?:setting|option|value))`;
/** A whole clause that says it of the setting: "and ignored", "it has no effect", "accepted with any value and ignored". */
const STATES_IGNORED = new RegExp(
  `^(?:and |but )?(?:${IT} )?(?:is |has )?(?:still |now )?(?:${TAKEN} (?:and|but) (?:then )?)?(?:ignored|no effect|unused|not used)$`,
  "i",
);
/** A clause with the setting as its subject, named or left out: "still read as a duration". */
const ABOUT_IT = new RegExp(
  `^(?:and |but )?(?:${IT} )?(?:is |has been |stays |remains )?(?:still |now )?${TAKEN}$`,
  "i",
);
/** A clause that hangs on the one before it and sets no condition, as "so long as" does. */
const SUBORDINATE =
  /^(?:and |but )?(?:so(?! long\b)|because|since|which|whatever)\b/i;
const CONDITION =
  /^(?:if|when|where|while|until|unless|under|with|without|for|on|in|outside|after|before|once|only)\b/i;

/** A word that can mean the setting or what it holds. */
const PERHAPS_IT =
  /\b(?:it|this|these|such|here|(?:setting|option|value|key|default|duration|interval|cadence|override|number|text|flag|time|amount)s?|entry|entries|anything|everything)\b/i;
/** An opening with a subject of its own: "unknown units", "a look that fails is", "errors are". */
const ANOTHER =
  /^(?:(?:unknown|invalid|blank|empty|failed|bad|broken|missing|extra|duplicate|unsupported|malformed|other) (?!and\b|or\b)\w|(?:an?|any|every|each|all|some) [^,:]*\b(?:is|are|was|were|gets?)\b|(?:\w+ )?\w+s (?:is|are|was|were)\b)/i;

/** A default on its own, with each code span as letters. */
const ONLY_DEFAULT =
  /^(?:defaults? to )?(?:none|unset|absent|not set|true|false|x{3,}|-?\d+(?:\.\d+)?)(?: by default)?$/i;

/** Words for one more place a setting can stand in, where alone it may be ignored. */
const ELSEWHERE = /\b(?:also|too|there|elsewhere|repositor(?:y|ies))\b/i;
/** Whether a clause limits what its sentence says to a case or a place. */
const limits = (clause: string): boolean =>
  CONDITION.test(clause) || ELSEWHERE.test(clause);
/** A statement that says of the setting that it is retired, and nothing more. */
const ONLY_RETIRED = new RegExp(
  String.raw`^(?:${IT} (?:is|was) )?(?:now )?(?:deprecated|retired|obsolete|legacy)(?: (?:since|in) [\w.]+)?$`,
  "i",
);

/** Every clause of one statement. */
const allClausesOf = (statement: string): string[] =>
  statement
    .replace(/(^|[^.!?])[.!?]+$/, "$1")
    .split(/[,:]\s+/)
    .map((clause) => clause.trim())
    .filter((clause) => clause !== "");

/** The clauses of one statement, without a default it opens with. */
function clausesOf(statement: string): string[] {
  const clauses = allClausesOf(statement);
  return ONLY_DEFAULT.test(clauses[0] ?? "") ? clauses.slice(1) : clauses;
}

/** Whether a statement is plainly about something other than the setting. */
const ofAnother = (statement: string): boolean =>
  !PERHAPS_IT.test(statement) && ANOTHER.test(clausesOf(statement)[0] ?? "");

/** Whether a statement names nothing that a later "it" could mean beside the setting: a default alone, or a word for retired. */
function keepsSubject(statement: string): boolean {
  const [clause, ...more] = clausesOf(statement);
  if (clause === undefined) return true;
  return more.length === 0 && ONLY_RETIRED.test(clause);
}

/** A clause that says the setting is ignored, with nothing that limits it. */
const PLAIN_IGNORED = new RegExp(
  `^(?:and )?(?:${IT} )?(?:is |has )?(?:(?:still |now )?(?:read|accepted|parsed)(?: with any value| as an? [a-z]+)? (?:and|but) )?(?:ignored|no effect|unused|not used)$`,
  "i",
);

/** Whether a statement is the default that opens the entry, or says plainly that the setting is ignored. */
function isRead(statement: string, at: number): boolean {
  const [clause, ...more] =
    at === 0 ? clausesOf(statement) : allClausesOf(statement);
  if (clause === undefined) return true;
  return more.length === 0 && PLAIN_IGNORED.test(clause);
}

/** Whether a statement opens with the setting's own name. */
const namesIt = (statement: string): boolean =>
  (clausesOf(statement)[0] ?? "").toLowerCase().startsWith(NAMED);

/** Whether one statement says, with the setting as its subject and in every case and place, that it is ignored. */
function statesIgnored(statement: string): boolean {
  const clauses = clausesOf(statement);
  const at = clauses.findIndex((clause) => STATES_IGNORED.test(clause));
  if (at < 0 || clauses.some(limits)) return false;
  const opens = at === 0 || ABOUT_IT.test(clauses[0] ?? "");
  const others = clauses.filter((_, place) => place !== at && place > 0);
  return (
    opens &&
    others.every((clause) => SUBORDINATE.test(clause) || ABOUT_IT.test(clause))
  );
}

/** The statements of a row beside its first cell, with `name` in them as NAMED. Code in them can end none. */
function statementsOf({ cells }: Row, name: string): string[] {
  const text = replacingCode(cells.slice(1).join(". "), (span) =>
    span.text.trim() === name ? NAMED : "x".repeat(span.end - span.start),
  );
  return text.split(/(?<=[.!?])\s+|;\s*/).filter((said) => said !== "");
}

/** The titles of columns that add no condition or remark of their own. "When absent" does: what stands there holds only for a setting left out. */
const PLAIN_TITLES = [
  /^(?:setting|key|field|option|name)s?$/i,
  DEFAULT_TITLE,
  /^(?:meaning|description|purpose|what it does)$/i,
];

/** What stands around the names in a row's first cell, and that column's title: the place for a remark such as "(retired)". */
const asideOf = ({ header, cells }: Row): string =>
  [header[0] ?? "", replacingCode(cells[0] ?? "", () => " ")].join(" ");

/** Whether a row has words on the setting only in its default and its meaning. */
const isPlainRow = ({ header, cells }: Row): boolean =>
  cells.length <= header.length &&
  header.every((title, at) => PLAIN_TITLES[at]?.test(title)) &&
  codeIn(cells[0] ?? "").length === 1 &&
  isBareKey(cells);

/**
 * Whether the row says that the setting it names is ignored. A pronoun, or no
 * subject at all, means the setting only right after a default or a word for
 * retired. What is left open is `unclear`, which the check asks about.
 */
function ignoredIn(row: Row, name: string): ReferenceEntry["ignored"] {
  const statements = statementsOf(row, name);
  const alone = codeIn(row.cells[0] ?? "").length === 1;
  const states = (said: string, at: number) =>
    alone &&
    statesIgnored(said) &&
    (namesIt(said) || statements.slice(0, at).every(keepsSubject));
  if (statements.some((said, at) => states(said, at))) return "stated";
  const hints = [asideOf(row), ...statements].some(
    (said) =>
      RETIRED.test(said) || (WITHOUT_EFFECT.test(said) && !ofAnother(said)),
  );
  return hints ? "unclear" : "not-stated";
}

/** What the tables of `reference` say of the setting they name `name`. */
export function readEntry(reference: string, name: string): ReferenceEntry {
  const rows = rowsOf(reference).filter(({ cells }) =>
    codeIn(cells[0] ?? "").includes(name),
  );
  const [row] = rows;
  if (row === undefined)
    return {
      text: null,
      default: { kind: "missing" },
      ignored: "not-stated",
      more: false,
    };
  const text = rows.map((one) => one.text).join("\n");
  return rows.length > 1
    ? {
        text,
        default: ambiguous(`${rows.length} rows name it`),
        ignored: "unclear",
        more: true,
      }
    : {
        text,
        default: defaultIn(row, name),
        ignored: ignoredIn(row, name),
        more:
          !isPlainRow(row) ||
          !statementsOf(row, name).every((said, at) => isRead(said, at)),
      };
}
