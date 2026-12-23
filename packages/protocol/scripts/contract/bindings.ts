// Scope: the audience bindings the contract generates. Each binding takes the
// registry routes its declaration admits (src/contract/bindings.ts), merges
// the endpoints of one call, and is written as its own module that imports
// only the validators its routes name, so one client's bundle never holds
// another's routes. The generator refuses a binding that reaches a listener
// it must not, a declaration naming an unknown operation, a route no
// binding's rules admit, a schema without a message kind that is not listed
// as unbound, and two routes of one binding sharing a name.
import {
  BINDINGS,
  type BindingDeclaration,
  REQUIRED_CAPABILITIES,
  UNBOUND,
  VIEWER_LISTENERS,
} from "../../src/contract/bindings.ts";
import type { ContractDocument, Registry } from "../../src/contract/index.ts";
import type { OperationEntry } from "../../src/contract/registry/entry.ts";
import { pascal } from "./json.ts";

/** A message by kind and the definition it refers to. */
interface Ref {
  kind: string;
  schemaRef: string;
}

interface Endpoint {
  method: string;
  path: string;
  listener: string;
  direction: string;
  mcpTool?: string;
}

/** One route of one binding, as the generator writes it. */
export interface PlannedRoute {
  name: string;
  opIds: string[];
  endpoints: Endpoint[];
  version: number;
  idempotencyClass: string;
  /** Any one of these viewer capabilities admits the call. */
  capabilities?: string[];
  /** A call that sends no body (`GET /health`): its route has replies but no request. */
  bodiless?: true;
  request?: Ref;
  replies: Ref[];
  deliveries: Ref[];
}

export interface PlannedBinding {
  declaration: BindingDeclaration;
  routes: PlannedRoute[];
}

/** One registry route on one listener, before any binding takes it. */
interface Candidate extends Omit<PlannedRoute, "endpoints" | "opIds"> {
  opId: string;
  direction: string;
  endpoint: Endpoint;
  /** Schemas the entry names without a message kind. */
  unkinded: string[];
}

/** Listeners a client reaches; a message-bearing route on one must be in some binding. */
const CLIENT_LISTENERS = new Set(["feed", "auth", "host", "local"]);

/** A call's method and path, with no trailing space on a local channel. */
const endpointAt = (endpoint: { method: string; path: string }): string =>
  [endpoint.method, endpoint.path].filter(Boolean).join(" ");

/** `POST /v1/epoch` → method and path; `stdio` and `admin-cli` are local channels. */
function endpointOf(
  route: string,
  listener: string,
  direction: string,
  mcpTool?: string,
): Endpoint {
  const [method, ...rest] = route.split(" ");
  const endpoint =
    rest.length > 0 && /^[A-Z]+$/.test(method ?? "")
      ? { method: method as string, path: rest.join(" "), listener, direction }
      : { method: route, path: "", listener, direction };
  return mcpTool === undefined ? endpoint : { ...endpoint, mcpTool };
}

type Messages = Pick<
  OperationEntry,
  "requestKind" | "requestSchemaRef" | "replyKind" | "replySchemaRef"
>;

const ref = (kind?: string, schemaRef?: string): Ref[] =>
  kind !== undefined && schemaRef !== undefined ? [{ kind, schemaRef }] : [];

/** The messages one registry entry carries, with a delivery's message moved to `deliveries`. */
function messagesOf(
  entry: Messages,
  direction: string,
  extra: { alternates: Ref[]; events: Ref[] },
): Pick<PlannedRoute, "request" | "replies" | "deliveries"> {
  const request = ref(entry.requestKind, entry.requestSchemaRef);
  const reply = ref(entry.replyKind, entry.replySchemaRef);
  if (direction === "hub-to-client")
    return { replies: [], deliveries: [...request, ...reply, ...extra.events] };
  const out = {
    replies: [...reply, ...extra.alternates],
    deliveries: extra.events,
  };
  return request[0] === undefined ? out : { ...out, request: request[0] };
}

/** The schemas an entry names without the message kind that would carry them. */
const unkinded = (entry: Messages): string[] => [
  ...(entry.requestKind === undefined && entry.requestSchemaRef
    ? [entry.requestSchemaRef]
    : []),
  ...(entry.replyKind === undefined && entry.replySchemaRef
    ? [entry.replySchemaRef]
    : []),
];

function candidatesOf(op: OperationEntry): Candidate[] {
  const out: Candidate[] = [];
  const add = (
    entry: Messages & {
      route: string;
      audience: string;
      direction: string;
      idempotencyClass: string;
      bindings?: OperationEntry["bindings"];
    },
    extra: { alternates: Ref[]; events: Ref[] },
  ) => {
    const endpoints = entry.bindings ?? [
      {
        route: entry.route,
        audience: entry.audience,
        direction: entry.direction,
      },
    ];
    for (const b of endpoints)
      out.push({
        opId: op.opId,
        name: entry.requestKind ?? op.kind,
        direction: b.direction,
        endpoint: endpointOf(
          b.route,
          b.audience,
          b.direction,
          "mcpTool" in b ? b.mcpTool : undefined,
        ),
        version: op.version,
        idempotencyClass: entry.idempotencyClass,
        unkinded: unkinded(entry),
        ...messagesOf(entry, b.direction, extra),
      });
  };
  add(op, {
    alternates: (op.alternateReplies ?? []).map((r) => ({ ...r })),
    events: (op.feedEvents ?? []).map((r) => ({ ...r })),
  });
  for (const sub of op.subOperations ?? [])
    add(sub, { alternates: [], events: [] });
  return out;
}

const carriesMessages = (c: Candidate): boolean =>
  c.request !== undefined || c.replies.length + c.deliveries.length > 0;

function admits(decl: BindingDeclaration, c: Candidate): boolean {
  if (!decl.listeners.includes(c.endpoint.listener)) return false;
  if (!decl.directions.includes(c.direction)) return false;
  if ((decl.mcp === "only") !== (c.endpoint.mcpTool !== undefined))
    return false;
  if (decl.operations && !decl.operations.includes(c.opId)) return false;
  return !decl.exclude?.includes(c.opId);
}

/** The part of a route that two endpoints of one call must share. */
const shape = (r: Omit<PlannedRoute, "endpoints" | "opIds">): string =>
  JSON.stringify([
    r.version,
    r.idempotencyClass,
    r.capabilities ?? null,
    r.bodiless ?? false,
    r.request ?? null,
    r.replies,
    r.deliveries,
  ]);

/**
 * One candidate as a route: a call that declares a reply may also be answered
 * with the error envelope; a notice (a request with no reply) is answered by
 * nothing; a viewer listener's capabilities apply only there.
 */
function plannedRoute(
  c: Omit<Candidate, "opId" | "endpoint" | "direction" | "unkinded">,
  opId: string,
  endpoint: Endpoint,
  errorFrame: Ref,
): PlannedRoute {
  const capabilities = VIEWER_LISTENERS.includes(endpoint.listener)
    ? REQUIRED_CAPABILITIES[opId]
    : undefined;
  const bodiless = c.request === undefined && c.replies.length > 0;
  return {
    ...c,
    ...(capabilities === undefined ? {} : { capabilities: [...capabilities] }),
    ...(bodiless ? { bodiless: true as const } : {}),
    replies: c.replies.length > 0 ? [...c.replies, errorFrame] : [],
    opIds: [opId],
    endpoints: [endpoint],
  };
}

function checkBodilessRoutes(
  decl: BindingDeclaration,
  routes: Iterable<PlannedRoute>,
  problems: string[],
): void {
  const bodiless = new Map<string, PlannedRoute>();
  for (const route of routes) {
    if (!route.bodiless) continue;
    for (const endpoint of route.endpoints) {
      const key = JSON.stringify(endpoint);
      const known = bodiless.get(key);
      if (known === undefined) {
        bodiless.set(key, route);
        continue;
      }
      if (known.name !== route.name)
        problems.push(
          `binding ${decl.name}: ${known.opIds.join(", ")} and ${route.opIds.join(", ")} both serve body-less calls at ${endpointAt(endpoint)} on ${endpoint.listener}`,
        );
    }
  }
}

function merged(
  decl: BindingDeclaration,
  taken: Candidate[],
  errorFrame: Ref,
  problems: string[],
): PlannedRoute[] {
  const byName = new Map<string, PlannedRoute>();
  for (const { opId, endpoint, direction: _, unkinded: __, ...c } of taken) {
    const route = plannedRoute(c, opId, endpoint, errorFrame);
    const known = byName.get(c.name);
    if (known === undefined) {
      byName.set(c.name, route);
      continue;
    }
    if (shape(known) !== shape(route)) {
      problems.push(
        `binding ${decl.name}: ${known.opIds.join(", ")} and ${opId} both name the route ${c.name} with different messages`,
      );
      continue;
    }
    if (!known.opIds.includes(opId)) known.opIds.push(opId);
    if (
      !known.endpoints.some(
        (e) => JSON.stringify(e) === JSON.stringify(endpoint),
      )
    )
      known.endpoints.push(endpoint);
  }
  checkBodilessRoutes(decl, byName.values(), problems);
  return [...byName.values()].sort((a, b) =>
    a.name.localeCompare(b.name, "en"),
  );
}

/** Why one declaration cannot be generated: an unknown operation, a forbidden listener. */
function oneDeclarationProblems(
  decl: BindingDeclaration,
  opIds: Set<string>,
): string[] {
  const unknown = [...(decl.operations ?? []), ...(decl.exclude ?? [])]
    .filter((id) => !opIds.has(id))
    .map(
      (id) =>
        `binding ${decl.name} names ${id}, which the registry does not hold`,
    );
  const forbidden = decl.listeners
    .filter((listener) => decl.forbiddenListeners.includes(listener))
    .map(
      (listener) =>
        `binding ${decl.name} admits the ${listener} listener it must never reach`,
    );
  return [...unknown, ...forbidden];
}

function capabilityProblems(
  opIds: Set<string>,
  capabilities: ReadonlySet<string>,
): string[] {
  const unknownIds = [
    ...Object.keys(REQUIRED_CAPABILITIES),
    ...Object.keys(UNBOUND),
  ]
    .filter((id) => !opIds.has(id))
    .map((id) => `${id} is declared, but the registry does not hold it`);
  const unknownCapabilities = Object.entries(REQUIRED_CAPABILITIES).flatMap(
    ([id, needed]) =>
      needed
        .filter((c) => !capabilities.has(c))
        .map((c) => `${id} requires ${c}, which is not a viewer capability`),
  );
  return [...unknownIds, ...unknownCapabilities];
}

function declarationProblems(
  decls: readonly BindingDeclaration[],
  opIds: Set<string>,
  capabilities: ReadonlySet<string>,
): string[] {
  const twice = decls
    .filter((d, i) => decls.findIndex((x) => x.name === d.name) !== i)
    .map((d) => `binding ${d.name} is declared twice`);
  return [
    ...twice,
    ...decls.flatMap((decl) => oneDeclarationProblems(decl, opIds)),
    ...capabilityProblems(opIds, capabilities),
  ];
}

/** The values the common schema's `viewerCapability` enumerates. */
function viewerCapabilities(
  documents: readonly ContractDocument[],
): Set<string> {
  for (const doc of documents) {
    const schema = doc.definitions.viewerCapability as
      | { enum?: unknown }
      | undefined;
    if (Array.isArray(schema?.enum)) return new Set(schema.enum.map(String));
  }
  return new Set();
}

/** A schema named without a message kind on a client's listener, unless listed as unbound. */
const unkindedProblems = (all: Candidate[]): string[] => [
  ...new Set(
    all
      .filter(
        (c) =>
          c.unkinded.length > 0 &&
          CLIENT_LISTENERS.has(c.endpoint.listener) &&
          !Object.hasOwn(UNBOUND, c.opId),
      )
      .map(
        (c) =>
          `${c.opId} names ${c.unkinded.join(", ")} without a message kind, so no binding can carry it; give it a kind or list it in UNBOUND with the reason`,
      ),
  ),
];

/** Every binding's routes, and every reason the declarations cannot be generated. */
export function bindingPlan(
  documents: readonly ContractDocument[],
  registry: Registry,
  decls: readonly BindingDeclaration[] = BINDINGS,
): { bindings: PlannedBinding[]; problems: string[] } {
  const opIds = new Set(registry.operations.map((op) => op.opId));
  const problems = declarationProblems(
    decls,
    opIds,
    viewerCapabilities(documents),
  );
  const error = registry.sharedFrames.find((f) => f.name === "error");
  if (error?.kind === undefined) {
    problems.push("the registry has no `error` shared frame with a kind");
    return { bindings: [], problems };
  }
  const errorFrame = { kind: error.kind, schemaRef: error.schemaRef };
  const all = registry.operations.flatMap(candidatesOf);
  problems.push(...unkindedProblems(all));
  const candidates = all.filter(carriesMessages);
  const covered = new Set<Candidate>();
  const bindings = decls.map((declaration) => {
    // `admits` keeps a binding to its declared listeners, which
    // `oneDeclarationProblems` holds apart from the forbidden ones.
    const taken = candidates.filter((c) => admits(declaration, c));
    for (const c of taken) covered.add(c);
    const routes = merged(declaration, taken, errorFrame, problems);
    if (routes.length === 0)
      problems.push(`binding ${declaration.name} holds no route`);
    return { declaration, routes };
  });
  for (const c of candidates)
    if (!covered.has(c) && CLIENT_LISTENERS.has(c.endpoint.listener))
      problems.push(
        `${c.opId} ${c.name} (${endpointAt(c.endpoint)} on ${c.endpoint.listener}, ${c.direction}) carries messages but no binding admits it`,
      );
  return { bindings, problems };
}

const HEADER =
  "// Generated by packages/protocol/scripts/generate.ts from src/contract.\n// Do not edit.\n";

const definitionOf = (schemaRef: string): { doc: string; name: string } => {
  const [file = "", pointer = ""] = schemaRef.split("#/$defs/");
  return { doc: file.replace(".schema.json", ""), name: pointer };
};

const checkName = (schemaRef: string): string =>
  `check${pascal(definitionOf(schemaRef).name)}`;

const typeName = (schemaRef: string): string =>
  `T.${pascal(definitionOf(schemaRef).name)}`;

const messageText = (r: Ref): string =>
  `{ kind: ${JSON.stringify(r.kind)}, check: ${checkName(r.schemaRef)} }`;

function routeText(route: PlannedRoute): string {
  const lines = [
    `  ${JSON.stringify(route.name)}: {`,
    `    name: ${JSON.stringify(route.name)},`,
    `    opIds: ${JSON.stringify(route.opIds)},`,
    `    endpoints: ${JSON.stringify(route.endpoints)},`,
    `    version: ${route.version},`,
    `    idempotencyClass: ${JSON.stringify(route.idempotencyClass)},`,
  ];
  if (route.capabilities !== undefined)
    lines.push(`    capabilities: ${JSON.stringify(route.capabilities)},`);
  if (route.bodiless) lines.push("    bodiless: true,");
  if (route.request !== undefined)
    lines.push(`    request: ${messageText(route.request)},`);
  lines.push(
    `    replies: [${route.replies.map(messageText).join(", ")}],`,
    `    deliveries: [${route.deliveries.map(messageText).join(", ")}],`,
    "  },",
  );
  return lines.join("\n");
}

/** One binding's module: its calls' types, and its routes with the validators they name. */
export function bindingModule(binding: PlannedBinding): string {
  const { name } = binding.declaration;
  const refs = binding.routes.flatMap((r) => [
    ...(r.request ? [r.request] : []),
    ...r.replies,
    ...r.deliveries,
  ]);
  const imports = [...new Set(refs.map((r) => r.schemaRef))]
    .sort((a, b) => a.localeCompare(b, "en"))
    .map((schemaRef) => {
      const def = definitionOf(schemaRef);
      return `import { Check as ${checkName(schemaRef)} } from "../validators/${def.doc}/${def.name}.js";`;
    });
  const calls = binding.routes
    .filter((r) => r.request !== undefined || r.bodiless)
    .map((r) => {
      const request = r.request ? typeName(r.request.schemaRef) : "undefined";
      const reply =
        [...new Set(r.replies.map((m) => typeName(m.schemaRef)))].join(" | ") ||
        "undefined";
      return `  ${JSON.stringify(r.name)}: { request: ${request}; reply: ${reply} };`;
    });
  const callsType = `${pascal(name)}Calls`;
  return [
    HEADER,
    `// ${binding.declaration.client}`,
    'import type { AudienceBinding } from "../../../src/contract/binding-runtime.ts";',
    'import type * as T from "../types.ts";',
    ...imports,
    "",
    `/** The calls the ${name} binding may make, with their request and reply types. */`,
    // A type alias, not an interface, so it meets `CallMap`'s index signature.
    `export type ${callsType} = {`,
    ...calls,
    "};",
    "",
    `/** The routes the ${name} binding holds; no other route can be written or read through it. */`,
    `export const ${name}: AudienceBinding<${callsType}> = {`,
    `  name: ${JSON.stringify(name)},`,
    "  routes: {",
    ...binding.routes.map((r) => routeText(r).replace(/^/gm, "  ")),
    "  },",
    "};",
    "",
  ].join("\n");
}
