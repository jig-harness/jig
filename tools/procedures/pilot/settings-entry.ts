/**
 * What a configuration reference says of one setting: the table row as it is
 * written, the default the row states, and whether it says that the setting
 * is ignored.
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
  /** Whether the text says the setting itself is ignored. `unclear` when it speaks of ignoring something else, or under a condition. */
  ignored: "stated" | "not-stated" | "unclear";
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

/** The default the one row that names the setting states. */
function defaultIn({ header, cells }: Row, name: string): DocumentedDefault {
  const columns = header.flatMap((title, at) =>
    DEFAULT_COLUMN.test(title) ? [at] : [],
  );
  const [column] = columns;
  if (column === undefined || columns.length > 1)
    return ambiguous("its table has no single column for defaults");
  const names = codeIn(cells[0] ?? "");
  return statedIn(cells[column] ?? "", names.indexOf(name), names.length);
}

const IGNORING =
  /\bignor(?:e|es|ed|ing)\b|\bno effect\b|\bunused\b|\bnot used\b/i;
/** A whole clause that says it of the setting: "and ignored", "it has no effect", "accepted with any value and ignored". */
const STATES_IGNORED =
  /^(?:and |but )?(?:(?:it|this|the (?:setting|option|value)) )?(?:is |has )?(?:still |now )?(?:(?:read|accepted|parsed|taken)\b.* (?:and|but) )?(?:then )?(?:ignored|no effect|unused|not used)$/i;
const CONDITION =
  /^(?:if|when|where|while|until|unless|under|with|without|for|on|in|outside|after|before|once|only)\b/i;

/** Whether one sentence says, under no condition, that the setting is ignored. */
function statesIgnored(sentence: string): boolean {
  const clauses = sentence
    .replace(/[.!?]$/, "")
    .split(/[,;:]\s+/)
    .map((clause) => clause.trim());
  return (
    clauses.some((clause) => STATES_IGNORED.test(clause)) &&
    !clauses.some((clause) => CONDITION.test(clause))
  );
}

/** Whether the row says that the setting it names is ignored. */
function ignoredIn({ cells }: Row): ReferenceEntry["ignored"] {
  const [name = "", ...said] = cells;
  const text = withoutCode(said.join(". "));
  if (!IGNORING.test(text)) return "not-stated";
  const alone = codeIn(name).length === 1;
  const sentences = text.split(/(?<=[.!?])\s+/);
  return alone && sentences.some(statesIgnored) ? "stated" : "unclear";
}

/** What the tables of `reference` say of the setting they name `name`. */
export function readEntry(reference: string, name: string): ReferenceEntry {
  const rows = rowsOf(reference).filter(({ cells }) =>
    codeIn(cells[0] ?? "").includes(name),
  );
  const [row] = rows;
  if (row === undefined)
    return { text: null, default: { kind: "missing" }, ignored: "not-stated" };
  const text = rows.map((one) => one.text).join("\n");
  return rows.length > 1
    ? {
        text,
        default: ambiguous(`${rows.length} rows name it`),
        ignored: "unclear",
      }
    : { text, default: defaultIn(row, name), ignored: ignoredIn(row) };
}
