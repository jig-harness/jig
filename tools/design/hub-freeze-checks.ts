/**
 * The contract freeze's own checks over a tree rooted at `root`: every fact
 * reaches its reader or is recorded as withheld, every `event_record` family
 * is registered, the review page handoff is bound or proven closed, required
 * workflows are present, no conflict is open and the input set is current.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  checkFactMatrix,
  factMatrixContext,
} from "../../design/hub-storage/check-fact-matrix.ts";
import type { EventFamily } from "../../design/hub-storage/families.ts";
import { isRecord } from "../../lib/record.ts";
import { type InputSet, PAGE_CASES, staleFields } from "./hub-freeze-inputs.ts";
import {
  caseIds,
  loadPageCases,
  type PageCases,
  runPageCases,
} from "./hub-page-cases.ts";

const STORAGE = "design/hub-storage";
type Families = Readonly<Record<string, EventFamily>>;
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
export function tableRows(text: string, first: string): string[][] {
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
    checkFactMatrix(
      db,
      read(root, `${STORAGE}/fact-matrix.md`),
      factMatrixContext(root),
    );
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

/** Independently reviewed facts required from the first deployment. */
const MANDATORY_FIRST_DEPLOYMENT_FACTS = [
  "Workflow transition, including first entry",
  "Scope commitment and required pulls",
  "Merge event and landed range",
  "Forecast, units and routing at pickup",
  "Grant, launch and wait times",
  "Launched attempts",
  "Run evidence",
  "Provider charge",
  "Token usage lines",
  "Acceptance verdict",
  "Scope named on the verdict",
  "Replay receipt time",
  "Review submission",
  "Review page inventory",
  "Response proposal",
  "Reported check state",
  "Verification receipt",
  "Producing lease generation",
  "Provider delivery identity",
] as const;

/** A fact needed from the first deployment must be kept, never withheld. */
function firstDeploymentProblems(
  byFact: Map<string, Fact>,
  set: InputSet,
): string[] {
  const listed = new Set(set.firstDeploymentFacts);
  const missing = MANDATORY_FIRST_DEPLOYMENT_FACTS.filter(
    (fact) => !listed.has(fact),
  ).map(
    (fact) =>
      `${fact}: required first-deployment fact missing from the input set`,
  );
  const asserted = new Set<string>([
    ...MANDATORY_FIRST_DEPLOYMENT_FACTS,
    ...set.firstDeploymentFacts,
  ]);
  return [
    ...missing,
    ...[...asserted].flatMap((fact) => {
      const decision =
        byFact.get(fact)?.decision ?? "missing from the fact matrix";
      return decision === "Stored" || decision === "Local"
        ? []
        : [`${fact}: required from the first deployment but ${decision}`];
    }),
  ];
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

/** Resolve one SQL family expression to its name, when it names the registry. */
function familyExpression(
  token: string,
  families: Families,
): string | undefined {
  const value = token.trim().replace(/^'|'$/g, "");
  const dynamic =
    /^\$\{EVENT_FAMILIES\.([A-Za-z0-9_-]+)\.name\}$/.exec(value) ??
    /^\$\{EVENT_FAMILIES\["([^"]+)"\]\.name\}$/.exec(value);
  if (dynamic) return familyIn(families, dynamic[1] ?? "")?.name;
  return /^[a-z][a-z-]*$/.test(value) ? value : undefined;
}

/** The first two values of the first SQL `VALUES (...)` after `INSERT`. */
function sqlValues(text: string, from: number): string[] | undefined {
  const slice = text.slice(from, from + 400);
  const match =
    /VALUES\s*\(\s*('(?:[^']|'')*'|[^,()]*)\s*,\s*('(?:[^']|'')*'|[^,()]*)/.exec(
      slice,
    );
  return match ? [match[1] ?? "", match[2] ?? ""] : undefined;
}

/** Event record families named in the tree's documents and writers. */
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

/** Event record writes that do not name a shared family registry entry. */
function eventWriteProblems(
  root: string,
  registered: ReadonlyMap<string, string[][]>,
  families: Families,
): string[] {
  const known = (family: string | undefined) =>
    family !== undefined &&
    registered.has(family) &&
    Object.hasOwn(families, family);
  const dir = join(root, STORAGE);
  const problems: string[] = [];
  for (const file of new Bun.Glob("*.ts").scanSync(dir)) {
    const text = readFileSync(join(dir, file), "utf8");
    let at = text.indexOf("INSERT INTO event_record");
    while (at >= 0) {
      const values = sqlValues(text, at) ?? [];
      const family = familyExpression(values[1] ?? "", families);
      if (!known(family))
        problems.push(
          `event_record write in ${file}: does not name a registered family`,
        );
      at = text.indexOf("INSERT INTO event_record", at + 1);
    }
    for (const m of text.matchAll(/family\s*=\s*'([^']*)'/g)) {
      const family = familyExpression(m[1] ?? "", families);
      if (known(family)) continue;
      problems.push(
        `event_record query in ${file}: does not name a registered family`,
      );
    }
  }
  return problems;
}

/** The registry's entry for `family`, when it has one of its own. */
function familyIn(families: Families, family: string): EventFamily | undefined {
  return Object.hasOwn(families, family) ? families[family] : undefined;
}

/**
 * The shared family registry of the tree at `root`, so a tree is checked
 * against its own registry; a string when the file does not export one.
 */
function familyRegistry(root: string): Families | string {
  const path = join(root, STORAGE, "families.ts");
  const module: unknown = createRequire(import.meta.url)(path);
  const families = isRecord(module) ? module.EVENT_FAMILIES : undefined;
  return isRecord(families)
    ? (families as Families)
    : `${STORAGE}/families.ts: does not export EVENT_FAMILIES`;
}

function familyBodyProblems(
  family: string,
  body: string,
  families: Families,
): string[] {
  const definition = familyIn(families, family);
  if (definition === undefined) return ["not in the shared family registry"];
  return definition.bodyFields
    .filter((field) => !body.includes(`\`${field}\``))
    .map((field) => `body does not define field ${field}`);
}

function familySideProblems(
  family: string,
  side: "writer" | "reader",
  cell: string,
  context: { operations: Set<string>; families: Families },
): string[] {
  const { operations } = context;
  const tokens = [...new Set(cell.match(/\bOP-[\w-]*/g) ?? [])];
  const ops = tokens.filter((token) => /^OP-[A-Z]+-\d+$/.test(token));
  const problems = tokens
    .filter((token) => !ops.includes(token))
    .map((token) => `malformed ${side} ${token}`);
  problems.push(
    ...ops
      .filter((op) => !operations.has(op))
      .map((op) => `unknown ${side} ${op}`),
  );
  if (tokens.length === 0 && !/\bhub\b/i.test(cell))
    problems.push(`names no ${side}`);
  const definition = familyIn(context.families, family);
  if (definition === undefined) return problems;
  const listed = new Set(ops);
  const registered: ReadonlySet<string> = new Set(
    side === "writer" ? definition.writers : definition.readers,
  );
  for (const op of registered)
    if (!listed.has(op))
      problems.push(`missing ${side} ${op} from the README family table`);
  for (const op of listed)
    if (operations.has(op) && !registered.has(op))
      problems.push(`${side} ${op} is not in the shared family registry`);
  return problems;
}

/** A registered family's row: unique, with body fields and known readers. */
function familyRowProblems(
  family: string,
  row: string[],
  context: { operations: Set<string>; families: Families },
): string[] {
  const problems =
    row.length !== 6 || row.some((cell) => cell.length === 0)
      ? ["empty cell"]
      : [];
  problems.push(...familyBodyProblems(family, row[3] ?? "", context.families));
  for (const [side, index] of [
    ["writer", 4],
    ["reader", 5],
  ] as const)
    problems.push(
      ...familySideProblems(family, side, row[index] ?? "", context),
    );
  return problems.map((p) => `event_record family ${family}: ${p}`);
}

/** Check c: each named family has its entity, binding, body and writers. */
export function checkFamilies(root: string, operations: Set<string>): string[] {
  const families = familyRegistry(root);
  if (typeof families === "string") return [families];
  const rows = tableRows(read(root, `${STORAGE}/README.md`), "Family");
  const registered = new Map<string, string[][]>();
  for (const row of rows) {
    const family = ticked(row[0] ?? "")[0] ?? "";
    const list = registered.get(family) ?? [];
    list.push(row);
    registered.set(family, list);
  }
  const named = familiesNamed(root);
  const missing = [...named]
    .filter((family) => !registered.has(family))
    .map((family) => `event_record family ${family}: not registered`);
  const duplicated = [...registered]
    .filter(([, list]) => list.length > 1)
    .map(([family]) => `event_record family ${family}: registered twice`);
  const unlisted = Object.keys(families)
    .filter((family) => !registered.has(family))
    .map(
      (family) =>
        `event_record family ${family}: missing from the README family register`,
    );
  return [
    ...missing,
    ...duplicated,
    ...unlisted,
    ...eventWriteProblems(root, registered, families),
    ...[...registered].flatMap(([family, list]) =>
      familyRowProblems(family, list[0] ?? [], { operations, families }),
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

function atNode(node: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>(
    (value, key) => (isRecord(value) ? value[key] : undefined),
    node,
  );
}

/** The request schema definition registered for `opId` in the selected root. */
function requestDefinition(
  root: string,
  opId: string,
): Record<string, unknown> | undefined {
  const registry: unknown = JSON.parse(
    read(root, "design/hub-protocol/schemas/registry.json"),
  );
  const operations =
    isRecord(registry) && Array.isArray(registry.operations)
      ? registry.operations.filter(isRecord)
      : [];
  const op = operations.find((entry) => entry.opId === opId);
  if (typeof op?.requestSchemaRef !== "string") return undefined;
  const [file, pointer = ""] = op.requestSchemaRef.split("#");
  const defs = schemaDefs(root, file ?? "");
  const definition = defs[pointer.replace("/$defs/", "")];
  return isRecord(definition) ? definition : undefined;
}

function definitionBindingProblems(at: ReturnType<typeof effectsAt>): string[] {
  const problems = PAGE_FIELDS.filter(
    (f) => !requires(at("reviewAssignment", "required"), f),
  ).map((f) => `page handoff: reviewAssignment does not require ${f}`);
  if (
    at("launchTarget", "properties", "reviewAssignment", "$ref") !==
    "#/$defs/reviewAssignment"
  )
    problems.push("page handoff: launchTarget does not carry reviewAssignment");
  if (!requires(at("reviewPageResult", "required"), "assignmentDigest"))
    problems.push(
      "page handoff: reviewPageResult does not bind assignmentDigest",
    );
  if (!requires(at("reviewPageResult", "required"), "resultDigest"))
    problems.push("page handoff: reviewPageResult does not bind resultDigest");
  return problems;
}

function payloadBranches(node: unknown): Record<string, unknown>[] {
  const payload = atNode(node, "properties", "payload");
  return isRecord(payload) && Array.isArray(payload.oneOf)
    ? payload.oneOf.filter(isRecord)
    : [];
}

function reserveReachProblems(root: string): string[] {
  const branches = payloadBranches(requestDefinition(root, "OP-EFF-01"));
  const launch = branches.find(
    (branch) =>
      atNode(branch, "properties", "effectKind", "const") === "launch",
  );
  const reached =
    launch !== undefined &&
    atNode(launch, "properties", "target", "$ref") === "#/$defs/launchTarget" &&
    requires(launch.required, "target");
  return reached
    ? []
    : ["page handoff: effect.reserve does not reach launchTarget"];
}

function reconcileReachProblems(
  root: string,
  at: ReturnType<typeof effectsAt>,
): string[] {
  const applied = payloadBranches(requestDefinition(root, "OP-EFF-04")).find(
    (branch) =>
      atNode(branch, "properties", "resolution", "const") ===
      "confirmed-applied",
  );
  const proof = at("appliedProof");
  const proofBranches =
    isRecord(proof) && Array.isArray(proof.oneOf)
      ? proof.oneOf.filter(isRecord)
      : [];
  const launchExited = proofBranches.find(
    (branch) =>
      atNode(branch, "properties", "kind", "const") === "launch-exited",
  );
  const reached =
    atNode(applied, "properties", "appliedProof", "$ref") ===
      "#/$defs/appliedProof" &&
    atNode(launchExited, "properties", "reviewPageResult", "$ref") ===
      "#/$defs/reviewPageResult";
  return reached
    ? []
    : ["page handoff: effect.reconcile does not reach reviewPageResult"];
}

/** The reserve target carries the whole page binding on the reachable request. */
function reserveBinding(
  root: string,
  at: ReturnType<typeof effectsAt>,
): string[] {
  return [
    ...definitionBindingProblems(at),
    ...reserveReachProblems(root),
    ...reconcileReachProblems(root, at),
  ];
}

/** Consume names only the reservation, so the Hub rechecks the reserved target. */
function consumeBinding(root: string): string[] {
  const problems: string[] = [];
  const consume = requestDefinition(root, "OP-EFF-02");
  const payload = atNode(consume, "properties", "payload");
  if (!isRecord(payload)) {
    problems.push("page handoff: effect.consume does not reach its payload");
    return problems;
  }
  if (!requires(payload.required, "reservationId"))
    problems.push(
      "page handoff: effect.consume does not require reservationId",
    );
  if (payload.additionalProperties !== false)
    problems.push("page handoff: effect.consume payload is open");
  const properties = isRecord(payload.properties) ? payload.properties : {};
  for (const field of [
    "target",
    "reviewAssignment",
    ...PAGE_FIELDS.filter((f) => f !== "reservationId"),
  ]) {
    if (properties[field] === undefined) continue;
    problems.push(
      field === "target"
        ? "page handoff: effect.consume carries its own target"
        : `page handoff: effect.consume carries its own ${field}`,
    );
  }
  return problems;
}

function bindingProblems(root: string): string[] {
  const at = effectsAt(root);
  return [...reserveBinding(root, at), ...consumeBinding(root)];
}

interface ManifestEntry {
  path?: unknown;
  schemaRef?: unknown;
  expect?: unknown;
  expectedKeywords?: unknown;
  expectedInstancePath?: unknown;
  expectedAdditionalProperty?: unknown;
}

const RESERVE_REF = "effects.schema.json#/$defs/effectReserveRequest";

function acceptedReserveLaunches(
  entries: readonly ManifestEntry[],
  readFixture: (path: string) => unknown,
): unknown[] {
  return entries.flatMap((entry) => {
    if (
      entry.expect !== "accept" ||
      entry.schemaRef !== RESERVE_REF ||
      typeof entry.path !== "string"
    )
      return [];
    const fixture = readFixture(entry.path);
    if (
      !isRecord(fixture) ||
      !isRecord(fixture.payload) ||
      !isRecord(fixture.payload.target) ||
      "reviewAssignment" in fixture.payload.target
    )
      return [];
    return [fixture];
  });
}

function withoutReviewAssignment(fixture: unknown): unknown {
  if (
    !isRecord(fixture) ||
    !isRecord(fixture.payload) ||
    !isRecord(fixture.payload.target) ||
    !isRecord(fixture.payload.target.reviewAssignment)
  )
    return undefined;
  const without = structuredClone(fixture);
  const target = (without.payload as { target: Record<string, unknown> })
    .target;
  delete target.reviewAssignment;
  return without;
}

function isClosedRejection(entry: ManifestEntry): boolean {
  return (
    entry.expect === "reject" &&
    entry.schemaRef === RESERVE_REF &&
    typeof entry.path === "string" &&
    Array.isArray(entry.expectedKeywords) &&
    entry.expectedKeywords.includes("additionalProperties") &&
    entry.expectedInstancePath === "/payload/target" &&
    entry.expectedAdditionalProperty === "reviewAssignment"
  );
}

/** A deferred handoff is closed only when a paged reserve is refused. */
function closedProblems(root: string): string[] {
  const dir = join(root, "design/hub-protocol/fixtures");
  const manifest: unknown = JSON.parse(
    readFileSync(join(dir, "manifest.json"), "utf8"),
  );
  const entries: ManifestEntry[] =
    isRecord(manifest) && Array.isArray(manifest.fixtures)
      ? manifest.fixtures.filter(isRecord)
      : [];
  const readFixture = (path: string): unknown =>
    JSON.parse(readFileSync(join(dir, path), "utf8"));
  const accepted = acceptedReserveLaunches(entries, readFixture);
  const closed = entries.some((entry) => {
    if (!isClosedRejection(entry) || typeof entry.path !== "string")
      return false;
    const without = withoutReviewAssignment(readFixture(entry.path));
    return (
      without !== undefined &&
      accepted.some(
        (expected) => JSON.stringify(without) === JSON.stringify(expected),
      )
    );
  });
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

function positiveExpectation(expect: unknown): string {
  return JSON.stringify(expect);
}

function sameExpectation(actual: unknown, expected: unknown): boolean {
  if (typeof expected === "string") return actual === expected;
  return (
    isRecord(actual) &&
    isRecord(expected) &&
    actual.reserve === expected.reserve &&
    actual.consume === expected.consume
  );
}

/** The regressions the input set requires are kept and decide as recorded. */
function requiredRegressionProblems(
  set: InputSet,
  cases: PageCases,
  decided: string[],
): string[] {
  if (set.requiredRegressions.length === 0)
    return ["no required regressions listed"];
  const all = [
    ...cases.launchCases,
    ...cases.settlementCases,
    ...cases.proposalCases,
  ];
  const byId = new Map<string, (typeof all)[number]>();
  for (const c of all) if (!byId.has(c.id)) byId.set(c.id, c);
  const guards = new Map(caseIds(cases).map((c) => [c.id, c.guards]));
  return set.requiredRegressions.flatMap((required) => {
    const found = byId.get(required.id);
    if (found === undefined)
      return [
        `required regression ${required.id}: missing from the page admission cases`,
      ];
    const problems: string[] = [];
    const actualGuards = [...(guards.get(required.id) ?? [])];
    if (
      actualGuards.length !== required.guards.length ||
      actualGuards.some((g, i) => g !== required.guards[i])
    )
      problems.push(
        `required regression ${required.id}: guards differ from the pinned ${required.guards.join(", ")}`,
      );
    const actual = "expect" in found ? found.expect : undefined;
    if (!sameExpectation(actual, required.expect))
      problems.push(
        `required regression ${required.id}: expectation differs from the pinned ${positiveExpectation(required.expect)}`,
      );
    problems.push(
      ...decided.filter((p) => p.startsWith(`page regression ${required.id}:`)),
    );
    return problems;
  });
}

/** Regeneration refuses a case file whose required regressions drifted. */
export function requiredRegressionCaseProblems(
  root: string,
  set: InputSet,
): string[] {
  return requiredRegressionProblems(
    set,
    loadPageCases(join(root, PAGE_CASES)),
    [],
  );
}

/** Check d: the page handoff is bound and its regressions hold, or it is closed. */
export function checkPageHandoff(root: string, set: InputSet): string[] {
  const cases = loadPageCases(join(root, PAGE_CASES));
  const decided = runPageCases(cases).map((p) => `page regression ${p}`);
  const required = requiredRegressionProblems(set, cases, decided);
  if (set.pageHandoff === "deferred")
    return [
      ...closedProblems(root),
      ...decided,
      ...required.filter((p) => !decided.includes(p)),
    ];
  if (set.pageHandoff !== "enabled")
    return [`page handoff: unknown state ${String(set.pageHandoff)}`];
  const enabled = [...bindingProblems(root), ...decided];
  return [...enabled, ...required.filter((p) => !enabled.includes(p))];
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
    ...staleFields(root, set),
  ];
}
