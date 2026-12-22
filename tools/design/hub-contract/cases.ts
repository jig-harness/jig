/**
 * Load the hosted Hub's independent contract cases
 * (design/hub-contract-cases/cases/*.json), check each one's shape, and
 * check its mapping to the protocol: its operation, version and audience
 * against the operation registry, its workflows against the parity
 * inventory and the explicit operation-to-workflow mapping, its source
 * document, and its request against the operation's request schema.
 *
 * The expectations themselves come from nothing generated: the request
 * schema check runs the handwritten request through the contract, so a
 * contract change that breaks a case fails here.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import { isRecord } from "../../../lib/record.ts";
import {
  type KindRef,
  readSignatures,
  type Signature,
} from "../hub-controllers/signatures.ts";
import { registerSchemas } from "../verify-hub-protocol.ts";
import { expectedSchema } from "./expected-schema.ts";
import { type Expectation, type HubState, matcherIssues } from "./judge.ts";

/** The deliberate faults every case suite must catch. */
export const FAULTS = [
  "grant",
  "field-type",
  "refusal",
  "transaction",
  "protocol",
  "cursor",
  "exclusivity",
] as const;
export type Fault = (typeof FAULTS)[number];

export interface Operation {
  readonly opId: string;
  readonly kind: string;
  readonly version: number;
  readonly audience: string;
}

/** The caller's authenticated identity (Layer 1 headers, session or token). */
export type Caller = Readonly<Record<string, unknown>>;

export interface ContractRequest {
  /** The route, when the case calls one the registry does not list. */
  readonly route?: string;
  readonly body: unknown;
}

export interface ContractCase {
  readonly id: string;
  readonly title: string;
  readonly operation: Operation;
  readonly workflows: readonly string[];
  /** The document (and anchor) the expectation was written from. */
  readonly source: string;
  /** The deliberate faults this case must catch. */
  readonly catches: readonly Fault[];
  readonly clockMs: number;
  readonly given: HubState;
  readonly caller: Caller;
  readonly request: ContractRequest;
  readonly expect: Expectation;
}

const CASE_KEYS = [
  "id",
  "title",
  "operation",
  "workflows",
  "source",
  "catches",
  "clockMs",
  "given",
  "caller",
  "request",
  "expect",
];
const EXPECT_KEYS = ["status", "reply", "state", "effects", "forbidden"];
const OPERATION_KEYS = ["opId", "kind", "version", "audience"];

function keyIssues(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  where: string,
): string[] {
  return [
    ...Object.keys(value)
      .filter((k) => !allowed.includes(k))
      .map((k) => `${where}: unknown field ${k}`),
    ...required
      .filter((k) => !(k in value))
      .map((k) => `${where}: missing ${k}`),
  ];
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function isTables(value: unknown): value is HubState {
  return isRecord(value) && Object.values(value).every(isRecord);
}

function expectIssues(value: unknown, where: string): string[] {
  if (!isRecord(value)) return [`${where}: expect must be an object`];
  return [
    ...keyIssues(value, EXPECT_KEYS, EXPECT_KEYS, where),
    ...(Number.isSafeInteger(value.status)
      ? []
      : [`${where}: status must be an integer`]),
    ...(isRecord(value.state) ? [] : [`${where}: state must be an object`]),
    ...(Array.isArray(value.effects)
      ? []
      : [`${where}: effects must be a list`]),
    ...(isStrings(value.forbidden)
      ? []
      : [`${where}: forbidden must list effect kinds`]),
    ...matcherIssues(value.reply, `${where}.reply`),
    ...matcherIssues(value.state, `${where}.state`),
    ...matcherIssues(value.effects, `${where}.effects`),
  ];
}

const isFaults = (value: unknown): boolean =>
  isStrings(value) &&
  value.every((f) => (FAULTS as readonly string[]).includes(f));

/** Each simple field's test and what it must be. */
const FIELD_RULES: readonly [string, (value: unknown) => boolean, string][] = [
  [
    "id",
    (v) => typeof v === "string" && /^[a-z0-9-]+$/u.test(v),
    "id must be lowercase words joined by hyphens",
  ],
  [
    "title",
    (v) => typeof v === "string" && v.length > 0,
    "title must be a sentence",
  ],
  ["workflows", isStrings, "workflows must be a list"],
  ["source", (v) => typeof v === "string", "source must name a document"],
  ["catches", isFaults, `catches must list faults from ${FAULTS.join(", ")}`],
  ["clockMs", Number.isSafeInteger, "clockMs must be an integer"],
  ["given", isTables, "given must hold tables"],
  ["caller", isRecord, "caller must be an object"],
];

function nestedIssues(value: Record<string, unknown>, where: string): string[] {
  const op = value.operation;
  const request = value.request;
  return [
    ...(isRecord(op)
      ? keyIssues(op, OPERATION_KEYS, OPERATION_KEYS, `${where}.operation`)
      : [`${where}: operation must be an object`]),
    ...(isRecord(request) && "body" in request
      ? keyIssues(request, ["route", "body"], ["body"], `${where}.request`)
      : [`${where}: request must carry a body`]),
    ...expectIssues(value.expect, `${where}.expect`),
  ];
}

function fieldIssues(value: Record<string, unknown>, where: string): string[] {
  return [
    ...FIELD_RULES.filter(([key, holds]) => !holds(value[key])).map(
      ([, , rule]) => `${where}: ${rule}`,
    ),
    ...nestedIssues(value, where),
  ];
}

/** Parse one case, or name what is wrong with it. */
export function parseCase(
  value: unknown,
  where: string,
): ContractCase | string[] {
  if (!isRecord(value)) return [`${where}: a case must be an object`];
  const issues = [
    ...keyIssues(value, CASE_KEYS, CASE_KEYS, where),
    ...fieldIssues(value, where),
  ];
  return issues.length > 0 ? issues : (value as unknown as ContractCase);
}

export interface Loaded {
  readonly cases: ContractCase[];
  readonly issues: string[];
}

/** A case's state: the file's shared tables with the case's records over them. */
function merge(shared: HubState, own: HubState): HubState {
  const tables = new Set([...Object.keys(shared), ...Object.keys(own)]);
  return Object.fromEntries(
    [...tables].map((t) => [t, { ...(shared[t] ?? {}), ...(own[t] ?? {}) }]),
  );
}

function fileCases(file: string, record: unknown): Loaded {
  if (!isRecord(record))
    return { cases: [], issues: [`${file}: expected an object`] };
  const issues = keyIssues(
    record,
    ["$comment", "given", "cases"],
    ["cases"],
    file,
  );
  const shared = record.given ?? {};
  if (!isTables(shared)) issues.push(`${file}: given must hold tables`);
  const list = record.cases;
  if (!Array.isArray(list) || list.length === 0)
    return {
      cases: [],
      issues: [...issues, `${file}: expected a non-empty "cases" list`],
    };
  const cases: ContractCase[] = [];
  list.forEach((item, i) => {
    const parsed = parseCase(item, `${file}#${i}`);
    if (Array.isArray(parsed)) issues.push(...parsed);
    else if (isTables(shared))
      cases.push({ ...parsed, given: merge(shared, parsed.given) });
  });
  return { cases, issues };
}

/**
 * Every case file under `dir`, each holding `{ "given": {...}, "cases": [...] }`:
 * the optional `given` tables are the state every case in the file starts
 * from, beneath the case's own records.
 */
export function loadCases(dir: string): Loaded {
  const cases: ContractCase[] = [];
  const issues: string[] = [];
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  if (files.length === 0) issues.push(`${dir}: no case files`);
  for (const file of files) {
    const loaded = fileCases(
      file,
      JSON.parse(readFileSync(join(dir, file), "utf8")),
    );
    cases.push(...loaded.cases);
    issues.push(...loaded.issues);
  }
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.id)) issues.push(`${c.id}: duplicate case id`);
    seen.add(c.id);
  }
  return { cases, issues };
}

/** One registry entry, as `design/hub-protocol/schemas/registry.json` lists it. */
export interface RegistryEntry {
  readonly opId: string;
  readonly kind: string;
  readonly version: number;
  readonly audience: string;
  readonly route: string;
  readonly scope: string;
  readonly requestSchemaRef?: string;
  readonly replyKind?: string;
  readonly replySchemaRef?: string;
}

/** A registered request, with the feed event schemas when it carries deliveries. */
export interface WireEntry extends RegistryEntry {
  readonly events?: readonly KindRef[];
}

export interface Protocol {
  readonly registry: ReadonlyMap<string, RegistryEntry>;
  readonly signatures: readonly Signature[];
  readonly workflows: ReadonlySet<string>;
  /** The workflows each operation relies on, from its hand-written mapping. */
  readonly operationWorkflows: ReadonlyMap<string, ReadonlySet<string>>;
  readonly validate: (ref: string, body: unknown) => string[] | undefined;
  readonly validateExpected: (
    ref: string,
    value: unknown,
  ) => ReturnType<typeof expectedSchema>;
  /** The duty kinds `duty.maintenance` delivers, from the protocol. */
  readonly maintenanceDuties: readonly string[];
  /** What could not be loaded. */
  readonly issues: readonly string[];
}

function isEntry(value: unknown): value is RegistryEntry {
  return (
    isRecord(value) &&
    typeof value.opId === "string" &&
    typeof value.kind === "string" &&
    Number.isSafeInteger(value.version) &&
    typeof value.audience === "string" &&
    typeof value.route === "string"
  );
}

/** The items of a JSON file's top-level list, or nothing. */
function listIn(path: string, key: string): unknown[] {
  if (!existsSync(path)) return [];
  const record: unknown = JSON.parse(readFileSync(path, "utf8"));
  const list = isRecord(record) ? record[key] : undefined;
  return Array.isArray(list) ? list : [];
}

/** The hand-written operation-to-workflow mapping file. */
const MAPPING_FILE = "design/hub-contract-cases/operation-workflows.json";

interface WorkflowMapping {
  readonly map: Map<string, Set<string>>;
  readonly issues: string[];
}

/** The workflows each operation relies on, read from its explicit mapping. */
function loadMapping(root: string): WorkflowMapping {
  const path = join(root, MAPPING_FILE);
  if (!existsSync(path))
    return { map: new Map(), issues: [`${MAPPING_FILE} does not exist`] };
  const record: unknown = JSON.parse(readFileSync(path, "utf8"));
  const operations = isRecord(record) ? record.operations : undefined;
  if (!isRecord(operations))
    return {
      map: new Map(),
      issues: [`${MAPPING_FILE}: operations must be an object`],
    };
  const map = new Map<string, Set<string>>();
  const issues: string[] = [];
  for (const [opId, list] of Object.entries(operations)) {
    if (!isStrings(list)) {
      issues.push(`${MAPPING_FILE}: ${opId} must list workflows`);
      continue;
    }
    map.set(opId, new Set(list));
  }
  return { map, issues };
}

/** The schema a reference like `host.schema.json#/$defs/x` points to, if any. */
function schemaPointer(document: unknown, pointer: string): unknown {
  if (pointer !== "" && !pointer.startsWith("/")) return undefined;
  let node = document;
  for (const token of pointer.split("/").slice(1)) {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    node = isRecord(node) ? node[key] : undefined;
  }
  return node;
}

function schemaAt(schemas: string, ref: string): unknown {
  const [file = "", pointer = ""] = ref.split("#");
  const path = join(schemas, file);
  if (file.length === 0 || !existsSync(path)) return undefined;
  return schemaPointer(JSON.parse(readFileSync(path, "utf8")), pointer);
}

/**
 * The duty kinds `duty.maintenance` delivers: every `dutyKind` its request
 * schema offers that no other `duty.<kind>` operation in the registry
 * carries. A variant without a constant `dutyKind` of its own is an issue,
 * or the check would pass without that duty.
 */
export function maintenanceDuties(root: string): {
  duties: string[];
  issues: string[];
} {
  const schemas = join(root, "design/hub-protocol/schemas");
  const entries = listIn(join(schemas, "registry.json"), "operations").filter(
    isEntry,
  );
  const maintenance = entries.find((op) => op.kind === "duty.maintenance");
  const ref = maintenance?.requestSchemaRef;
  const event = ref ? schemaAt(schemas, ref) : undefined;
  const properties = isRecord(event) ? event.properties : undefined;
  const payload = isRecord(properties) ? properties.payload : undefined;
  const variants = isRecord(payload) ? payload.oneOf : undefined;
  const where = `registry.json: duty.maintenance's request schema ${ref ?? "(none)"}`;
  const issues: string[] = [];
  const offered = (Array.isArray(variants) ? variants : []).flatMap(
    (variant, index) => {
      const fields = isRecord(variant) ? variant.properties : undefined;
      const duty = isRecord(fields) ? fields.dutyKind : undefined;
      const kind = isRecord(duty) ? duty.const : undefined;
      if (typeof kind === "string") return [kind];
      issues.push(`${where} names no constant dutyKind in variant ${index}`);
      return [];
    },
  );
  const own = new Set(entries.map((op) => op.kind));
  const duties = offered.filter((kind) => !own.has(`duty.${kind}`));
  if (duties.length === 0)
    issues.push(`${where} offers no maintenance duty kinds`);
  return { duties, issues };
}

/** The registry, schemas, workflow inventory and mapping under `root`. */
export function loadProtocol(root: string): Protocol {
  const schemas = join(root, "design/hub-protocol/schemas");
  const operations = listIn(join(schemas, "registry.json"), "operations");
  const workflows = listIn(
    join(root, "design/hub-parity/workflows.json"),
    "workflows",
  );
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  const issues: string[] = [];
  const { schemaIdByFile, schemaDocsByFile } = registerSchemas(
    schemas,
    ajv,
    issues,
  );
  const entries = operations.filter(isEntry);
  if (entries.length === 0 || entries.length !== operations.length)
    issues.push("registry.json: every operation needs its identity");
  const registry = new Map(entries.map((op) => [op.opId, op]));
  const workflowIds = new Set(
    workflows.flatMap((w) =>
      isRecord(w) && typeof w.id === "string" ? [w.id] : [],
    ),
  );
  const { signatures, issues: signatureIssues } = readSignatures(root);
  issues.push(...signatureIssues);
  const mapping = loadMapping(root);
  issues.push(...mapping.issues);
  const maintenance = maintenanceDuties(root);
  issues.push(...maintenance.issues);
  for (const [opId, relying] of mapping.map) {
    if (!registry.has(opId))
      issues.push(`${MAPPING_FILE}: ${opId} is not in the operation registry`);
    for (const workflow of relying)
      if (!workflowIds.has(workflow))
        issues.push(
          `${MAPPING_FILE}: ${opId} names workflow ${workflow}, which is not in the inventory`,
        );
  }
  const validate = (ref: string, body: unknown): string[] | undefined => {
    const [file, pointer] = ref.split("#");
    const id = schemaIdByFile.get(file ?? "");
    const check = id ? ajv.getSchema(`${id}#${pointer ?? ""}`) : undefined;
    if (!check) return undefined;
    return check(body) ? [] : [ajv.errorsText(check.errors)];
  };
  const docsById = new Map(
    [...schemaIdByFile].map(([file, id]) => [id, schemaDocsByFile.get(file)]),
  );
  const lookup = (ref: string) => {
    const [file = "", pointer = ""] = ref.split("#");
    const id = schemaIdByFile.get(file) ?? file;
    const schema = schemaPointer(docsById.get(id), pointer);
    return isRecord(schema) ? { schema, ref: `${id}#${pointer}` } : undefined;
  };
  return {
    registry,
    signatures,
    workflows: workflowIds,
    operationWorkflows: mapping.map,
    validate,
    validateExpected: (ref, value) =>
      expectedSchema(ref, value, lookup, validate),
    maintenanceDuties: maintenance.duties,
    issues,
  };
}

/** The anchors GitHub gives a Markdown document's headings. */
export function anchors(markdown: string): Set<string> {
  const found = new Set<string>();
  for (const [, text] of markdown.matchAll(/^#{1,6} +(\S.*)$/gmu))
    found.add(
      (text ?? "")
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N} _-]/gu, "")
        .replace(/ /gu, "-"),
    );
  return found;
}

function sourceIssues(c: ContractCase, root: string): string[] {
  const [file = "", anchor] = c.source.split("#");
  const path = join(root, file);
  if (!existsSync(path)) return [`${c.id}: source ${file} does not exist`];
  if (anchor === undefined) return [];
  return anchors(readFileSync(path, "utf8")).has(anchor)
    ? []
    : [`${c.id}: source ${file} has no heading #${anchor}`];
}

/** How a case's operation differs from its registry entry. */
function identityIssues(c: ContractCase, entry: RegistryEntry): string[] {
  return (["kind", "version", "audience"] as const)
    .filter((key) => entry[key] !== c.operation[key])
    .map(
      (key) =>
        `${c.id}: ${c.operation.opId} ${key} is ${String(entry[key])} in the registry, ${String(c.operation[key])} in the case`,
    );
}

/** How a case's workflows depart from the inventory and operation mapping. */
function workflowIssues(c: ContractCase, protocol: Protocol): string[] {
  const opId = c.operation.opId;
  const relying = protocol.operationWorkflows.get(opId);
  if (relying === undefined)
    return [`${c.id}: ${opId} has no workflows in the operation mapping`];
  return [
    ...c.workflows
      .filter((workflow) => !protocol.workflows.has(workflow))
      .map(
        (workflow) => `${c.id}: workflow ${workflow} is not in the inventory`,
      ),
    ...c.workflows
      .filter(
        (workflow) =>
          protocol.workflows.has(workflow) && !relying.has(workflow),
      )
      .map(
        (workflow) => `${c.id}: workflow ${workflow} does not rely on ${opId}`,
      ),
    ...[...relying]
      .filter((workflow) => !c.workflows.includes(workflow))
      .map(
        (workflow) =>
          `${c.id}: missing workflow ${workflow} that relies on ${opId}`,
      ),
  ];
}

/** How a case's request departs from its operation's request schema. */
function requestIssues(
  c: ContractCase,
  protocol: Protocol,
  entry: RegistryEntry,
): string[] {
  const ref = entry.requestSchemaRef;
  if (!ref) return [];
  const errors = protocol.validate(ref, c.request.body);
  if (errors === undefined) return [`${c.id}: no schema ${ref}`];
  const hostile = expectedCode(c) === "invalid-request";
  if (errors.length > 0 && !hostile)
    return [`${c.id}: request breaks ${ref}: ${errors.join("; ")}`];
  if (errors.length === 0 && hostile)
    return [`${c.id}: request meant to be invalid passes ${ref}`];
  return [];
}

/** The signature's own schemas and route, including signatures sharing an operation ID. */
export function registryEntry(
  c: ContractCase,
  protocol: Protocol,
): RegistryEntry | undefined {
  const parent = protocol.registry.get(c.operation.opId);
  const route = c.request.route;
  if (!route || !parent) return parent;
  const { opId, kind, audience } = c.operation;
  const onRoute = protocol.signatures.filter((signature) =>
    signature.endpoints.some(
      (endpoint) => endpoint.route === route && endpoint.listener === audience,
    ),
  );
  if (parent.route === "retired" && onRoute.length === 0) return parent;
  const signature = onRoute.find(
    (s) =>
      s.opId === opId &&
      (s.name === kind || (s.suboperation && s.routeName === kind)),
  );
  if (!signature) return undefined;
  return { ...signature, kind, route, audience };
}

/** The registered request carrying a Hub-to-host delivery, or the case itself. */
export function wireEntry(
  c: ContractCase,
  protocol: Protocol,
): WireEntry | undefined {
  const entry = registryEntry(c, protocol);
  const event = protocol.signatures.find(
    (s) =>
      s.opId === c.operation.opId &&
      s.endpoints.some(
        (e) =>
          e.route === entry?.route &&
          e.listener === c.operation.audience &&
          e.direction === "hub-to-client",
      ),
  );
  if (!event?.requestKind) return entry;
  const carrier = protocol.signatures.find(
    (s) =>
      s.endpoints.some(
        (e) =>
          e.route === entry?.route &&
          e.listener === c.operation.audience &&
          e.direction === "client-to-hub",
      ) &&
      s.events.some(
        (message) =>
          message.kind === event.requestKind &&
          message.schemaRef === event.requestSchemaRef,
      ),
  );
  return carrier && entry
    ? {
        ...carrier,
        route: entry.route,
        kind: carrier.name,
        audience: entry.audience,
      }
    : entry;
}

function expectedWireIssues(
  c: ContractCase,
  protocol: Protocol,
  label: string,
  ref: string,
  value: unknown,
): string[] {
  const { matcherIssues, violations } = protocol.validateExpected(ref, value);
  if (matcherIssues.length > 0)
    return matcherIssues.map(
      (issue) => `${c.id}: expected ${label} against ${ref}: ${issue}`,
    );
  if (violations === undefined) return [`${c.id}: no schema ${ref}`];
  return violations.map(
    (issue) => `${c.id}: expected ${label} breaks ${ref}: ${issue}`,
  );
}

function expectedReplyIssues(
  c: ContractCase,
  protocol: Protocol,
  entry: WireEntry | undefined,
  kind: unknown,
): string[] {
  if (entry?.replySchemaRef === undefined || entry.replyKind !== kind)
    return [
      `${c.id}: expected reply ${String(kind)} is not a reply of ${c.operation.opId}`,
    ];
  return expectedWireIssues(
    c,
    protocol,
    "reply",
    entry.replySchemaRef,
    c.expect.reply,
  );
}

function expectedEventIssues(
  c: ContractCase,
  protocol: Protocol,
  schemas: ReadonlyMap<string, string>,
  event: unknown,
): string[] {
  const kind = isRecord(event) ? event.kind : undefined;
  if (typeof kind !== "string")
    return [`${c.id}: expected event must name its kind`];
  const ref = schemas.get(kind);
  if (ref === undefined)
    return [
      `${c.id}: expected event ${kind} is not a feed event of ${c.operation.opId}`,
    ];
  return expectedWireIssues(c, protocol, "event", ref, event);
}

function expectedEvents(reply: Record<string, unknown> | undefined): unknown[] {
  const events = isRecord(reply?.payload) ? reply.payload.events : undefined;
  return Array.isArray(events) ? events : [];
}

function deliveredKind(event: unknown): unknown[] {
  if (
    !isRecord(event) ||
    event.kind !== "duty.offered" ||
    !isRecord(event.payload)
  )
    return [];
  return [event.payload.dutyKind];
}

function missingDeliveryIssues(
  c: ContractCase,
  kind: string,
  maintenance: readonly string[],
  events: readonly unknown[],
): string[] {
  const kinds = kind === "maintenance" ? maintenance : [kind];
  const delivered = new Set(events.flatMap(deliveredKind));
  const missing = kinds.filter((duty) => !delivered.has(duty));
  return missing.length === 0
    ? []
    : [
        `${c.id}: missing expected deliveries for ${c.operation.kind}: ${missing.join(", ")}`,
      ];
}

/** Expected duty replies, feed events and coverage must agree with the protocol. */
export function deliveryIssues(
  c: ContractCase,
  maintenance: readonly string[],
  protocol: Protocol,
): string[] {
  if (!c.operation.kind.startsWith("duty.")) return [];
  const kind = c.operation.kind.slice("duty.".length);
  const reply = isRecord(c.expect.reply) ? c.expect.reply : undefined;
  const events = expectedEvents(reply);
  const entry = wireEntry(c, protocol);
  const schemas = new Map(
    entry?.events?.map((event) => [event.kind, event.schemaRef] as const),
  );
  return [
    ...expectedReplyIssues(c, protocol, entry, reply?.kind),
    ...events.flatMap((event) =>
      expectedEventIssues(c, protocol, schemas, event),
    ),
    ...missingDeliveryIssues(c, kind, maintenance, events),
  ];
}

/** How a case's mapping to the protocol and workflows fails, if it does. */
export function mappingIssues(
  c: ContractCase,
  protocol: Protocol,
  root: string,
): string[] {
  const entry = registryEntry(c, protocol);
  if (!entry) {
    const { opId, audience } = c.operation;
    return protocol.registry.has(opId)
      ? [
          `${c.id}: ${opId} has no matching signature at ${c.request.route} on ${audience}`,
        ]
      : [`${c.id}: ${opId} is not in the registry`];
  }
  return [
    ...identityIssues(c, entry),
    ...workflowIssues(c, protocol),
    ...sourceIssues(c, root),
    ...requestIssues(c, protocol, wireEntry(c, protocol) ?? entry),
    ...deliveryIssues(c, protocol.maintenanceDuties, protocol),
  ];
}

/** The coded failure a case expects, if it expects one. */
export function expectedCode(c: ContractCase): string | undefined {
  const reply = c.expect.reply;
  const payload = isRecord(reply) ? reply.payload : undefined;
  const code = isRecord(payload) ? payload.code : undefined;
  return typeof code === "string" ? code : undefined;
}
