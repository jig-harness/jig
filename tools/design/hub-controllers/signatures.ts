/**
 * The hosted Hub's call signatures, derived from the operation registry
 * (design/hub-protocol/schemas/registry.json): one for each operation and one
 * for each suboperation, with the endpoints the registry gives it and the
 * boundary it belongs to. The boundary follows an explicit rule; a signature
 * the rule cannot place is an issue, never a default.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../lib/record.ts";

export const REGISTRY_FILE = "design/hub-protocol/schemas/registry.json";

/** The four listeners of a Hub server; the test-only skeleton serves exactly these. */
export const LISTENERS = ["webhooks", "host", "feed", "auth"] as const;
export type Listener = (typeof LISTENERS)[number];

export const BOUNDARIES = [
  "hub",
  "admin",
  "worker",
  "outbound",
  "internal",
  "retired",
] as const;
export type Boundary = (typeof BOUNDARIES)[number];

export const STATUSES = ["cutover", "deferred", "retired"] as const;
export type Status = (typeof STATUSES)[number];

/** One place a signature is served: a listener, a direction and a route. */
export interface Endpoint {
  readonly listener: string;
  readonly direction: string;
  /** The registry's route text, such as `POST /v1/epoch` or `admin-cli`. */
  readonly route: string;
  readonly mcpTool?: string;
}

export interface Signature {
  /** The row key: the ID and the name `operations.md` writes for it. */
  readonly key: string;
  /** What messages call it: the ID, and for a suboperation its name too. */
  readonly label: string;
  readonly opId: string;
  /** The operation's kind, or the suboperation's `requestKind @ route` or route. */
  readonly name: string;
  readonly suboperation: boolean;
  /** The message kind a request of this signature carries (`kind` when the registry names none). */
  readonly routeName: string;
  readonly version: number;
  readonly scope: string;
  readonly status: Status;
  readonly boundary: Boundary;
  readonly endpoints: readonly Endpoint[];
  readonly idempotencyClass: string;
  readonly requestSchemaRef?: string;
  readonly replyKind?: string;
  readonly replySchemaRef?: string;
  /** The request message's kind, when the registry names one. */
  readonly requestKind?: string;
  /** The kinds a reply may have: `replyKind` and each alternate. */
  readonly replyKinds: readonly string[];
  /** Messages a reply may be instead of `replyKind`. */
  readonly alternates: readonly KindRef[];
  /** The events a feed batch carries. */
  readonly events: readonly KindRef[];
}

/** A message by kind and the schema definition that checks it. */
export interface KindRef {
  readonly kind: string;
  readonly schemaRef: string;
}

const HTTP = /^(GET|POST|PUT|PATCH|DELETE) \//u;

/** Where a boundary's signature is served, by the rule `classify` applies. */
export function classify(entry: {
  readonly audience: string;
  readonly direction: string;
  readonly route: string;
}): Boundary | undefined {
  const { audience, direction, route } = entry;
  if (direction === "retired" || route === "retired") return "retired";
  if (route === "outbound") return "outbound";
  if (audience === "internal" || direction === "hub-internal")
    return "internal";
  if (audience === "local")
    return direction === "admin-cli-to-hub" ? "admin" : classifyLocal(entry);
  if ((LISTENERS as readonly string[]).includes(audience) && HTTP.test(route))
    return "hub";
  return undefined;
}

const WORKER_DIRECTIONS = [
  "dispatcher-to-worker",
  "worker-to-dispatcher",
  "person-to-harness",
];

function classifyLocal(entry: { direction: string }): Boundary | undefined {
  return WORKER_DIRECTIONS.includes(entry.direction) ? "worker" : undefined;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const kindRefs = (list: unknown): KindRef[] =>
  Array.isArray(list)
    ? list.flatMap((item) =>
        isRecord(item) &&
        typeof item.kind === "string" &&
        typeof item.schemaRef === "string"
          ? [{ kind: item.kind, schemaRef: item.schemaRef }]
          : [],
      )
    : [];

function endpointsOf(entry: Record<string, unknown>): Endpoint[] {
  const own = {
    listener: String(entry.audience),
    direction: String(entry.direction),
    route: String(entry.route),
  };
  if (!Array.isArray(entry.bindings)) return [own];
  return entry.bindings.filter(isRecord).map((b) => ({
    listener: String(b.audience),
    direction: String(b.direction),
    route: String(b.route),
    ...(typeof b.mcpTool === "string" ? { mcpTool: b.mcpTool } : {}),
  }));
}

function statusOf(scope: string, boundary: Boundary): Status {
  if (boundary === "retired") return "retired";
  return scope === "later" ? "deferred" : "cutover";
}

interface Built {
  readonly signature?: Signature;
  readonly issue?: string;
}

/** The fields a registry entry may leave out, present only when it names them. */
function messageFields(
  entry: Record<string, unknown>,
  sub: boolean,
): Pick<
  Signature,
  | "requestKind"
  | "requestSchemaRef"
  | "replyKind"
  | "replySchemaRef"
  | "replyKinds"
  | "alternates"
  | "events"
> {
  const alternates = sub ? [] : kindRefs(entry.alternateReplies);
  const replyKind = text(entry.replyKind);
  return {
    ...optional("requestKind", text(entry.requestKind)),
    ...optional("requestSchemaRef", text(entry.requestSchemaRef)),
    ...optional("replyKind", replyKind),
    ...optional("replySchemaRef", text(entry.replySchemaRef)),
    replyKinds: [
      ...(replyKind ? [replyKind] : []),
      ...alternates.map((r) => r.kind),
    ],
    alternates,
    events: sub ? [] : kindRefs(entry.feedEvents),
  };
}

const optional = <K extends string>(
  key: K,
  value: string | undefined,
): { [P in K]?: string } =>
  value === undefined ? {} : ({ [key]: value } as { [P in K]?: string });

function build(
  parent: Record<string, unknown>,
  entry: Record<string, unknown>,
  sub: boolean,
): Built {
  const opId = String(parent.opId);
  const route = String(entry.route);
  const requestKind = text(entry.requestKind);
  const name = sub
    ? requestKind === undefined
      ? route
      : `${requestKind} @ ${route}`
    : String(parent.kind);
  const boundary = classify({
    audience: String(entry.audience),
    direction: String(entry.direction),
    route,
  });
  const label = sub ? `${opId} ${name}` : opId;
  if (boundary === undefined)
    return {
      issue: `${label}: cannot place ${String(entry.audience)} ${String(entry.direction)} ${route} in a boundary`,
    };
  const scope = String(parent.scope);
  return {
    signature: {
      key: `${opId} ${name}`,
      label,
      opId,
      name,
      suboperation: sub,
      routeName: requestKind ?? String(parent.kind),
      version: Number(parent.version),
      scope,
      status: statusOf(scope, boundary),
      boundary,
      endpoints: endpointsOf(entry),
      idempotencyClass: String(entry.idempotencyClass),
      ...messageFields(entry, sub),
    },
  };
}

/** Every signature of the registry under `root`, and why any could not be placed. */
export function readSignatures(root: string): {
  signatures: Signature[];
  issues: string[];
} {
  const raw: unknown = JSON.parse(
    readFileSync(join(root, REGISTRY_FILE), "utf8"),
  );
  const operations =
    isRecord(raw) && Array.isArray(raw.operations) ? raw.operations : [];
  const signatures: Signature[] = [];
  const issues: string[] = [];
  const add = (built: Built): void => {
    if (built.signature) signatures.push(built.signature);
    if (built.issue) issues.push(built.issue);
  };
  for (const op of operations.filter(isRecord)) {
    add(build(op, op, false));
    const subs = Array.isArray(op.subOperations) ? op.subOperations : [];
    for (const sub of subs.filter(isRecord)) add(build(op, sub, true));
  }
  return { signatures, issues };
}

/** An endpoint as the coverage map writes it. */
export function formatEndpoint(e: Endpoint): string {
  const tool = e.mcpTool === undefined ? "" : ` (tool ${e.mcpTool})`;
  return `${e.listener} ${e.direction} ${e.route}${tool}`;
}

const ENDPOINT = /^(\S+) (\S+) (.+?)(?: \(tool (\S+)\))?$/u;

/** The inverse of `formatEndpoint`; undefined when the text is not an endpoint. */
export function parseEndpoint(value: string): Endpoint | undefined {
  const m = ENDPOINT.exec(value.trim());
  if (!m?.[1] || !m[2] || !m[3]) return undefined;
  return {
    listener: m[1],
    direction: m[2],
    route: m[3],
    ...(m[4] ? { mcpTool: m[4] } : {}),
  };
}

/** `POST /v1/epoch` → method and path; any other route text is its own method with no path. */
export function methodAndPath(route: string): { method: string; path: string } {
  const [method = "", ...rest] = route.split(" ");
  return HTTP.test(route)
    ? { method, path: rest.join(" ") }
    : { method: route, path: "" };
}

/** The endpoints of a signature that a Hub listener serves. */
export const hubEndpoints = (s: Signature): Endpoint[] =>
  s.endpoints.filter((e) =>
    (LISTENERS as readonly string[]).includes(e.listener),
  );

/** Where a request is served: the listener, method, path and MCP tool, without its direction. */
export const wireLocator = (w: {
  readonly listener: string;
  readonly method: string;
  readonly path: string;
  readonly mcpTool?: string;
}): string => `${w.listener} ${w.method} ${w.path} ${w.mcpTool ?? ""}`;

/** `wireLocator` of a registry endpoint. */
export const locator = (e: Endpoint): string =>
  wireLocator({
    listener: e.listener,
    ...methodAndPath(e.route),
    ...(e.mcpTool === undefined ? {} : { mcpTool: e.mcpTool }),
  });
