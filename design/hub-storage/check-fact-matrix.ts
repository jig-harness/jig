// Keep fact-matrix.md from drifting: each storage location names a column
// of the loaded schema, each wire location resolves in its JSON Schema and
// comes from its producer's schema, each producer is a registered operation
// or the hub, each fact appears once per table, and each row ends in one of
// the closed decisions with a location only where something is kept.
import type { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isRecord } from "../../lib/record.ts";

const COLUMNS = [
  "Fact",
  "Producer",
  "Identity; revision",
  "Source time; observed time",
  "Access; retention",
  "Gap shown as",
  "Location",
  "Decision",
];
const DECISIONS = ["Stored", "Local", "Deferred", "Unsupported"] as const;
type Decision = (typeof DECISIONS)[number];

/** The registry and schema directory for the tree being checked. */
export interface FactMatrixContext {
  readonly registry: { operations: readonly { opId: string }[] };
  readonly schemasDir: string;
}

/** The selected root's registry and schemas, never this checkout's. */
export function factMatrixContext(
  root = resolve(import.meta.dir, "..", ".."),
): FactMatrixContext {
  const schemasDir = join(root, "design", "hub-protocol", "schemas");
  const raw: unknown = JSON.parse(
    readFileSync(join(schemasDir, "registry.json"), "utf8"),
  );
  assert(
    isRecord(raw) && Array.isArray(raw.operations),
    "registry.json is not an operation registry",
  );
  return {
    registry: {
      operations: raw.operations.filter(isRecord) as { opId: string }[],
    },
    schemasDir,
  };
}

/** Schema definitions loaded from one selected root, per invocation. */
class SchemaSource {
  readonly #loaded = new Map<string, Record<string, unknown>>();
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }

  schemaFile(file: string): Record<string, unknown> {
    const cached = this.#loaded.get(file);
    if (cached) return cached;
    const doc: unknown = JSON.parse(
      readFileSync(join(this.#dir, file), "utf8"),
    );
    assert(isRecord(doc), `${file}: not a schema`);
    this.#loaded.set(file, doc);
    return doc;
  }

  definition(file: string, name: string): Node {
    const defs = this.schemaFile(file).$defs;
    return { node: isRecord(defs) ? defs[name] : undefined, file };
  }

  /** Follow `$ref` and collect the alternatives a value may take. */
  variants({ node, file }: Node): Node[] {
    if (!isRecord(node)) return [];
    if (typeof node.$ref === "string") {
      const [target = "", pointer = ""] = node.$ref.split("#");
      return this.variants(
        this.definition(target || file, pointer.replace("/$defs/", "")),
      );
    }
    const nested = ["oneOf", "anyOf", "allOf"].flatMap((key) => {
      const list = node[key];
      return Array.isArray(list)
        ? list.flatMap((item) => this.variants({ node: item, file }))
        : [];
    });
    return [{ node, file }, ...nested];
  }

  /** Resolve `definition.property.list[].property` inside one schema file. */
  resolves(file: string, path: string): boolean {
    const [root = "", ...steps] = path.split(".");
    let current = [this.definition(file, root)].filter(
      (n) => n.node !== undefined,
    );
    for (const step of steps) {
      const list = step.endsWith("[]");
      const key = list ? step.slice(0, -2) : step;
      current = current
        .flatMap((v) => this.variants(v))
        .flatMap(({ node, file: from }) => {
          const props = isRecord(node) ? node.properties : undefined;
          const value = isRecord(props) ? props[key] : undefined;
          return value === undefined ? [] : [{ node: value, file: from }];
        });
      if (list)
        current = current
          .flatMap((v) => this.variants(v))
          .flatMap(({ node, file: from }) =>
            isRecord(node) && node.items !== undefined
              ? [{ node: node.items, file: from }]
              : [],
          );
      if (current.length === 0) return false;
    }
    return current.length > 0;
  }

  /** Every `file#definition` a schema reference reaches through `$ref`. */
  reachable(ref: string, into = new Set<string>()): Set<string> {
    const [file = "", pointer = ""] = ref.split("#");
    const name = pointer.replace("/$defs/", "");
    const key = `${file}#${name}`;
    if (into.has(key)) return into;
    into.add(key);
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (isRecord(node))
        for (const [k, v] of Object.entries(node))
          if (k === "$ref" && typeof v === "string") {
            const [target = "", frag = ""] = v.split("#");
            this.reachable(`${target || file}#${frag}`, into);
          } else walk(v);
    };
    walk(this.definition(file, name).node);
    return into;
  }

  /** The definitions each cited operation's request or reply can carry. */
  carried(ops: string[], registry: FactMatrixContext["registry"]): Set<string> {
    const all = new Set<string>();
    for (const op of registry.operations.filter((o) => ops.includes(o.opId)))
      for (const ref of [
        (op as { requestSchemaRef?: string }).requestSchemaRef,
        (op as { replySchemaRef?: string }).replySchemaRef,
      ])
        if (ref) this.reachable(ref, all);
    return all;
  }
}

interface Node {
  node: unknown;
  file: string;
}

const cells = (line: string) =>
  line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
const ticked = (cell: string) =>
  [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");

interface Legends {
  access: Set<string>;
  retention: Set<string>;
}

interface FactRow {
  table: number;
  cells: string[];
}

/** Group consecutive table lines into tables of cells, separators dropped. */
function blocks(text: string): string[][][] {
  const found: string[][][] = [];
  let open = false;
  for (const line of text.split("\n")) {
    const inside = line.startsWith("|");
    if (inside && !open) found.push([]);
    open = inside;
    const row = inside ? cells(line) : [];
    if (inside && !row.every((cell) => /^-+$/.test(cell)))
      found.at(-1)?.push(row);
  }
  return found;
}

/** Add a legend table's codes to the access or retention legend it heads. */
function addLegend(codes: Legends, heading: string, body: string[][]): void {
  const legend =
    heading === "Access rule"
      ? codes.access
      : /^Retention rule(?: \(\[[^\]]+\]\([^)]+\)\))?$/.test(heading)
        ? codes.retention
        : undefined;
  assert(legend, `unexpected legend table ${heading}`);
  for (const row of body)
    for (const code of ticked(row[0] ?? "")) legend.add(code);
}

/** Split the document into legend codes and fact rows, numbering each table. */
function tables(text: string): { codes: Legends; rows: FactRow[] } {
  const codes: Legends = { access: new Set(), retention: new Set() };
  const rows: FactRow[] = [];
  blocks(text).forEach(([header = [], ...body], table) => {
    // Legend tables define the access and retention codes rows may cite.
    if (header[0] === "Code") {
      addLegend(codes, header[1] ?? "", body);
      return;
    }
    assert.deepEqual(
      header,
      COLUMNS,
      `unexpected fact table header ${header.join(" | ")}`,
    );
    for (const row of body) rows.push({ table, cells: row });
  });
  return { codes, rows };
}

/** Fail unless the storage table has the named column. */
function checkColumn(
  db: Database,
  fact: string,
  token: string,
  table: string,
  column: string,
): void {
  const names = db.query(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[];
  assert(
    names.some((c) => c.name === column),
    `${fact}: no column ${token}`,
  );
}

/**
 * Fail unless the wire path resolves and sits under a definition one of the
 * cited operations carries, in the schema file a single producer pins; a row
 * naming the hub may also cite hub-read replies.
 */
function checkWire(
  fact: string,
  token: string,
  file: string,
  path: string,
  ops: string[],
  pinned: string | undefined,
  source: SchemaSource,
  context: FactMatrixContext,
): void {
  const [root = ""] = path.split(".");
  assert(
    (pinned === undefined || pinned === file) &&
      (ops.length === 0 ||
        source.carried(ops, context.registry).has(`${file}#${root}`)),
    `${fact}: ${token} is not carried by ${ops.join(", ")}`,
  );
  assert(source.resolves(file, path), `${fact}: no wire field ${token}`);
}

/**
 * Count the storage columns a location cell names; fail on any unknown, and
 * on a wire path outside the schema file its producer pins.
 */
function checkLocation(
  db: Database,
  fact: string,
  location: string,
  ops: string[],
  pinned: string | undefined,
  source: SchemaSource,
  context: FactMatrixContext,
): number {
  let storage = 0;
  for (const token of ticked(location)) {
    const column = /^([a-z_]+)\.([a-z_]+)$/.exec(token);
    const wire = /^([a-z]+\.schema\.json)#([A-Za-z.[\]]+)$/.exec(token);
    assert(column || wire, `${fact}: unrecognized location ${token}`);
    if (column) {
      checkColumn(db, fact, token, column[1] ?? "", column[2] ?? "");
      storage += 1;
    }
    if (wire)
      checkWire(
        fact,
        token,
        wire[1] ?? "",
        wire[2] ?? "",
        ops,
        pinned,
        source,
        context,
      );
  }
  return storage;
}

/**
 * Check the producer names registered operations or the hub. Returns the
 * schema file its wire paths must come from when one operation family
 * produces the fact; a row naming the hub or several families may cite any.
 */
function schemaFileOf(op: {
  requestSchemaRef?: string;
  replySchemaRef?: string;
}): string | undefined {
  for (const ref of [op.requestSchemaRef, op.replySchemaRef])
    if (ref) return ref.split("#")[0];
  return undefined;
}

function checkProducer(
  fact: string,
  producer: string,
  context: FactMatrixContext,
): { ops: string[]; hub: boolean; pinned: string | undefined } {
  const operations = new Map(
    context.registry.operations.map((op) => [op.opId, op]),
  );
  const fileOf = (op: string) =>
    schemaFileOf(
      operations.get(op) as {
        requestSchemaRef?: string;
        replySchemaRef?: string;
      },
    );
  const ops = producer.match(/OP-[A-Z]+-\d+/g) ?? [];
  for (const op of ops)
    assert(operations.has(op), `${fact}: unknown producer ${op}`);
  const hub = /\bhub\b/i.test(producer);
  assert(ops.length > 0 || hub || producer === "None", `${fact}: no producer`);
  // One operation family pins its wire paths to its own schema file; a row
  // naming the hub or several families may cite any schema it reaches.
  const files = new Set(ops.map(fileOf));
  const pinned =
    !hub && files.size === 1 && !files.has(undefined)
      ? [...files][0]
      : undefined;
  return { ops, hub, pinned };
}

/** A kept fact names where; a deferred or unsupported one says None. */
function checkDecision(
  fact: string,
  kind: Decision,
  location: string,
  storage: number,
) {
  const none = location === "None";
  if (kind === "Deferred" || kind === "Unsupported")
    assert(none, `${fact}: ${kind} needs the location None`);
  else
    assert(
      !none && ticked(location).length > 0,
      `${fact}: ${kind} needs a location`,
    );
  if (kind === "Local")
    assert(storage > 0, `${fact}: Local needs a storage column`);
}

function checkRow(
  db: Database,
  codes: Legends,
  row: string[],
  source: SchemaSource,
  context: FactMatrixContext,
): Decision {
  const [
    fact = "",
    producer = "",
    ,
    ,
    access = "",
    ,
    location = "",
    decision = "",
  ] = row;
  assert(
    row.length === COLUMNS.length && row.every((cell) => cell.length > 0),
    `${fact}: empty cell`,
  );
  // The whole leading word is the decision: `StoredUnexpected` is not one.
  const word = /^\**([A-Za-z0-9_-]+)/.exec(decision)?.[1];
  const kind = DECISIONS.find((d) => d === word);
  assert(kind, `${fact}: decision must start with ${DECISIONS.join(", ")}`);
  const { ops, pinned } = checkProducer(fact, producer, context);
  const cited = ticked(access);
  // Each cited code is known, with at least one from each legend.
  assert(
    cited.every(
      (code) => codes.access.has(code) || codes.retention.has(code),
    ) &&
      cited.some((code) => codes.access.has(code)) &&
      cited.some((code) => codes.retention.has(code)),
    `${fact}: unknown access or retention ${access}`,
  );
  checkDecision(
    fact,
    kind,
    location,
    checkLocation(db, fact, location, ops, pinned, source, context),
  );
  return kind;
}

export function checkFactMatrix(
  db: Database,
  text = readFileSync(join(import.meta.dir, "fact-matrix.md"), "utf8"),
  context: FactMatrixContext = factMatrixContext(),
): Record<string, number> {
  const source = new SchemaSource(context.schemasDir);
  const { codes, rows } = tables(text);
  const counts: Record<string, number> = Object.fromEntries(
    DECISIONS.map((d) => [d, 0]),
  );
  const seen = new Set<string>();
  for (const { table, cells: row } of rows) {
    const fact = row[0] ?? "";
    const key = JSON.stringify([table, fact]);
    assert(!seen.has(key), `${fact}: listed twice in one table`);
    seen.add(key);
    const kind = checkRow(db, codes, row, source, context);
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  assert(counts.Stored && counts.Deferred, "fact matrix has no rows");
  return counts;
}
