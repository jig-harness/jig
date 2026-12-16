/**
 * What a configuration reference says of one setting: the table row as it is
 * written, the default the row states, whether it says that the setting is
 * ignored, whether it describes an effect, and whether it says more than that.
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
  /** Whether the text says what the setting does, such as "how often a pass starts". */
  effect: "stated" | "not-stated";
  /**
   * Whether the entry holds anything beside its default, plain words on what
   * the setting does and plain words that it is ignored: another value, a
   * fallback, a condition, a remark. These rules do not know what such words
   * mean, so a check that would contradict the entry has to ask instead.
   */
  more: boolean;
}

/** One row of a table, beside the table's header. */
interface Row {
  text: string;
  header: string[];
  cells: string[];
  /** What stands around the table: the heading it is under, and the paragraphs right before and after it. */
  around: string;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const DELIMITER = /^\|?(?:\s*:?-+:?\s*\|)+(?:\s*:?-+:?\s*)?$/;

/** The cells of a row. A backslash keeps the character after it, so an escaped pipe ends no cell. */
function cellsOf(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  for (const part of line.trim().match(/\\.|[^\\]|\\$/gsu) ?? []) {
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

/** The paragraph of `lines` that ends, or for a `step` of 1 starts, next to the line `at`; a heading is none. */
function paragraphAt(lines: string[], at: number, step: 1 | -1): string {
  const said: string[] = [];
  let next = at + step;
  while (lines[next]?.trim() === "") next += step;
  for (; /^\s*[^\s#|]/.test(lines[next] ?? ""); next += step)
    said.push(lines[next] ?? "");
  return (step === 1 ? said : said.reverse()).join(" ");
}

/** What stands around the table whose header is the line `at`. */
function aroundTable(lines: string[], at: number): string {
  const isRow = (line: string) => line.trimStart().startsWith("|");
  const length = lines.slice(at).findIndex((line) => !isRow(line));
  const last = length < 0 ? lines.length - 1 : at + length - 1;
  const heading = lines.slice(0, at).findLast((line) => /^#+ /.test(line));
  return [
    heading ?? "",
    paragraphAt(lines, at, -1),
    paragraphAt(lines, last, 1),
  ].join(" ");
}

/** Every row of every table, in order. */
function rowsOf(markdown: string): Row[] {
  const lines = proseLines(markdown);
  let around = "";
  const rows: Row[] = [];
  let header: string[] | null = null;
  for (const [at, text] of lines.entries()) {
    if (!text.trimStart().startsWith("|")) header = null;
    else if (DELIMITER.test(text.trim())) {
      header = cellsOf(lines[at - 1] ?? "");
      around = aroundTable(lines, at - 1);
    } else if (header !== null)
      rows.push({ text, header, cells: cellsOf(text), around });
  }
  return rows;
}

const CODE = /(`+)(.+?)\1(?!`)/g;

/** The contents of every code span in `text`. */
const codeIn = (text: string): string[] =>
  [...text.matchAll(CODE)].map((found) => (found[2] ?? "").trim());

/** `text` with each code span's content replaced by as many letters, so punctuation inside one ends nothing. */
const withoutCode = (text: string): string =>
  text.replace(CODE, (span) => "x".repeat(span.length));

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

/** The value that `written` is in a machine file, which is YAML. */
function literalOf(written: string): DocumentedDefault {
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
  const rest = clause.replace(CODE, "").replace(/,|\/|\band\b/g, "");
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
  /^(?:default(?: value)?(?: ?(?:\/|and) ?\w+)?|when absent)$/i;

/** Whether a row's first cell holds names and nothing else. */
const isBareKey = (cells: string[]): boolean =>
  /^(?:\s*,|\s*\/|\s+and\b|\s)*$/.test((cells[0] ?? "").replace(CODE, ""));

/** The default the one row that names the setting states. */
function defaultIn({ header, cells }: Row, name: string): DocumentedDefault {
  const columns = header.flatMap((title, at) =>
    DEFAULT_COLUMN.test(title) ? [at] : [],
  );
  const [column] = columns;
  if (column === undefined || columns.length > 1)
    return ambiguous("its table has no single column for defaults");
  const names = codeIn(cells[0] ?? "");
  const cell = cells[column] ?? "";
  const stated = statedIn(cell, names.indexOf(name), names.length);
  const rest = withoutCode(cell).slice(firstClause(cell).length);
  if (stated.kind !== "literal") return stated;
  if (DEFAULT_AGAIN.test(rest))
    return ambiguous("it speaks of a default again after its first clause");
  return DEFAULT_TITLE.test(header[column] ?? "") && isBareKey(cells)
    ? stated
    : ambiguous("its column or its name has words that can limit the default");
}

const anyOf = (...words: string[]) => new RegExp(words.join("|"), "i");

/** Words of something that has no effect. They are many, since a missed one would turn an accurate entry into a contradiction. */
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

const DOES =
  "(?:turns|enables|disables|runs|starts|stops|limits|caps|bounds|sets|chooses|selects|decides|controls|allows|lets|makes|keeps|sends|adds|shows|writes|names|gives)";
/** What a setting does, by the words such a clause opens with. */
const DESCRIBES = new RegExp(
  String.raw`^(?:${IT} )?(?:how|whether|which|what|who|where|the (?:most|least|fewest|longest|shortest|largest|smallest)|${DOES})\b`,
  "i",
);
/** A clause that opens like one of those and denies it: "sets nothing". */
const DENIES = new RegExp(
  String.raw`^(?:${IT} )?${DOES} (?:\w+ly |almost )?(?:no|nothing|none)\b|\b(?:makes no difference|(?:changes|sets|controls|affects) nothing)\b`,
  "i",
);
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
    .replace(/[.!?]+$/, "")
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

/** Whether a clause says what the setting does. */
const describes = (clause: string): boolean =>
  DESCRIBES.test(clause) && !DENIES.test(clause);

/** Whether a statement names nothing that a later "it" could mean beside the setting: a default alone, or a word for retired. */
function keepsSubject(statement: string): boolean {
  const [clause, ...more] = clausesOf(statement);
  if (clause === undefined) return true;
  return more.length === 0 && ONLY_RETIRED.test(clause);
}

/** A clause on what a setting does, in the plainest form: "how often a review looks for work". */
const PLAIN_EFFECT = /^(?:how (?:often|long|many|much|old)|whether) [a-z ]+$/i;
/** A code span as `statementsOf` leaves it: nobody read what it holds. */
const CODE_SPAN = /x{3,}/;
/** Words that can limit, deny or date such a clause, or give a value in it. */
const QUALIFIES =
  /\b(?:but|which|that|without|unless|if|when|while|until|except|otherwise|instead|or|no|not|none|never|nothing|used|once|will|would|later|planned|reserved|yet|default|left|omitted|unset|absent|only|one|two|three|four|five|six|seven|eight|nine|ten|twelve|twenty|thirty|half|hourly|daily|weekly|nightly|\w*(?:second|minute|hour|day|week|month)s?|\w+ed|was|were|should|would|meant|formerly|previously|previous|former|earlier|before|rather|has to|is to|on top|addition|beyond|beside|lieu|old|older|new|newer|future|upcoming|releases?|versions?|usual|built|place|overrides?)\b/i;
/** A clause that says the setting is ignored, with nothing that limits it. */
const PLAIN_IGNORED = new RegExp(
  `^(?:and )?(?:${IT} )?(?:is |has )?(?:(?:still |now )?(?:read|accepted|parsed)(?: with any value| as an? [a-z]+)? (?:and|but) )?(?:ignored|no effect|unused|not used)$`,
  "i",
);

/**
 * Whether a statement is read in full: the default that opens the entry, or
 * one clause of two plain forms. Any other wording counts as unread, also
 * where its sense seems clear, since what is taken as read can turn an entry
 * into a contradiction.
 */
function isRead(statement: string, at: number): boolean {
  const read = at === 0 ? clausesOf(statement) : allClausesOf(statement);
  const [clause, ...more] = read;
  if (clause === undefined) return true;
  const isPlain =
    PLAIN_EFFECT.test(clause) &&
    !QUALIFIES.test(clause) &&
    !CODE_SPAN.test(clause);
  return more.length === 0 && (isPlain || PLAIN_IGNORED.test(clause));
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
  const text = cells
    .slice(1)
    .join(". ")
    .replace(CODE, (span, _ticks, code: string) =>
      code.trim() === name ? NAMED : "x".repeat(span.length),
    );
  return text.split(/(?<=[.!?])\s+|;\s*/).filter((said) => said !== "");
}

/** The titles of columns that add no condition or remark of their own. */
const PLAIN_TITLES = [
  /^(?:setting|key|field|option|name)s?$/i,
  DEFAULT_TITLE,
  /^(?:meaning|description|purpose|what it does)$/i,
];

/** What stands around the names in a row's first cell, and that column's title: the place for a remark such as "(retired)". */
const asideOf = ({ header, cells }: Row): string =>
  [header[0] ?? "", (cells[0] ?? "").replace(CODE, " ")].join(" ");

/** Whether a row has words on the setting only in its default and its meaning, under a heading and beside paragraphs that speak of nothing ignored or retired. */
const isPlainRow = ({ header, cells, around }: Row): boolean =>
  cells.length <= header.length &&
  header.every((title, at) => PLAIN_TITLES[at]?.test(title)) &&
  codeIn(cells[0] ?? "").length === 1 &&
  isBareKey(cells) &&
  !RETIRED.test(around) &&
  !WITHOUT_EFFECT.test(around);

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
  if (statements.some(states)) return "stated";
  const hints = [asideOf(row), ...statements].some(
    (said) =>
      RETIRED.test(said) || (WITHOUT_EFFECT.test(said) && !ofAnother(said)),
  );
  return hints ? "unclear" : "not-stated";
}

/** Whether the row says what the setting does. */
const effectIn = (row: Row, name: string): ReferenceEntry["effect"] =>
  statementsOf(row, name).some((said) => describes(clausesOf(said)[0] ?? ""))
    ? "stated"
    : "not-stated";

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
      effect: "not-stated",
      more: false,
    };
  const text = rows.map((one) => one.text).join("\n");
  return rows.length > 1
    ? {
        text,
        default: ambiguous(`${rows.length} rows name it`),
        ignored: "unclear",
        effect: "not-stated",
        more: true,
      }
    : {
        text,
        default: defaultIn(row, name),
        ignored: ignoredIn(row, name),
        effect: effectIn(row, name),
        more: !isPlainRow(row) || !statementsOf(row, name).every(isRead),
      };
}
