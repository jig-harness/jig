// Scope: extracts a deterministic, self-contained wire-contract snapshot of
// every hub-machine route (dispatcher, integration runtime, `jig hub` CLI and
// MCP client), covering both `packages/protocol/src/contract/` and the routes
// beside the frozen contract in `packages/protocol/src/`.
import { createHash } from "node:crypto";
import { isRecord } from "../../../lib/record.ts";
import { bindingPlan } from "../../../packages/protocol/scripts/contract/bindings.ts";
import { jsonForm } from "../../../packages/protocol/scripts/contract/json.ts";
import type { RouteBinding } from "../../../packages/protocol/src/contract/binding-runtime.ts";
import {
  type ContractDocument,
  DOCUMENTS,
  type Registry,
  registry,
} from "../../../packages/protocol/src/contract/index.ts";
import * as contractEntry from "../../../packages/protocol/src/contract/opt-in.ts";
import * as healthTotals from "../../../packages/protocol/src/health-totals.ts";
import {
  extendHostHelloV2Schema,
  HOST_BESIDE_ROUTES,
  HOST_HELLO_V2_SPEC,
} from "../../../packages/protocol/src/host-beside-routes.ts";
import {
  BESIDE_ROUTES,
  TOKEN_ONLY_ROUTES,
} from "../../../packages/protocol/src/token-calls.ts";
import * as topicCalls from "../../../packages/protocol/src/topic-calls.ts";
import * as workRounds from "../../../packages/protocol/src/work-rounds.ts";
import {
  type ContractGates,
  type ContractSnapshot,
  type EndpointSnapshot,
  HubCompatError,
  type JsonSchema,
  type MessageSnapshot,
  type RouteSnapshot,
  type SnapshotKind,
} from "./types.ts";

/** Audience bindings representing machines that reach the hub over the network. */
const MACHINE_BINDINGS = new Set(["host", "integration", "cli", "mcp"]);

const ERROR_REF = "common.schema.json#/$defs/errorEnvelope";
const STRIPPED_ANNOTATIONS = new Set([
  "$schema",
  "$id",
  "title",
  "description",
  "$comment",
]);
const LITERAL_KEYS = new Set(["const", "enum", "default", "examples"]);
const MAP_KEYS = new Set([
  "properties",
  "$defs",
  "patternProperties",
  "dependentSchemas",
]);

function compareUnits(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function constTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number")
    return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function impliedType(type: unknown, constant: unknown): boolean {
  return (
    type === constTypeOf(constant) ||
    (type === "number" && constTypeOf(constant) === "integer")
  );
}

type NodePos = "schema" | "map" | "literal";

function nextPos(pos: NodePos, key: string): NodePos {
  if (pos === "literal") return "literal";
  if (pos === "map") return "schema";
  if (LITERAL_KEYS.has(key)) return "literal";
  return MAP_KEYS.has(key) ? "map" : "schema";
}

function canonicalizeField(
  key: string,
  child: unknown,
  currentFile: string,
  pos: NodePos,
): unknown {
  if (
    pos === "schema" &&
    key === "$ref" &&
    typeof child === "string" &&
    child.startsWith("#/$defs/") &&
    currentFile !== ""
  ) {
    return `${currentFile}${child}`;
  }
  if (pos === "schema" && key === "required" && Array.isArray(child)) {
    return [...child].sort((a, b) => compareUnits(String(a), String(b)));
  }
  return canonicalizeSchema(child, currentFile, nextPos(pos, key));
}

function canonicalizeSchema(
  value: unknown,
  currentFile = "",
  pos: NodePos = "schema",
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeSchema(item, currentFile, pos));
  }
  if (!isRecord(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort(compareUnits)) {
    if (pos === "schema" && STRIPPED_ANNOTATIONS.has(key)) continue;
    copy[key] = canonicalizeField(key, value[key], currentFile, pos);
  }
  if (
    pos === "schema" &&
    Object.hasOwn(copy, "const") &&
    impliedType(copy.type, copy.const)
  ) {
    delete copy.type;
  }
  return copy;
}

function collectRefs(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, out);
    return;
  }
  if (!isRecord(value)) return;
  if (typeof value.$ref === "string") out.add(value.$ref);
  for (const [key, child] of Object.entries(value)) {
    if (!LITERAL_KEYS.has(key)) collectRefs(child, out);
  }
}

function compileDefinitions(
  documents: readonly ContractDocument[],
): Record<string, JsonSchema> {
  const problems: string[] = [];
  const all: Record<string, JsonSchema> = {};
  for (const doc of documents) {
    for (const [name, schema] of Object.entries(doc.definitions)) {
      const raw = jsonForm(schema, `${doc.file}#/$defs/${name}`, problems);
      all[`${doc.file}#/$defs/${name}`] = canonicalizeSchema(
        raw,
        doc.file,
      ) as JsonSchema;
    }
  }
  if (problems.length > 0) {
    throw new HubCompatError(
      `failed to compile contract schemas:\n${problems.join("\n")}`,
    );
  }
  return all;
}

function mergeEndpoints(
  a: readonly EndpointSnapshot[],
  b: readonly EndpointSnapshot[],
): EndpointSnapshot[] {
  const seen = new Map<string, EndpointSnapshot>();
  for (const ep of [...a, ...b]) {
    const key = `${ep.listener}|${ep.method}|${ep.path}|${ep.direction}|${ep.mcpTool ?? ""}`;
    if (!seen.has(key)) seen.set(key, ep);
  }
  return [...seen.entries()]
    .sort(([ka], [kb]) => compareUnits(ka, kb))
    .map(([, ep]) => ep);
}

function mergeMessages(
  a: readonly MessageSnapshot[],
  b: readonly MessageSnapshot[],
): MessageSnapshot[] {
  const byKind = new Map<string, MessageSnapshot>();
  for (const msg of [...a, ...b]) {
    if (!byKind.has(msg.kind)) byKind.set(msg.kind, msg);
  }
  return [...byKind.entries()]
    .sort(([ka], [kb]) => compareUnits(ka, kb))
    .map(([, msg]) => msg);
}

function addRoute(
  routes: Map<string, RouteSnapshot>,
  incoming: RouteSnapshot,
): void {
  const key = `${incoming.name}@v${incoming.version}`;
  const existing = routes.get(key);
  if (existing === undefined) {
    routes.set(key, {
      ...incoming,
      audiences: [...incoming.audiences].sort(compareUnits),
      endpoints: mergeEndpoints([], incoming.endpoints),
      replies: mergeMessages([], incoming.replies),
      deliveries: mergeMessages([], incoming.deliveries),
    });
    return;
  }
  const audiences = [
    ...new Set([...existing.audiences, ...incoming.audiences]),
  ].sort(compareUnits);
  const req = existing.request ?? incoming.request;
  routes.set(key, {
    ...existing,
    audiences,
    endpoints: mergeEndpoints(existing.endpoints, incoming.endpoints),
    ...(req !== undefined ? { request: req } : {}),
    replies: mergeMessages(existing.replies, incoming.replies),
    deliveries: mergeMessages(existing.deliveries, incoming.deliveries),
  });
}

function schemaOfMessage(
  routeName: string,
  msg: RouteBinding["replies"][number],
): MessageSnapshot {
  if (!msg.schema) {
    throw new HubCompatError(
      `route ${routeName} message ${msg.kind} has no JSON Schema attached`,
    );
  }
  return {
    kind: msg.kind,
    schema: canonicalizeSchema(msg.schema()) as JsonSchema,
  };
}

function addBesideRoute(
  routes: Map<string, RouteSnapshot>,
  route: RouteBinding,
  audience: string,
  listenerFilter: string,
): void {
  const endpoints = route.endpoints.filter(
    (e) => e.listener === listenerFilter,
  );
  if (endpoints.length === 0) return;
  const replies: MessageSnapshot[] = [
    ...route.replies.map((m) => schemaOfMessage(route.name, m)),
    { kind: "error", schema: { $ref: ERROR_REF } },
  ];
  const deliveries = route.deliveries.map((m) =>
    schemaOfMessage(route.name, m),
  );
  addRoute(routes, {
    name: route.name,
    version: route.version,
    audiences: [audience],
    endpoints,
    ...(route.bodiless ? { bodiless: true as const } : {}),
    ...(route.request
      ? { request: schemaOfMessage(route.name, route.request) }
      : {}),
    replies,
    deliveries,
  });
}

export interface SnapshotMeta {
  readonly id: string;
  readonly kind: SnapshotKind;
  readonly commit: string;
  readonly releasedAt: string;
}

export interface GateSources {
  readonly signInCapabilities?: readonly string[];
  readonly headerModules: readonly Readonly<Record<string, unknown>>[];
}

function collectHeaders(
  modules: readonly Readonly<Record<string, unknown>>[],
): string[] {
  const found = new Set<string>();
  for (const mod of modules) {
    for (const [key, value] of Object.entries(mod)) {
      if (
        key.endsWith("_HEADER") &&
        typeof value === "string" &&
        value.trim().length > 0
      ) {
        found.add(value.toLowerCase());
      }
    }
  }
  return [...found].sort(compareUnits);
}

function collectCapabilities(
  allDefs: Readonly<Record<string, JsonSchema>>,
  signInCapabilities: readonly string[],
): string[] {
  const found = new Set<string>(signInCapabilities);
  const viewerCap = allDefs["common.schema.json#/$defs/viewerCapability"];
  if (isRecord(viewerCap) && Array.isArray(viewerCap.enum)) {
    for (const val of viewerCap.enum) {
      if (typeof val === "string") found.add(val);
    }
  }
  return [...found].sort(compareUnits);
}

function collectVersions(
  routes: Readonly<Record<string, RouteSnapshot>>,
): Record<string, number[]> {
  const byName = new Map<string, Set<number>>();
  for (const route of Object.values(routes)) {
    const set = byName.get(route.name) ?? new Set<number>();
    set.add(route.version);
    byName.set(route.name, set);
  }
  const out: Record<string, number[]> = {};
  for (const name of [...byName.keys()].sort(compareUnits)) {
    const set = byName.get(name);
    if (set !== undefined) out[name] = [...set].sort((a, b) => a - b);
  }
  return out;
}

function addContractBindingRoutes(
  routes: Map<string, RouteSnapshot>,
  documents: readonly ContractDocument[],
  reg: Registry,
): void {
  const { bindings, problems } = bindingPlan(documents, reg);
  if (problems.length > 0) {
    throw new HubCompatError(
      `contract binding plan failed:\n${problems.join("\n")}`,
    );
  }
  for (const binding of bindings) {
    if (!MACHINE_BINDINGS.has(binding.declaration.name)) continue;
    for (const r of binding.routes) {
      addRoute(routes, {
        name: r.name,
        version: r.version,
        audiences: [binding.declaration.name],
        endpoints: r.endpoints,
        ...(r.bodiless ? { bodiless: true as const } : {}),
        ...(r.request
          ? {
              request: {
                kind: r.request.kind,
                schema: { $ref: r.request.schemaRef },
              },
            }
          : {}),
        replies: r.replies.map((m) => ({
          kind: m.kind,
          schema: { $ref: m.schemaRef },
        })),
        deliveries: r.deliveries.map((m) => ({
          kind: m.kind,
          schema: { $ref: m.schemaRef },
        })),
      });
    }
  }
}

function addHostHelloV2Route(
  routes: Map<string, RouteSnapshot>,
  allDefs: Readonly<Record<string, JsonSchema>>,
  hostHelloV2: {
    installedSchema: () => Record<string, unknown>;
    rolloutSchema: () => Record<string, unknown>;
  },
): void {
  const baseReq = allDefs["identity.schema.json#/$defs/hostHelloRequest"];
  const baseRep = allDefs["identity.schema.json#/$defs/hostHelloReply"];
  if (!isRecord(baseReq) || !isRecord(baseRep)) {
    throw new HubCompatError(
      "identity.schema.json missing hostHelloRequest or hostHelloReply for host.hello@v2",
    );
  }
  const reqV2 = canonicalizeSchema(
    extendHostHelloV2Schema(
      baseReq,
      "installed",
      canonicalizeSchema(hostHelloV2.installedSchema()) as Record<
        string,
        unknown
      >,
    ),
  ) as JsonSchema;
  const repV2 = canonicalizeSchema(
    extendHostHelloV2Schema(
      baseRep,
      "rollout",
      canonicalizeSchema(hostHelloV2.rolloutSchema()) as Record<
        string,
        unknown
      >,
    ),
  ) as JsonSchema;
  addRoute(routes, {
    name: "host.hello",
    version: 2,
    audiences: ["host"],
    endpoints: [
      {
        method: "POST",
        path: HOST_HELLO_V2_SPEC.path,
        listener: "host",
        direction: "client-to-hub",
      },
    ],
    request: { kind: "host.hello", schema: reqV2 },
    replies: [
      { kind: "host.hello", schema: repV2 },
      { kind: "error", schema: { $ref: ERROR_REF } },
    ],
    deliveries: [],
  });
}

function countSubSchemas(
  node: unknown,
  counts: Map<string, number>,
  pos: NodePos = "schema",
): void {
  if (Array.isArray(node)) {
    for (const item of node) countSubSchemas(item, counts, pos);
    return;
  }
  if (!isRecord(node)) return;
  if (pos === "schema" && typeof node.$ref !== "string") {
    const serialized = JSON.stringify(node);
    if (serialized.length >= 120) {
      counts.set(serialized, (counts.get(serialized) ?? 0) + 1);
    }
  }
  for (const [key, child] of Object.entries(node)) {
    countSubSchemas(child, counts, nextPos(pos, key));
  }
}

function rewriteSubSchemas(
  node: unknown,
  sharedByText: ReadonlyMap<string, string>,
  sharedDefs: Record<string, JsonSchema>,
  pos: NodePos = "schema",
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) =>
      rewriteSubSchemas(item, sharedByText, sharedDefs, pos),
    );
  }
  if (!isRecord(node)) return node;
  const ref =
    pos === "schema" && typeof node.$ref !== "string"
      ? sharedByText.get(JSON.stringify(node))
      : undefined;
  const rebuilt: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(node)) {
    rebuilt[key] = rewriteSubSchemas(
      child,
      sharedByText,
      sharedDefs,
      nextPos(pos, key),
    );
  }
  if (ref === undefined) return rebuilt;
  if (!Object.hasOwn(sharedDefs, ref)) sharedDefs[ref] = rebuilt as JsonSchema;
  return { $ref: ref };
}

function deduplicateRouteSchemas(routes: Map<string, RouteSnapshot>): {
  dedupedRoutes: Map<string, RouteSnapshot>;
  sharedDefs: Record<string, JsonSchema>;
} {
  const counts = new Map<string, number>();
  for (const route of routes.values()) {
    if (route.request) countSubSchemas(route.request.schema, counts);
    for (const m of route.replies) countSubSchemas(m.schema, counts);
    for (const m of route.deliveries) countSubSchemas(m.schema, counts);
  }
  const sharedByText = new Map<string, string>();
  for (const [serialized, count] of counts) {
    if (count < 2) continue;
    const digest = createHash("sha256")
      .update(serialized)
      .digest("hex")
      .slice(0, 12);
    sharedByText.set(serialized, `shared#/$defs/d_${digest}`);
  }
  const sharedDefs: Record<string, JsonSchema> = {};
  const dedupedRoutes = new Map<string, RouteSnapshot>();
  const rewrite = (schema: JsonSchema) =>
    rewriteSubSchemas(schema, sharedByText, sharedDefs) as JsonSchema;
  for (const [key, route] of routes) {
    dedupedRoutes.set(key, {
      ...route,
      ...(route.request
        ? {
            request: {
              ...route.request,
              schema: rewrite(route.request.schema),
            },
          }
        : {}),
      replies: route.replies.map((m) => ({ ...m, schema: rewrite(m.schema) })),
      deliveries: route.deliveries.map((m) => ({
        ...m,
        schema: rewrite(m.schema),
      })),
    });
  }
  return { dedupedRoutes, sharedDefs };
}

function collectReachableDefs(
  routes: Map<string, RouteSnapshot>,
  mergedDefs: Readonly<Record<string, JsonSchema>>,
): Record<string, JsonSchema> {
  const reachable = new Set<string>();
  const queue: string[] = [];
  const enqueueFrom = (node: unknown) => {
    const refs = new Set<string>();
    collectRefs(node, refs);
    for (const ref of refs) {
      if (!reachable.has(ref) && Object.hasOwn(mergedDefs, ref)) {
        reachable.add(ref);
        queue.push(ref);
      }
    }
  };
  for (const route of routes.values()) {
    if (route.request) enqueueFrom(route.request.schema);
    for (const m of route.replies) enqueueFrom(m.schema);
    for (const m of route.deliveries) enqueueFrom(m.schema);
  }
  while (queue.length > 0) {
    const ref = queue.pop();
    if (ref !== undefined) enqueueFrom(mergedDefs[ref]);
  }
  const definitions: Record<string, JsonSchema> = {};
  for (const ref of [...reachable].sort(compareUnits)) {
    const def = mergedDefs[ref];
    if (def !== undefined) definitions[ref] = def;
  }
  return definitions;
}

export function buildSnapshotFromSources(
  meta: SnapshotMeta,
  documents: readonly ContractDocument[],
  reg: Registry,
  cliBesideRoutes: readonly RouteBinding[],
  hostBesideRoutes: readonly RouteBinding[],
  hostHelloV2?: {
    installedSchema: () => Record<string, unknown>;
    rolloutSchema: () => Record<string, unknown>;
  },
  gateSources?: GateSources,
): ContractSnapshot {
  const allDefs = compileDefinitions(documents);
  const routes = new Map<string, RouteSnapshot>();
  addContractBindingRoutes(routes, documents, reg);
  for (const route of cliBesideRoutes)
    addBesideRoute(routes, route, "cli", "feed");
  for (const route of hostBesideRoutes)
    addBesideRoute(routes, route, "host", "host");
  if (hostHelloV2 !== undefined)
    addHostHelloV2Route(routes, allDefs, hostHelloV2);

  const { dedupedRoutes, sharedDefs } = deduplicateRouteSchemas(routes);
  const definitions = collectReachableDefs(dedupedRoutes, {
    ...allDefs,
    ...sharedDefs,
  });
  const sortedRoutes: Record<string, RouteSnapshot> = {};
  for (const key of [...dedupedRoutes.keys()].sort(compareUnits)) {
    const route = dedupedRoutes.get(key);
    if (route !== undefined) sortedRoutes[key] = route;
  }
  const gates: ContractGates = {
    capabilities: collectCapabilities(
      allDefs,
      gateSources?.signInCapabilities ?? [],
    ),
    headers: collectHeaders(gateSources?.headerModules ?? []),
    versions: collectVersions(sortedRoutes),
  };

  return {
    schemaVersion: 1,
    id: meta.id,
    kind: meta.kind,
    commit: meta.commit,
    releasedAt: meta.releasedAt,
    gates,
    definitions,
    routes: sortedRoutes,
  };
}

/** Extract the complete hub-machine contract snapshot from the current checkout. */
export function extractCurrentSnapshot(meta: SnapshotMeta): ContractSnapshot {
  return buildSnapshotFromSources(
    meta,
    DOCUMENTS,
    registry,
    [...Object.values(BESIDE_ROUTES), ...Object.values(TOKEN_ONLY_ROUTES)],
    HOST_BESIDE_ROUTES,
    {
      installedSchema: HOST_HELLO_V2_SPEC.installedSchema,
      rolloutSchema: HOST_HELLO_V2_SPEC.rolloutSchema,
    },
    {
      signInCapabilities: contractEntry.SIGN_IN_CAPABILITIES,
      headerModules: [contractEntry, healthTotals, workRounds, topicCalls],
    },
  );
}
