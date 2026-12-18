// Keep fact-matrix.md from drifting: each storage location names a column
// of the loaded schema, each wire location resolves in its JSON Schema, each
// producer is a registered operation or the hub, and each row ends in one
// of the closed decisions.
import type { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import registry from "../hub-protocol/schemas/registry.json";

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
const schemas = join(import.meta.dir, "..", "hub-protocol", "schemas");
const loaded = new Map<string, Record<string, unknown>>();

function schemaFile(file: string): Record<string, unknown> {
  const cached = loaded.get(file);
  if (cached) return cached;
  const doc: unknown = JSON.parse(readFileSync(join(schemas, file), "utf8"));
  assert(isRecord(doc), `${file}: not a schema`);
  loaded.set(file, doc);
  return doc;
}

type Node = { node: unknown; file: string };

function definition(file: string, name: string): Node {
  const defs = schemaFile(file).$defs;
  return { node: isRecord(defs) ? defs[name] : undefined, file };
}

/** Follow `$ref` and collect the alternatives a value may take. */
function variants({ node, file }: Node): Node[] {
  if (!isRecord(node)) return [];
  if (typeof node.$ref === "string") {
    const [target = "", pointer = ""] = node.$ref.split("#");
    return variants(definition(target || file, pointer.replace("/$defs/", "")));
  }
  const nested = ["oneOf", "anyOf", "allOf"].flatMap((key) => {
    const list = node[key];
    return Array.isArray(list)
      ? list.flatMap((item) => variants({ node: item, file }))
      : [];
  });
  return [{ node, file }, ...nested];
}

/** Resolve `definition.property.list[].property` inside one schema file. */
function resolves(file: string, path: string): boolean {
  const [root = "", ...steps] = path.split(".");
  let current = [definition(file, root)].filter((n) => n.node !== undefined);
  for (const step of steps) {
    const list = step.endsWith("[]");
    const key = list ? step.slice(0, -2) : step;
    current = current.flatMap(variants).flatMap(({ node, file: from }) => {
      const props = isRecord(node) ? node.properties : undefined;
      const value = isRecord(props) ? props[key] : undefined;
      return value === undefined ? [] : [{ node: value, file: from }];
    });
    if (list)
      current = current
        .flatMap(variants)
        .flatMap(({ node, file: from }) =>
          isRecord(node) && node.items !== undefined
            ? [{ node: node.items, file: from }]
            : [],
        );
    if (current.length === 0) return false;
  }
  return current.length > 0;
}

const cells = (line: string) =>
  line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
const ticked = (cell: string) =>
  [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");

/** Split the document into legend codes and fact rows. */
function tables(text: string): { codes: Set<string>; rows: string[][] } {
  const codes = new Set<string>();
  const rows: string[][] = [];
  let header: string[] = [];
  for (const line of text.split("\n")) {
    const row = line.startsWith("|") ? cells(line) : [];
    if (row.length === 0 || header.length === 0) {
      header = row;
      continue;
    }
    if (row.every((cell) => /^-+$/.test(cell))) continue;
    // Legend tables define the access and retention codes rows may cite.
    if (header[0] === "Code") {
      for (const code of ticked(row[0] ?? "")) codes.add(code);
      continue;
    }
    assert.deepEqual(header, COLUMNS, `unexpected fact table header ${line}`);
    rows.push(row);
  }
  return { codes, rows };
}

/** Count the storage columns a location cell names; fail on any unknown. */
function checkLocation(db: Database, fact: string, location: string): number {
  let storage = 0;
  for (const token of ticked(location)) {
    const column = /^([a-z_]+)\.([a-z_]+)$/.exec(token);
    const wire = /^([a-z]+\.schema\.json)#([A-Za-z.[\]]+)$/.exec(token);
    assert(column || wire, `${fact}: unrecognized location ${token}`);
    if (column) {
      const names = db.query(`PRAGMA table_info(${column[1]})`).all() as {
        name: string;
      }[];
      assert(
        names.some((c) => c.name === column[2]),
        `${fact}: no column ${token}`,
      );
      storage += 1;
    }
    if (wire)
      assert(
        resolves(wire[1] ?? "", wire[2] ?? ""),
        `${fact}: no wire field ${token}`,
      );
  }
  return storage;
}

function checkRow(db: Database, codes: Set<string>, row: string[]): string {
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
  const kind = DECISIONS.find((d) => decision.replace(/\*/g, "").startsWith(d));
  assert(kind, `${fact}: decision must start with ${DECISIONS.join(", ")}`);
  const operations = new Set(registry.operations.map((op) => op.opId));
  const ops = producer.match(/OP-[A-Z]+-\d+/g) ?? [];
  for (const op of ops)
    assert(operations.has(op), `${fact}: unknown producer ${op}`);
  assert(
    ops.length > 0 || /^(hub\b|none$)/i.test(producer),
    `${fact}: no producer`,
  );
  const cited = ticked(access);
  assert(
    cited.length >= 2 && cited.every((code) => codes.has(code)),
    `${fact}: unknown access or retention ${access}`,
  );
  const storage = checkLocation(db, fact, location);
  if (kind === "Stored" || kind === "Local")
    assert(ticked(location).length > 0, `${fact}: ${kind} needs a location`);
  if (kind === "Local")
    assert(storage > 0, `${fact}: Local needs a storage column`);
  return kind;
}

export function checkFactMatrix(
  db: Database,
  text = readFileSync(join(import.meta.dir, "fact-matrix.md"), "utf8"),
): Record<string, number> {
  const { codes, rows } = tables(text);
  const counts: Record<string, number> = Object.fromEntries(
    DECISIONS.map((d) => [d, 0]),
  );
  for (const row of rows) {
    const kind = checkRow(db, codes, row);
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  assert(counts.Stored && counts.Deferred, "fact matrix has no rows");
  return counts;
}
