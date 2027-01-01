// Scope: format validation and schema-driven person-column discovery for topics,
// decisions, tasks and the shelf (#5702). Reads migration SQL from step 14
// onward directly, refuses any unparseable DDL statement, and requires every
// recorded column from step 14 onward to carry `/*P*/` or stand on
// `NON_PERSON_TOPIC_COLUMNS` below.
import { HubStorageError } from "./connection.ts";

export const TOPIC_PERSON_OBJECT_PREFIX = "topic-person:";

const PERSON_ID_RE = /^person:[0-9a-f]{32}$/;
const SESSION_ID_RE = /^session:[0-9a-f]{32}$/;
const SESSION_COLUMN_RE =
  /^(?:session(?:_id)?|reporter)$|(?:_session(?:_id)?|_reporter)$/;
const TABLE_CONSTRAINT_RE =
  /^(?:primary\s+key|unique|check|foreign\s+key|constraint)\b/i;
const COLUMN_CONSTRAINT_WORD_RE =
  /^(?:not|null|primary|unique|check|default|collate|references|generated|as)$/i;
const SQL_IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const TABLE_OPTION_RE = /^(?:without\s+rowid|strict)$/i;

/** Every unmarked column in a recorded step 14+ topic table that never names a
 * person or session. Any new recorded column added by a migration from step 14
 * onward must either carry `/*P*\/` or be explicitly listed here after review. */
const NON_PERSON_TOPIC_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  topic: [
    "p",
    "topic_id",
    "state",
    "chat",
    "audience_rev",
    "seq",
    "last_decision",
    "last_task",
    "text_rev",
    "text_digest",
    "changed_ms",
    "ends_ms",
  ],
  topic_member: ["p", "topic_id", "role"],
  topic_lead: [
    "p",
    "topic_id",
    "term",
    "key_digest",
    "seen_seq",
    "taken_ms",
    "ended_ms",
    "ended_why",
  ],
  ask: [
    "p",
    "ask_id",
    "topic_id",
    "kind",
    "number",
    "revision",
    "content_digest",
    "state",
    "policy",
    "recommended",
    "batch_id",
    "device",
    "stopped",
    "term",
    "answer_no",
    "asked_ms",
    "due_ms",
    "expires_ms",
    "closed_ms",
  ],
  ask_revision: [
    "p",
    "ask_id",
    "revision",
    "content_digest",
    "text_object",
    "asked_ms",
  ],
  ask_answer: [
    "p",
    "ask_id",
    "answer_no",
    "revision",
    "content_digest",
    "option_id",
    "how",
    "text_digest",
    "recorded_ms",
    "outcome",
    "checked_ms",
  ],
  ask_link: [
    "p",
    "topic_id",
    "ask_id",
    "relation",
    "peer_id",
    "option_id",
    "closes",
  ],
  ask_cause: [
    "p",
    "ask_id",
    "cause",
    "source",
    "cause_no",
    "applied_ms",
    "ended_ms",
  ],
  subject_link: [
    "p",
    "topic_id",
    "entry_id",
    "source_p",
    "item",
    "role",
    "ends_on",
  ],
  shelf_item: ["p", "shelf_id", "name_digest", "series_digest", "latest"],
  shelf_banned: ["p", "file_digest", "banned_ms"],
  shelf_version: [
    "p",
    "shelf_id",
    "version",
    "media",
    "manifest_digest",
    "still_digest",
    "bytes",
    "text_digest",
    "finding",
    "made_ms",
    "expires_ms",
    "removed_ms",
    "removed_why",
  ],
  topic_shelf: [
    "p",
    "topic_id",
    "shelf_id",
    "from_version",
    "pinned",
    "changed_ms",
  ],
  citation: ["p", "ask_id", "revision", "shelf_id", "version", "option_id"],
  entry_comment: [
    "p",
    "comment_id",
    "topic_id",
    "entry_id",
    "entry_version",
    "to_agent",
    "text_rev",
    "text_digest",
    "created_ms",
    "removed_ms",
  ],
  topics_used: ["singleton", "first_ms"],
};

const NON_PERSON_SETS = new Map<string, ReadonlySet<string>>(
  Object.entries(NON_PERSON_TOPIC_COLUMNS).map(([table, cols]) => [
    table,
    new Set(cols),
  ]),
);

export type OpaquePersonKind = "person" | "session";
export type TopicPersonGuard = ReadonlyMap<
  string,
  ReadonlyMap<string, OpaquePersonKind>
>;

interface ParsedTopicColumn {
  readonly name: string;
  readonly type: string;
  readonly markedPerson: boolean;
  readonly hasNonNullDefault: boolean;
  readonly referencedTable: string | undefined;
}

interface ParsedSchema {
  readonly tables: Map<string, ParsedTopicColumn[]>;
  readonly errors: string[];
}

export interface TopicPersonColumnRef {
  readonly table: string;
  readonly column: string;
}

export const isTopicPersonId = (value: unknown): value is string =>
  typeof value === "string" && PERSON_ID_RE.test(value);

export const isTopicSessionId = (value: unknown): value is string =>
  typeof value === "string" && SESSION_ID_RE.test(value);

export function topicPersonId(value: string): string {
  if (!isTopicPersonId(value)) {
    throw new HubStorageError(
      "invalid-input",
      "expected an opaque topic person number",
    );
  }
  return value;
}

export const topicPersonObject = (personNumber: string): string =>
  `${TOPIC_PERSON_OBJECT_PREFIX}${topicPersonId(personNumber)}`;

function randomHex16(random: (size: number) => Uint8Array): string {
  const bytes = random(16);
  if (bytes.byteLength !== 16) {
    throw new HubStorageError("storage-error", "expected 16 random bytes");
  }
  return Buffer.from(bytes).toString("hex");
}

export const generateTopicPersonId = (
  random: (size: number) => Uint8Array,
): string => `person:${randomHex16(random)}`;

export const generateTopicSessionId = (
  random: (size: number) => Uint8Array,
): string => `session:${randomHex16(random)}`;

function scanQuoted(
  text: string,
  start: number,
  quote: "'" | '"',
): { readonly next: number; readonly closed: boolean } {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === quote) {
      if (text[i + 1] === quote) {
        i += 2;
        continue;
      }
      return { next: i + 1, closed: true };
    }
    i += 1;
  }
  return { next: text.length, closed: false };
}

function scanBlockComment(
  text: string,
  start: number,
): { readonly next: number; readonly closed: boolean } {
  const end = text.indexOf("*/", start + 2);
  return end === -1
    ? { next: text.length, closed: false }
    : { next: end + 2, closed: true };
}

function scanLineComment(text: string, start: number): number {
  const end = text.indexOf("\n", start + 2);
  return end === -1 ? text.length : end;
}

function skipLiteralOrBlock(
  text: string,
  index: number,
): { readonly next: number; readonly closed: boolean } | undefined {
  const ch = text[index];
  if (ch === "'" || ch === '"') return scanQuoted(text, index, ch);
  if (ch === "/" && text[index + 1] === "*")
    return scanBlockComment(text, index);
  return undefined;
}

function stripLineComments(sqlText: string, errors: string[]): string {
  const parts: string[] = [];
  let i = 0;
  while (i < sqlText.length) {
    const skipped = skipLiteralOrBlock(sqlText, i);
    if (skipped !== undefined) {
      if (!skipped.closed) errors.push("unclosed SQL literal or block comment");
      parts.push(sqlText.slice(i, skipped.next));
      i = skipped.next;
    } else if (sqlText.startsWith("--", i)) {
      i = scanLineComment(sqlText, i);
    } else {
      parts.push(sqlText[i] ?? "");
      i += 1;
    }
  }
  return parts.join("");
}

function updateParenDepth(ch: string, depth: number, errors: string[]): number {
  if (ch === "(") return depth + 1;
  if (ch !== ")") return depth;
  if (depth === 0) {
    errors.push("unmatched closing parenthesis in SQL");
    return 0;
  }
  return depth - 1;
}

function splitTopLevel(
  text: string,
  delimiter: ";" | ",",
  errors: string[],
): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const skipped = skipLiteralOrBlock(text, i);
    if (skipped !== undefined) {
      if (!skipped.closed) errors.push("unclosed SQL literal or block comment");
      i = skipped.next;
      continue;
    }
    const ch = text[i] ?? "";
    if (ch === delimiter && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    } else {
      depth = updateParenDepth(ch, depth, errors);
    }
    i += 1;
  }
  if (depth !== 0) errors.push("unclosed parenthesis in SQL");
  parts.push(text.slice(start));
  return parts;
}

function unquoteIdent(raw: string): string {
  const trimmed = raw.trim();
  const isQuoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`"));
  return (isQuoted ? trimmed.slice(1, -1) : trimmed).toLowerCase();
}

function hasNonNullDefault(cleaned: string): boolean {
  const match = /\bDEFAULT\s+([^\s,)]+)/i.exec(cleaned);
  return match !== null && (match[1] ?? "").toUpperCase() !== "NULL";
}

function referencedTableOf(cleaned: string): string | undefined {
  const match = /\bREFERENCES\s+("?[A-Za-z_][A-Za-z0-9_]*"?)/i.exec(cleaned);
  return match?.[1] ? unquoteIdent(match[1]) : undefined;
}

function columnTypeOf(
  rest: string,
  table: string,
  name: string,
  raw: string,
  errors: string[],
): string {
  const typeMatch = /^([A-Za-z]+)/.exec(rest);
  if (typeMatch?.[1]) {
    return COLUMN_CONSTRAINT_WORD_RE.test(typeMatch[1])
      ? ""
      : typeMatch[1].toUpperCase();
  }
  if (rest.length > 0) {
    errors.push(`${table}.${name}: unparseable column type in: ${raw}`);
  }
  return "";
}

function parseColumnDefinition(
  raw: string,
  table: string,
  errors: string[],
): ParsedTopicColumn | "constraint" | undefined {
  const trimmed = raw.trim();
  const markedPerson = /\/\*\s*P\s*\*\//.test(trimmed);
  const cleaned = trimmed.replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  if (!cleaned) {
    errors.push(`${table}: empty or comment-only column clause`);
    return undefined;
  }
  if (TABLE_CONSTRAINT_RE.test(cleaned)) {
    if (markedPerson) {
      errors.push(`${table}: table constraint carries unexpected /*P*/ marker`);
    }
    return "constraint";
  }
  const header = /^("?[A-Za-z_][A-Za-z0-9_]*"?)(?:\s+([\s\S]*))?$/.exec(
    cleaned,
  );
  if (!header?.[1]) {
    errors.push(`${table}: unparseable column definition: ${trimmed}`);
    return undefined;
  }
  const name = unquoteIdent(header[1]);
  const type = columnTypeOf(
    (header[2] ?? "").trim(),
    table,
    name,
    trimmed,
    errors,
  );
  return {
    name,
    type,
    markedPerson,
    hasNonNullDefault: hasNonNullDefault(cleaned),
    referencedTable: referencedTableOf(cleaned),
  };
}

function rejectSchemaPrefix(
  schema: string | undefined,
  rawTable: string,
  table: string,
  errors: string[],
): void {
  if (schema) {
    errors.push(
      `${table}: schema-qualified table name "${schema}.${rawTable}" is not allowed in migrations`,
    );
  }
}

function checkTableOptions(
  rawOptions: string,
  table: string,
  errors: string[],
): void {
  const trimmed = rawOptions.trim();
  if (!trimmed) return;
  for (const part of trimmed.split(",")) {
    const option = part.trim();
    if (!option || !TABLE_OPTION_RE.test(option)) {
      errors.push(`${table}: unsupported CREATE TABLE option "${trimmed}"`);
      return;
    }
  }
}

function parseCreateTable(
  statement: string,
  tables: Map<string, ParsedTopicColumn[]>,
  errors: string[],
): boolean {
  if (!/^CREATE\s+TABLE\b/i.test(statement)) return false;
  const match =
    /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:("?[A-Za-z_][A-Za-z0-9_]*"?)\.)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s*\(([\s\S]*)\)([\s\S]*)$/i.exec(
      statement,
    );
  if (!match?.[2]) {
    errors.push(`unparseable CREATE TABLE statement: ${statement}`);
    return true;
  }
  const table = unquoteIdent(match[2]);
  rejectSchemaPrefix(match[1], match[2], table, errors);
  if (tables.has(table)) {
    // With IF NOT EXISTS the database keeps the first table and says nothing,
    // so the guard must not follow the second text.
    errors.push(
      `${table}: a step 14+ migration defines this table a second time; change it with ALTER TABLE`,
    );
    return true;
  }
  checkTableOptions(match[4] ?? "", table, errors);
  const cols: ParsedTopicColumn[] = [];
  for (const clause of splitTopLevel(match[3] ?? "", ",", errors)) {
    const parsed = parseColumnDefinition(clause, table, errors);
    if (parsed && parsed !== "constraint") cols.push(parsed);
  }
  tables.set(table, cols);
  return true;
}

function parseCreateIndex(statement: string, errors: string[]): boolean {
  if (!/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(statement)) return false;
  const match =
    /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s+ON\s+("?[A-Za-z_][A-Za-z0-9_]*"?)\s*\([\s\S]+\)(?:\s+WHERE\s+[\s\S]+)?$/i.exec(
      statement,
    );
  if (!match) errors.push(`unparseable CREATE INDEX statement: ${statement}`);
  return true;
}

function parseAlterAddColumn(
  statement: string,
  tables: Map<string, ParsedTopicColumn[]>,
  errors: string[],
): boolean {
  const match =
    /^ALTER\s+TABLE\s+(?:("?[A-Za-z_][A-Za-z0-9_]*"?)\.)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s+ADD\s+(?:COLUMN\s+)?([\s\S]+)$/i.exec(
      statement,
    );
  if (!match?.[2] || !match[3]) return false;
  const table = unquoteIdent(match[2]);
  rejectSchemaPrefix(match[1], match[2], table, errors);
  const parsed = parseColumnDefinition(match[3], table, errors);
  if (parsed === "constraint") {
    errors.push(`${table}: unexpected constraint in ALTER TABLE ADD COLUMN`);
    return true;
  }
  if (parsed) {
    const existing = tables.get(table) ?? [];
    existing.push(parsed);
    tables.set(table, existing);
  }
  return true;
}

function parseAlterRenameColumn(
  statement: string,
  tables: Map<string, ParsedTopicColumn[]>,
  errors: string[],
): boolean {
  const match =
    /^ALTER\s+TABLE\s+(?:("?[A-Za-z_][A-Za-z0-9_]*"?)\.)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s+RENAME\s+(?:COLUMN\s+)?("?[A-Za-z_][A-Za-z0-9_]*"?)\s+TO\s+("?[A-Za-z_][A-Za-z0-9_]*"?)$/i.exec(
      statement,
    );
  if (!match?.[2] || !match[3] || !match[4]) return false;
  const table = unquoteIdent(match[2]);
  rejectSchemaPrefix(match[1], match[2], table, errors);
  const fromName = unquoteIdent(match[3]);
  const toName = unquoteIdent(match[4]);
  const existing = tables.get(table) ?? [];
  const idx = existing.findIndex((col) => col.name === fromName);
  const prev = idx >= 0 ? existing[idx] : undefined;
  if (prev) {
    existing[idx] = { ...prev, name: toName };
  } else {
    existing.push({
      name: toName,
      type: "TEXT",
      markedPerson: false,
      hasNonNullDefault: false,
      referencedTable: undefined,
    });
  }
  tables.set(table, existing);
  return true;
}

function parseAlterTable(
  statement: string,
  tables: Map<string, ParsedTopicColumn[]>,
  errors: string[],
): boolean {
  if (!/^ALTER\s+TABLE\b/i.test(statement)) return false;
  if (
    !parseAlterAddColumn(statement, tables, errors) &&
    !parseAlterRenameColumn(statement, tables, errors)
  ) {
    errors.push(`unparseable ALTER TABLE statement: ${statement}`);
  }
  return true;
}

function parseTopicSchema(topicMigrations: readonly string[]): ParsedSchema {
  const tables = new Map<string, ParsedTopicColumn[]>();
  const errors: string[] = [];
  for (const stepSql of topicMigrations) {
    const withoutLines = stripLineComments(stepSql, errors);
    for (const raw of splitTopLevel(withoutLines, ";", errors)) {
      const stmt = raw.trim();
      if (!stmt) continue;
      if (
        !parseCreateTable(stmt, tables, errors) &&
        !parseCreateIndex(stmt, errors) &&
        !parseAlterTable(stmt, tables, errors)
      ) {
        errors.push(
          `unrecognized DDL statement in step 14+ migration: ${stmt} — packages/hub/src/storage/topic-person-schema.ts only parses CREATE TABLE, CREATE INDEX, and ALTER TABLE ADD/RENAME COLUMN; if this migration intentionally uses another statement (such as UPDATE or DROP INDEX) after checking it writes no person identifier, teach parseTopicSchema in packages/hub/src/storage/topic-person-schema.ts to recognize it explicitly`,
        );
      }
    }
  }
  return { tables, errors };
}

function requireParsedTopicSchema(
  topicMigrations: readonly string[],
): Map<string, ParsedTopicColumn[]> {
  const parsed = parseTopicSchema(topicMigrations);
  if (parsed.errors.length > 0) {
    throw new HubStorageError(
      "invalid-database",
      `cannot parse topic schema migrations: ${parsed.errors.join("; ")}`,
    );
  }
  return parsed.tables;
}

function opaqueKindOf(columnName: string): OpaquePersonKind {
  return SESSION_COLUMN_RE.test(columnName) ? "session" : "person";
}

/** Build the runtime person/session guard directly from migration SQL and the
 * list of recorded tables. Throws if any statement cannot be parsed. */
export function topicPersonGuardFromMigrations(
  topicMigrations: readonly string[],
  recordedTables: readonly string[],
): TopicPersonGuard {
  const recorded = new Set(recordedTables);
  const guard = new Map<string, Map<string, OpaquePersonKind>>();
  for (const [table, columns] of requireParsedTopicSchema(topicMigrations)) {
    if (!recorded.has(table)) continue;
    const cols = new Map<string, OpaquePersonKind>();
    for (const col of columns) {
      if (col.markedPerson) cols.set(col.name, opaqueKindOf(col.name));
    }
    if (cols.size > 0) guard.set(table, cols);
  }
  return guard;
}

/** Every `(table, column)` pair in schema 14+ marked as a person column,
 * derived directly from the migration SQL without a hand-maintained list. */
export function topicPersonReferenceColumns(
  topicMigrations: readonly string[],
): readonly TopicPersonColumnRef[] {
  const refs: TopicPersonColumnRef[] = [];
  for (const [table, columns] of requireParsedTopicSchema(topicMigrations)) {
    if (!SQL_IDENT_RE.test(table)) continue;
    for (const col of columns) {
      if (!col.markedPerson || SESSION_COLUMN_RE.test(col.name)) continue;
      if (SQL_IDENT_RE.test(col.name)) refs.push({ table, column: col.name });
    }
  }
  return refs;
}

function auditMarkedColumn(
  table: string,
  column: ParsedTopicColumn,
  topicTableNames: ReadonlySet<string>,
  problems: string[],
): void {
  if (column.type !== "TEXT") {
    problems.push(`${table}.${column.name}: /*P*/ column must be TEXT`);
  }
  if (column.hasNonNullDefault) {
    problems.push(
      `${table}.${column.name}: /*P*/ column must not carry a non-null DEFAULT`,
    );
  }
  if (column.referencedTable && !topicTableNames.has(column.referencedTable)) {
    problems.push(
      `${table}.${column.name}: /*P*/ column must not reference non-topic table ${column.referencedTable}`,
    );
  }
  if (NON_PERSON_SETS.get(table)?.has(column.name)) {
    problems.push(
      `${table}.${column.name}: marked /*P*/ and also listed in NON_PERSON_TOPIC_COLUMNS; remove it from NON_PERSON_TOPIC_COLUMNS`,
    );
  }
}

function auditSingleColumn(
  table: string,
  column: ParsedTopicColumn,
  topicTableNames: ReadonlySet<string>,
  problems: string[],
): void {
  if (!column.type) {
    problems.push(`${table}.${column.name}: column definition has no SQL type`);
  }
  if (column.markedPerson) {
    auditMarkedColumn(table, column, topicTableNames, problems);
  } else if (!NON_PERSON_SETS.get(table)?.has(column.name)) {
    problems.push(
      `${table}.${column.name}: recorded column in step 14+ migration is neither marked /*P*/ nor listed in NON_PERSON_TOPIC_COLUMNS (packages/hub/src/storage/topic-person-schema.ts); mark it /*P*/ if it identifies a person or session, or add "${column.name}" to NON_PERSON_TOPIC_COLUMNS.${table} if it never names a person`,
    );
  }
}

function auditLiveDatabaseColumns(
  parsed: ReadonlyMap<string, readonly ParsedTopicColumn[]>,
  recorded: ReadonlySet<string>,
  liveColumnsOf: (table: string) => readonly string[],
  problems: string[],
): void {
  for (const [table, columns] of parsed) {
    if (!recorded.has(table)) continue;
    const known = new Set(columns.map((c) => c.name));
    for (const colName of liveColumnsOf(table)) {
      if (!known.has(colName.toLowerCase())) {
        problems.push(
          `${table}.${colName}: present in live schema but absent from parsed topic migrations`,
        );
      }
    }
  }
}

/** Schema-driven check that inspects every statement and every column of every
 * recorded table touched from step 14 onward: every column must carry `/*P*\/`
 * or stand in `NON_PERSON_TOPIC_COLUMNS`, and any unparseable statement is an
 * error. */
export function auditTopicPersonSchema(
  topicMigrations: readonly string[],
  recordedTables: readonly string[],
  liveColumnsOf?: (table: string) => readonly string[],
): readonly string[] {
  const recorded = new Set(recordedTables);
  const { tables, errors } = parseTopicSchema(topicMigrations);
  const topicTableNames = new Set(tables.keys());
  const problems = [...errors];

  for (const [table, columns] of tables) {
    if (!recorded.has(table)) continue;
    for (const column of columns) {
      auditSingleColumn(table, column, topicTableNames, problems);
    }
  }
  if (liveColumnsOf) {
    auditLiveDatabaseColumns(tables, recorded, liveColumnsOf, problems);
  }
  return problems;
}
