/**
 * The contract freeze's own checks over a tree rooted at `root`: every fact
 * reaches its reader or is recorded as withheld, every `event_record` family
 * is registered, the review page handoff is bound or proven closed, required
 * workflows are present, no conflict is open and the input set is current.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkFactMatrix } from "../../design/hub-storage/check-fact-matrix.ts";
import { isRecord } from "../../lib/record.ts";
import { type InputSet, PAGE_CASES, staleFields } from "./hub-freeze-inputs.ts";
import {
  caseIds,
  loadPageCases,
  type PageCases,
  runPageCases,
} from "./hub-page-cases.ts";

const STORAGE = "design/hub-storage";
const read = (root: string, path: string) =>
  readFileSync(join(root, path), "utf8");
const ticked = (cell: string) =>
  [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "");
const cells = (line: string) =>
  line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());

/** Body rows of every table whose first header cell is `first`. */
function tableRows(text: string, first: string): string[][] {
  const rows: string[][] = [];
  let inside = false;
  for (const line of text.split("\n")) {
    if (!line.startsWith("|")) {
      inside = false;
      continue;
    }
    const row = cells(line);
    if (row[0] === first) inside = true;
    else if (inside && !row.every((c) => /^-+$/.test(c))) rows.push(row);
  }
  return rows;
}

interface Fact {
  fact: string;
  location: string;
  decision: string;
}

export function facts(root: string): Fact[] {
  return tableRows(read(root, `${STORAGE}/fact-matrix.md`), "Fact").map(
    (row) => ({
      fact: row[0] ?? "",
      location: row[6] ?? "",
      decision: /^\**([A-Za-z]+)/.exec(row[7] ?? "")?.[1] ?? "",
    }),
  );
}

/** Run the storage matrix check against this tree's schema and matrix. */
function matrixLoads(root: string): string[] {
  const db = new Database(":memory:");
  try {
    for (const file of ["authority.sql", "inventory.sql"])
      db.exec(read(root, `${STORAGE}/${file}`));
    checkFactMatrix(db, read(root, `${STORAGE}/fact-matrix.md`));
    return [];
  } catch (error) {
    return [`fact matrix: ${(error as Error).message.split("\n")[0]}`];
  } finally {
    db.close();
  }
}

const isWire = (t: string) => t.includes(".schema.json#");
const isColumn = (t: string) => /^[a-z_]+\.[a-z_]+$/.test(t);
const listed = (list: { fact: string }[], fact: string) =>
  list.some((entry) => entry.fact === fact);

/** What each decision needs; a failing rule returns its complaint. */
const RULES: Record<
  string,
  (tokens: string[], set: InputSet, fact: string) => string | undefined
> = {
  Stored: (tokens) =>
    tokens.some(isWire) && tokens.some(isColumn)
      ? undefined
      : "Stored needs a wire path and a storage column",
  Local: (tokens) =>
    tokens.some(isColumn) ? undefined : "Local needs a storage column",
  Deferred: (_, set, fact) =>
    listed(set.deferrals, fact)
      ? undefined
      : "Deferred without an explicit deferral in the input set",
  Unsupported: (_, set, fact) =>
    listed(set.unsupported, fact)
      ? undefined
      : "Unsupported without an entry in the input set",
};

function rowProblem(row: Fact, set: InputSet): string[] {
  const rule = RULES[row.decision];
  const found = rule
    ? rule(ticked(row.location), set, row.fact)
    : `unknown decision ${row.decision}`;
  return found ? [`${row.fact}: ${found}`] : [];
}

/** A fact needed from the first deployment must be kept, never withheld. */
function firstDeploymentProblems(
  byFact: Map<string, Fact>,
  set: InputSet,
): string[] {
  return set.firstDeploymentFacts.flatMap((fact) => {
    const decision =
      byFact.get(fact)?.decision ?? "missing from the fact matrix";
    return decision === "Stored" || decision === "Local"
      ? []
      : [`${fact}: required from the first deployment but ${decision}`];
  });
}

/** Each recorded entry matches its row and names what it withholds. */
function entryProblems(byFact: Map<string, Fact>, set: InputSet): string[] {
  const stale = (list: { fact: string }[], decision: string) =>
    list.flatMap(({ fact }) =>
      byFact.get(fact)?.decision === decision
        ? []
        : [`${fact}: recorded as ${decision} but the fact matrix disagrees`],
    );
  const incomplete = set.deferrals.flatMap((d) =>
    d.withheld && d.recoverableFrom && d.settledBy
      ? []
      : [`${d.fact}: deferral without its withheld measure`],
  );
  return [
    ...incomplete,
    ...stale(set.deferrals, "Deferred"),
    ...stale(set.unsupported, "Unsupported"),
  ];
}

/** Check b: every fact reaches its reader or is explicitly withheld. */
export function checkFacts(root: string, set: InputSet): string[] {
  const rows = facts(root);
  const byFact = new Map(rows.map((r) => [r.fact, r]));
  return [
    ...matrixLoads(root),
    ...rows.flatMap((row) => rowProblem(row, set)),
    ...firstDeploymentProblems(byFact, set),
    ...entryProblems(byFact, set),
  ];
}

const FAMILY_MENTION =
  /`([a-z][a-z-]*)` (?:`event_record` )?family|family `([a-z][a-z-]*)`|family='([a-z][a-z-]*)'/g;

/** Every `event_record` family the storage documents and code name. */
export function familiesNamed(root: string): Set<string> {
  const dir = join(root, STORAGE);
  const texts = ["README.md", "operations.md", "fact-matrix.md"].map((f) =>
    read(root, `${STORAGE}/${f}`),
  );
  for (const file of new Bun.Glob("*.ts").scanSync(dir))
    texts.push(readFileSync(join(dir, file), "utf8"));
  const named = new Set<string>();
  for (const text of texts)
    for (const m of text.matchAll(FAMILY_MENTION))
      named.add(m[1] ?? m[2] ?? m[3] ?? "");
  return named;
}

/** A registered family's row: every cell filled and known writers named. */
function familyRowProblems(
  family: string,
  row: string[],
  operations: Set<string>,
): string[] {
  const writers = row[4] ?? "";
  const ops = writers.match(/OP-[A-Z]+-\d+/g) ?? [];
  const problems = ops
    .filter((op) => !operations.has(op))
    .map((op) => `unknown writer ${op}`);
  if (row.length < 6 || row.some((cell) => cell.length === 0))
    problems.push("empty cell");
  if (ops.length === 0 && !/\bhub\b/i.test(writers))
    problems.push("names no writer");
  return problems.map((p) => `event_record family ${family}: ${p}`);
}

/** Check c: each named family has its entity, binding, body and writers. */
export function checkFamilies(root: string, operations: Set<string>): string[] {
  const rows = tableRows(read(root, `${STORAGE}/README.md`), "Family");
  const registered = new Map(rows.map((r) => [ticked(r[0] ?? "")[0] ?? "", r]));
  const missing = [...familiesNamed(root)]
    .filter((family) => !registered.has(family))
    .map((family) => `event_record family ${family}: not registered`);
  return [
    ...missing,
    ...[...registered].flatMap(([family, row]) =>
      familyRowProblems(family, row, operations),
    ),
  ];
}

function schemaDefs(root: string, file: string): Record<string, unknown> {
  const doc: unknown = JSON.parse(
    read(root, `design/hub-protocol/schemas/${file}`),
  );
  return isRecord(doc) && isRecord(doc.$defs) ? doc.$defs : {};
}

const PAGE_FIELDS = [
  "inventoryDigest",
  "offset",
  "count",
  "total",
  "orderId",
  "assignmentDigest",
  "predecessorReservationId",
];

const requires = (list: unknown, field: string) =>
  Array.isArray(list) && list.includes(field);

/** The value at `path` under one definition of effects.schema.json. */
function effectsAt(root: string) {
  const defs = schemaDefs(root, "effects.schema.json");
  return (name: string, ...path: string[]): unknown =>
    path.reduce<unknown>(
      (node, key) => (isRecord(node) ? node[key] : undefined),
      defs[name],
    );
}

/** The reserve target carries the whole page binding. */
function reserveBinding(at: ReturnType<typeof effectsAt>): string[] {
  const required = at("reviewAssignment", "required");
  const problems = PAGE_FIELDS.filter((f) => !requires(required, f)).map(
    (f) => `page handoff: reviewAssignment does not require ${f}`,
  );
  if (
    at("launchTarget", "properties", "reviewAssignment", "$ref") !==
    "#/$defs/reviewAssignment"
  )
    problems.push("page handoff: launchTarget does not carry reviewAssignment");
  if (!requires(at("reviewPageResult", "required"), "assignmentDigest"))
    problems.push(
      "page handoff: reviewPageResult does not bind assignmentDigest",
    );
  return problems;
}

/** Consume names only the reservation, so the Hub rechecks the reserved target. */
function consumeBinding(at: ReturnType<typeof effectsAt>): string[] {
  const problems: string[] = [];
  if (
    !requires(
      at("effectConsumeRequest", "properties", "payload", "required"),
      "reservationId",
    )
  )
    problems.push(
      "page handoff: effect.consume does not require reservationId",
    );
  if (
    at(
      "effectConsumeRequest",
      "properties",
      "payload",
      "properties",
      "target",
    ) !== undefined
  )
    problems.push("page handoff: effect.consume carries its own target");
  return problems;
}

function bindingProblems(root: string): string[] {
  const at = effectsAt(root);
  return [...reserveBinding(at), ...consumeBinding(at)];
}

/** A deferred handoff is closed only when a paged reserve is refused. */
function closedProblems(root: string): string[] {
  const dir = join(root, "design/hub-protocol/fixtures");
  const manifest: unknown = JSON.parse(
    readFileSync(join(dir, "manifest.json"), "utf8"),
  );
  const entries =
    isRecord(manifest) && Array.isArray(manifest.fixtures)
      ? manifest.fixtures
      : [];
  const closed = entries.some(
    (e: unknown) =>
      isRecord(e) &&
      e.expect === "reject" &&
      e.schemaRef === "effects.schema.json#/$defs/effectReserveRequest" &&
      Array.isArray(e.expectedKeywords) &&
      e.expectedKeywords.includes("additionalProperties") &&
      readFileSync(join(dir, String(e.path)), "utf8").includes(
        '"reviewAssignment"',
      ),
  );
  const problems = closed
    ? []
    : [
        "page handoff deferred: no rejected fixture proves a paged launch is refused",
      ];
  if (effectsAt(root)("launchTarget", "properties", "reviewAssignment"))
    problems.push(
      "page handoff deferred: launchTarget still carries reviewAssignment",
    );
  return problems;
}

/** The regressions the input set requires are kept and decide as recorded. */
function requiredRegressionProblems(
  set: InputSet,
  cases: PageCases,
  decided: string[],
): string[] {
  if (set.requiredRegressions.length === 0)
    return ["no required regressions listed"];
  const kept = new Set(caseIds(cases).map(({ id }) => id));
  return set.requiredRegressions.flatMap((id) =>
    kept.has(id)
      ? decided.filter((p) => p.startsWith(`page regression ${id}:`))
      : [`required regression ${id}: missing from the page admission cases`],
  );
}

/** Check d: the page handoff is bound and its regressions hold, or it is closed. */
export function checkPageHandoff(root: string, set: InputSet): string[] {
  const cases = loadPageCases(join(root, PAGE_CASES));
  const decided = runPageCases(cases).map((p) => `page regression ${p}`);
  const required = requiredRegressionProblems(set, cases, decided);
  if (set.pageHandoff === "deferred")
    return [...closedProblems(root), ...required];
  if (set.pageHandoff !== "enabled")
    return [`page handoff: unknown state ${String(set.pageHandoff)}`];
  const enabled = [...bindingProblems(root), ...decided];
  return [...enabled, ...required.filter((p) => !enabled.includes(p))];
}

/** The version counts regenerations from one, so it is a positive integer. */
function versionProblems(set: InputSet): string[] {
  return Number.isInteger(set.version) && set.version >= 1
    ? []
    : [`version must be a positive integer, not ${set.version}`];
}

/** Check e: each required workflow is present, supported and backed by cases. */
export function checkWorkflows(root: string, set: InputSet): string[] {
  const record: unknown = JSON.parse(
    read(root, "design/hub-parity/workflows.json"),
  );
  const workflows =
    isRecord(record) && Array.isArray(record.workflows) ? record.workflows : [];
  const byId = new Map(workflows.filter(isRecord).map((w) => [w.id, w]));
  if (set.requiredWorkflows.length === 0)
    return ["no required workflows listed"];
  return set.requiredWorkflows.flatMap((id) => {
    const w = byId.get(id);
    if (!w) return [`required workflow ${id}: missing from workflows.json`];
    const cases = Array.isArray(w.cases) ? w.cases : [];
    if (w.retirement || cases.length === 0)
      return [`required workflow ${id}: retired or without a case`];
    return cases.flatMap((c: unknown) => {
      try {
        read(root, `design/hub-parity/cases/${String(c)}.json`);
        return [];
      } catch {
        return [`required workflow ${id}: case ${String(c)} missing`];
      }
    });
  });
}

/** Check f: no recorded contract conflict is open or unresolved. */
export function checkConflicts(set: InputSet): string[] {
  return set.conflicts.flatMap((c) =>
    c.status === "resolved" && c.resolution
      ? []
      : [
          `conflict ${c.id}: ${c.status === "resolved" ? "no resolution" : "open"} (${c.subject})`,
        ],
  );
}

/** Checks b to g over the tree at `root`. */
export function checkFreezeInputs(root: string, set: InputSet): string[] {
  const registry: unknown = JSON.parse(
    read(root, "design/hub-protocol/schemas/registry.json"),
  );
  const operations = new Set(
    (isRecord(registry) && Array.isArray(registry.operations)
      ? registry.operations
      : []
    )
      .filter(isRecord)
      .map((op) => String(op.opId)),
  );
  return [
    ...checkFacts(root, set),
    ...checkFamilies(root, operations),
    ...checkPageHandoff(root, set),
    ...checkWorkflows(root, set),
    ...checkConflicts(set),
    ...versionProblems(set),
    ...staleFields(root, set),
  ];
}
