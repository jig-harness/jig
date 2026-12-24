// Scope: the one place that says a storage statement in PostgreSQL's words.
// Statements are written once, for SQLite. Most of them PostgreSQL takes as
// they are, with the functions of `functions.ts`. This file changes the rest:
// what PostgreSQL would refuse, and above all what it would silently answer
// otherwise.
import type { SQL } from "drizzle-orm/sql";
import { PgDialect } from "drizzle-orm/pg-core";
import { HubStorageError } from "../connection.ts";
import { migrations } from "../schema.ts";
import { DIFFERENCES } from "./differences.ts";

const dialect = new PgDialect();

const escaped = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

const patterns = DIFFERENCES.map(({ sqlite, postgres }) => ({
  pattern: new RegExp(
    escaped(sqlite).replaceAll("\\?", "(\\$\\d+)").replaceAll(/\s+/g, "\\s+"),
    "g",
  ),
  words: postgres,
}));

const TOKEN =
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\$\d+|[A-Za-z_][\w$]*|\d+(?:\.\d+)?|\|\||<>|[<>!=]=|\s+|[\s\S]/g;

/** How a parameter says its type. PostgreSQL would otherwise guess it, and
 * compare a number with a text as two texts. */
function typeOf(value: unknown): string {
  if (typeof value === "bigint") return "::bigint";
  if (typeof value === "number")
    return Number.isSafeInteger(value) ? "::bigint" : "::float8";
  if (typeof value === "string") return "::varchar";
  return value instanceof Uint8Array ? "::bytea" : "";
}

const ORDER_ENDS = new Set([
  "LIMIT",
  "OFFSET",
  "ROWS",
  "RANGE",
  "GROUPS",
  "UNION",
  "RETURNING",
]);

/** What a parenthesis does to the level of what follows. */
const DEPTH: Readonly<Record<string, number>> = { "(": 1, ")": -1 };

const JOIN_ENDS = new Set([
  "ON",
  "USING",
  ...ORDER_ENDS,
  "WHERE",
  "GROUP",
  "ORDER",
  "WINDOW",
  "JOIN",
  "CROSS",
  "LEFT",
  "INNER",
  "SET",
  ",",
  ")",
  "",
]);

/** A value from a stored document, which `COALESCE` can't mix with a plain one. */
const STORED =
  /^\s*(?:(?:NULLIF\s*\(\s*)?json_extract\s*\(|CASE\b[\s\S]*\bTHEN\s+json_extract\s*\()/i;

/** Whether the whole text is one value from a stored document. */
function isStoredValue(text: string): boolean {
  if (!/^json_extract\s*\(.*\)$/is.test(text)) return false;
  let depth = 0;
  // The call's own parenthesis is the last one to close.
  for (const letter of text.slice(text.indexOf("(") + 1, -1)) {
    if (letter === "(") depth++;
    if (letter === ")" && depth-- === 0) return false;
  }
  return true;
}

/** A document that the statement builds. */
const BUILT = /^\s*(?:json_group_array|hub_array|hub_object)\s*\(/i;

const COMPARISON = /^(?:[<>!=]=?|<>|IS|IN)$/;

/** What stands before a condition, and what can come after a whole one. */
const BEFORE_CONDITION = new Set(["AND", "OR", "NOT", "WHERE", "ON"]);
const AFTER_CONDITION = new Set([
  ...["AND", "OR", ")", "", "GROUP", "HAVING"],
  ...ORDER_ENDS,
  "ORDER",
]);

/** Functions whose arguments may have any type, and what makes one list of
 * them. The name of a member stays a text. */
const LISTS: Readonly<Record<string, string>> = {
  JSON_ARRAY: "hub_array",
  JSON_OBJECT: "hub_object",
  JSON_SET: "json_set",
  JSON_REPLACE: "json_replace",
  JSON_REMOVE: "json_remove",
};

/** Words that PostgreSQL has another word for. */
const WORDS: Readonly<Record<string, string>> = {
  // SQLite's LIKE takes no notice of the case of ASCII letters.
  LIKE: "ILIKE",
  // This one is a word of PostgreSQL's grammar.
  JSON: "hub_json",
  // PostgreSQL's sum of whole numbers is a decimal one.
  SUM: "hub_sum",
};

const BOOLEANS: Readonly<Record<string, string>> = { 0: "FALSE", 1: "TRUE" };

/** PostgreSQL has these, but answers with a decimal number. */
const REFUSED = new Set(["AVG", "ROUND"]);

/** A function that makes an array of a list, and the type of its members. */
type Members = readonly [name: string, type: string];
const TEXTS: Members = ["hub_texts", "text"];
const INTEGERS: Members = ["hub_integers", "bigint"];

let known: ReadonlyMap<string, Members> | undefined;

/** What makes an array for each column name that has one type in all tables. */
function columnTypes(): ReadonlyMap<string, Members> {
  if (known) return known;
  const types = new Map([["ROWID", new Set([INTEGERS])]]);
  const column = /\b(\w+) (TEXT|INTEGER|BIGINT)\b/g;
  for (const [, name = "", type] of migrations.join("\n").matchAll(column)) {
    const own = types.get(name.toUpperCase()) ?? new Set();
    types.set(name.toUpperCase(), own);
    own.add(type === "TEXT" ? TEXTS : INTEGERS);
  }
  known = new Map(
    [...types].flatMap(([name, own]) =>
      own.size === 1 ? [...own].map((only) => [name, only] as const) : [],
    ),
  );
  return known;
}

class Writer {
  readonly #tokens: readonly string[];
  readonly #types: readonly string[];
  #at = 0;
  #lastArguments = "";
  /** The next token is a value, also where a condition could stand. */
  #isValue = false;
  #betweens = 0;

  constructor(text: string, types: readonly string[]) {
    this.#tokens = text.match(TOKEN) ?? [];
    this.#types = types;
  }

  #word(at = this.#at): string {
    return (this.#tokens[at] ?? "").toUpperCase();
  }

  /** The position of the next token that isn't a space or a comment. */
  #next(at: number): number {
    let next = at + 1;
    while (/^(?:\s|--)/.test(this.#tokens[next] ?? "")) next++;
    return next;
  }

  /** Everything up to the end, or to the parenthesis that closes this level. */
  level(): string {
    let text = "";
    while (this.#at < this.#tokens.length && this.#word() !== ")")
      text += this.#token();
    return text;
  }

  #token(): string {
    const word = this.#word();
    const after = this.#word(this.#next(this.#at));
    if (word === "ORDER" && after === "BY") return this.#order();
    return (after === "(" ? this.#call(word) : undefined) ?? this.#plain(word);
  }

  /** A call, or a word that a list in parentheses follows. */
  #call(word: string): string | undefined {
    if (REFUSED.has(word))
      throw new HubStorageError(
        "invalid-input",
        `no PostgreSQL side for ${word}`,
      );
    switch (word) {
      case "CAST":
        return this.#cast();
      case "JSON_EXTRACT":
        return this.#wordOf();
      case "COALESCE":
      case "IFNULL":
        return this.#coalesce();
      case "IN":
        return this.#isRow() ? this.#rowIn() : this.#listIn();
      default: {
        const list = LISTS[word];
        return list && this.#list(list);
      }
    }
  }

  /** What to do at a word that isn't a call. Nothing means to take it as it
   * is. */
  readonly #rules: Readonly<Record<string, () => string | undefined>> = {
    BETWEEN: () => {
      this.#betweens++;
      return undefined;
    },
    AND: () => {
      this.#isValue = this.#betweens > 0;
      this.#betweens = Math.max(0, this.#betweens - 1);
      return undefined;
    },
    CROSS: () => this.#join(),
    JOIN: () => this.#join(),
    "+": () => this.#plus(),
    "(": () => this.#parentheses(),
    COLLATE: () => this.#collate(),
    IS: () => this.#is(),
    INDEXED: () => this.#indexed(),
    NOT: () => this.#indexed() ?? this.#listIn(),
  };

  #plain(word: string): string {
    const token = this.#tokens[this.#at] ?? "";
    const isCondition = this.#isCondition();
    if (/\S/.test(token)) this.#isValue = false;
    if (token.startsWith("$")) return this.#param(token, isCondition);
    const boolean = isCondition ? BOOLEANS[word] : undefined;
    const own = boolean ?? this.#rules[word]?.();
    if (boolean) this.#at++;
    return own ?? this.#same(token);
  }

  /** One token, under PostgreSQL's name for it. */
  #same(token: string): string {
    this.#at++;
    if (token.startsWith("'")) return `${token}::varchar`;
    // PostgreSQL would give a column that is named so in small letters.
    if (/^[a-z]\w*[A-Z]/.test(token)) return `"${token}"`;
    return WORDS[token.toUpperCase()] ?? token;
  }

  #parentheses(): string {
    this.#at++;
    const inside = this.level();
    this.#at++;
    return `(${inside})`;
  }

  /** SQLite takes a plus sign with no value before it as a wish not to use an
   * index. */
  #plus(): string | undefined {
    const isUnary =
      /^(?:AND|OR|NOT|WHERE|ON|SELECT|BY|WHEN|THEN|ELSE|[(,=<>]|[<>!=]=|<>)$/.test(
        this.#before(),
      );
    if (!isUnary) return undefined;
    this.#at++;
    return "";
  }

  /** The word before the token here. */
  #before(at = this.#at): string {
    return this.#word(this.#previous(at));
  }

  #previous(at: number): number {
    let before = at - 1;
    while (/^\s/.test(this.#tokens[before] ?? "")) before--;
    return before;
  }

  /** Whether the number here is a whole condition by itself. */
  #isCondition(from = this.#at, to = this.#next(this.#at)): boolean {
    if (this.#isValue) return false;
    // A condition may stand in parentheses of its own.
    while (this.#before(from) === "(" && this.#word(to) === ")") {
      from = this.#previous(from);
      to = this.#next(to);
    }
    const after = this.#word(to);
    const isOpened = this.#before(from) === "(";
    if (isOpened && (after === "AND" || after === "OR")) return true;
    const before = this.#before(isOpened ? this.#previous(from) : from);
    return BEFORE_CONDITION.has(before) && AFTER_CONDITION.has(after);
  }

  #param(token: string, isCondition: boolean): string {
    const at = this.#at++;
    const type = this.#types[Number(token.slice(1)) - 1] ?? "";
    if (isCondition) return `(${token}::bigint<>0)`;
    // SQLite takes a negative limit as none.
    if (this.#before(at) === "LIMIT") return `NULLIF(${token}::bigint,-1)`;
    // PostgreSQL takes the type of a NULL from what it stands beside.
    if (!type && this.#word(this.#next(at)) === "IS")
      return `${token}::varchar`;
    if (
      type === "::bigint" &&
      (this.#isAfterCall(at) || this.#isBeforeCall(at))
    )
      return `${token}::numeric`;
    return token + type;
  }

  /** Whether the value here is compared with the outcome of a call. That has
   * no index, and may come from a document: see `functions.ts` for the types. */
  #isAfterCall(at: number): boolean {
    let before = this.#previous(at);
    if (this.#word(before) === "NOT") before = this.#previous(before);
    // One of a list of values.
    while (/^(?:,|\$\d+)$/.test(this.#word(before)))
      before = this.#previous(before);
    if (this.#word(before) === "(" && this.#before(before) === "IN")
      before = this.#previous(before);
    return COMPARISON.test(this.#word(before)) && this.#before(before) === ")";
  }

  #isBeforeCall(at: number): boolean {
    let after = this.#next(at);
    if (!COMPARISON.test(this.#word(after))) return false;
    if (this.#word(this.#next(after)) === "NOT") after = this.#next(after);
    return this.#word(this.#next(after)) === "JSON_EXTRACT";
  }

  /** A value from a document that is compared with a word. No number, list or
   * object has the text of one, so the value's own text is enough. */
  #wordOf(): string | undefined {
    let at = this.#next(this.#next(this.#at));
    for (let depth = 1; depth; at = this.#next(at))
      depth += DEPTH[this.#word(at)] ?? 0;
    const word = this.#tokens[this.#next(at)] ?? "";
    if (
      this.#word(at) !== "=" ||
      !/^'(?!(?:true|false)')[a-z][a-z-]*'$/.test(word)
    )
      return undefined;
    return `hub_text(${this.#arguments().join(",")})`;
  }

  /** Whether a row of values stands before the token here, and no call. */
  #isRow(): boolean {
    let at = this.#previous(this.#at);
    if (this.#word(at) !== ")") return false;
    for (let depth = 1; depth; ) {
      at = this.#previous(at);
      if (this.#word(at) === ")") depth++;
      if (this.#word(at) === "(") depth--;
    }
    const before = this.#before(at);
    return before === "" || before === "(" || BEFORE_CONDITION.has(before);
  }

  /** A row compared with rows out of a document. Its other side is columns,
   * and all of them are text. */
  #rowIn(): string {
    this.#arguments();
    const inside = this.#lastArguments;
    const from = inside.search(/\bFROM\b/i);
    const chosen = inside
      .slice(0, from)
      .replaceAll(/\bjson_extract\([^()]*\)/g, "as_text($&)");
    return `IN (${chosen}${inside.slice(from)})`;
  }

  /** A value looked for in a list that is one document. As an array the server
   * knows how long it is, and an index of the column can answer. */
  #listIn(): string | undefined {
    const isNot = this.#word() === "NOT";
    let at = isNot ? this.#next(this.#at) : this.#at;
    for (const word of [
      "IN",
      "(",
      "SELECT",
      "VALUE",
      "FROM",
      "JSON_EACH",
      "(",
    ]) {
      if (this.#word(at) !== word) return undefined;
      at = this.#next(at);
    }
    const from = at;
    for (let depth = 1; depth; at = this.#next(at)) {
      depth += DEPTH[this.#word(at)] ?? 0;
      if (depth === 1 && this.#word(at) === ",") return undefined;
    }
    if (this.#word(at) !== ")") return undefined;
    const operand = this.#previous(this.#at);
    const make = this.#isGiven(operand)
      ? undefined
      : columnTypes().get(this.#word(operand));
    this.#at = from;
    const list = this.level();
    this.#at = at + 1;
    const [name, type] = make ?? ["hub_values", "jsonb"];
    // As a query of its own it is read once, and not for every row.
    return `${isNot ? "<> ALL" : "= ANY"}((SELECT ${name}(${list}))::${type}[])`;
  }

  /** Whether the statement itself gives this name to something. */
  #isGiven(at: number): boolean {
    return this.#tokens.some(
      (_token, other) =>
        this.#word(other) === "AS" &&
        this.#word(this.#next(other)) === this.#word(at),
    );
  }

  /** A call whose arguments are first turned into the text of a document. */
  #list(name: string): string {
    const [first, ...rest] = this.#arguments();
    if (name === "hub_array")
      return `hub_array(ARRAY[${[first, ...rest].map((value) => `json_quote(${value})`).join(",")}])`;
    if (name === "json_remove")
      return `json_remove(${first},ARRAY[${rest.join(",")}])`;
    const pairs = name === "hub_object" ? [first, ...rest] : rest;
    const values = pairs.map((value, at) =>
      at % 2 ? `json_quote(${value})` : `${value}::text`,
    );
    const list = `ARRAY[${values.join(",")}]`;
    return name === "hub_object"
      ? `hub_object(${list})`
      : `${name}(${first},${list})`;
  }

  /** SQLite takes any join with or without a condition. For PostgreSQL the
   * condition decides which one it is. */
  #join(): string {
    let at = this.#at;
    if (this.#word() === "CROSS") at = this.#next(at);
    this.#at = at + 1;
    at = this.#next(at);
    for (let depth = 0; depth || !JOIN_ENDS.has(this.#word(at)); ) {
      depth += DEPTH[this.#word(at)] ?? 0;
      at = this.#next(at);
    }
    return /^(?:ON|USING)$/.test(this.#word(at)) ? "JOIN" : "CROSS JOIN";
  }

  /** The arguments of the call that starts here. */
  #arguments(): string[] {
    this.#at = this.#next(this.#at) + 1;
    const found = [""];
    while (this.#word() !== ")")
      if (this.#word() === ",") {
        this.#at++;
        found.push("");
      } else found.push((found.pop() ?? "") + this.#token());
    this.#at++;
    this.#lastArguments = found.join(",");
    return found;
  }

  /** SQLite takes values of any types here, PostgreSQL those of one. */
  #coalesce(): string {
    const from = this.#at;
    let values = this.#arguments();
    // Something that is yes or no, and no when there is nothing.
    if (this.#isCondition(from, this.#next(this.#at - 1)))
      values = values.map((value) => BOOLEANS[value.trim()] ?? value);
    if (values.some((value) => BUILT.test(value)))
      values = values.map((value) =>
        value.replace(/^(\s*'.*')::varchar\s*$/, "$1::bpchar"),
      );
    else if (values.some((value) => STORED.test(value)))
      values = values.map((value) =>
        STORED.test(value) ? value : `to_jsonb(${value})`,
      );
    return `COALESCE(${values.join(",")})`;
  }

  /** The database sorts every text by its bytes, or the Hub refuses it. */
  #collate(): string | undefined {
    const name = this.#next(this.#at);
    if (this.#word(name) !== "BINARY") return undefined;
    this.#at = name + 1;
    return "";
  }

  /** SQLite's `IS` compares any two values. */
  #is(): string | undefined {
    let at = this.#next(this.#at);
    const isNot = this.#word(at) === "NOT";
    if (isNot) at = this.#next(at);
    if (["NULL", "DISTINCT", "JSON", "TRUE", "FALSE"].includes(this.#word(at)))
      return undefined;
    this.#at = at;
    this.#isValue = true;
    return isNot ? "IS DISTINCT FROM " : "IS NOT DISTINCT FROM ";
  }

  /** `INDEXED BY` a name, or `NOT INDEXED`: PostgreSQL chooses its indexes
   * itself. */
  #indexed(): string | undefined {
    const next = this.#next(this.#at);
    const last = this.#word(next) === "BY" ? this.#next(next) : next;
    if (last === next && this.#word(next) !== "INDEXED") return undefined;
    this.#at = last + 1;
    return "";
  }

  /** A cast to text or to a whole number, as `functions.ts` has it. */
  #cast(): string {
    this.#at = this.#next(this.#at) + 1;
    let value = "";
    while (this.#word() !== "AS") value += this.#token();
    const type = this.#next(this.#at);
    const name = { TEXT: "as_text", INTEGER: "as_integer", REAL: "as_real" }[
      this.#word(type)
    ];
    this.#at = this.#next(type) + 1;
    return `${name}(${value.trimEnd()})`;
  }

  #order(): string {
    this.#at = this.#next(this.#at) + 1;
    const keys = [""];
    while (
      this.#at < this.#tokens.length &&
      this.#word() !== ")" &&
      !ORDER_ENDS.has(this.#word())
    )
      if (this.#word() === ",") {
        this.#at++;
        keys.push("");
      } else keys.push((keys.pop() ?? "") + this.#token());
    return `ORDER BY ${keys.map(orderedBy).join(",")} `;
  }
}

/** One key of an order. SQLite puts NULL before every value and a number
 * before every text, PostgreSQL neither. */
function orderedBy(key: string): string {
  if (/\bNULLS (?:FIRST|LAST)\s*$/i.test(key)) return key;
  const [, value = "", way = ""] =
    /^\s*([\s\S]*?)\s*(?:\b(ASC|DESC)\s*)?$/i.exec(key) ?? [];
  const nulls = /DESC/i.test(way) ? "DESC NULLS LAST" : "NULLS FIRST";
  return isStoredValue(value)
    ? `hub_rank(${value}) ${nulls},hub_place(${value}) ${nulls}`
    : `${value} ${nulls}`;
}

/** The text of a statement with numbered parameters of these types. */
export function postgresText(text: string, types: readonly string[]): string {
  let own = text;
  for (const { pattern, words } of patterns)
    own = own.replace(pattern, (_all, ...found: unknown[]) => {
      let at = 0;
      return words.replaceAll("?", () => String(found[at++]));
    });
  const isTolerant = /^\s*INSERT\s+OR\s+IGNORE\b/i.test(own);
  if (isTolerant) own = own.replace(/\bOR\s+IGNORE\b/i, "");
  const translated = new Writer(own, types).level();
  return isTolerant ? `${translated} ON CONFLICT DO NOTHING` : translated;
}

/** The Hub has some thousand statements, and says each of them again and again.
 * A text that a statement builds of values is no reason to keep them all. */
const KEPT = 5_000;
const kept = new Map<string, string>();

/** A statement as PostgreSQL takes it. */
export function postgresStatement(query: SQL): {
  readonly text: string;
  readonly params: readonly unknown[];
} {
  const { sql, params } = dialect.sqlToQuery(query);
  const types = params.map(typeOf);
  const key = `${types.join()} ${sql}`;
  let text = kept.get(key);
  if (text === undefined) {
    text = postgresText(sql, types);
    if (kept.size >= KEPT) kept.clear();
    kept.set(key, text);
  }
  return { text, params };
}
