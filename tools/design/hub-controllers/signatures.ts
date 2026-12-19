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

function endpointOf(
  value: Record<string, unknown>,
  where: string,
): Endpoint | string {
  const { audience, direction, route, mcpTool } = value;
  if (
    typeof audience !== "string" ||
    audience === "" ||
    typeof direction !== "string" ||
    direction === "" ||
    typeof route !== "string" ||
    route === ""
  )
    return `${where}: needs audience, direction and route`;
  if (mcpTool !== undefined && typeof mcpTool !== "string")
    return `${where}: mcpTool must be a string`;
  return {
    listener: audience,
    direction,
    route,
    ...(mcpTool === undefined ? {} : { mcpTool }),
  };
}

function endpointsOf(
  entry: Record<string, unknown>,
  label: string,
): { endpoints: Endpoint[]; issues: string[] } {
  if (!("bindings" in entry)) {
    const own = endpointOf(entry, `${label}: endpoint`);
    return typeof own === "string"
      ? { endpoints: [], issues: [own] }
      : { endpoints: [own], issues: [] };
  }
  const bindings = entry.bindings;
  if (!Array.isArray(bindings))
    return {
      endpoints: [],
      issues: [`${label}: bindings must be a list`],
    };
  if (bindings.length === 0)
    return {
      endpoints: [],
      issues: [`${label}: bindings list is empty`],
    };
  const endpoints: Endpoint[] = [];
  const issues: string[] = [];
  bindings.forEach((binding, i) => {
    if (!isRecord(binding)) {
      issues.push(`${label}: binding ${i} is not an object`);
      return;
    }
    const endpoint = endpointOf(binding, `${label}: binding ${i}`);
    if (typeof endpoint === "string") issues.push(endpoint);
    else endpoints.push(endpoint);
  });
  if (endpoints.length === 0) issues.push(`${label}: no usable endpoints`);
  return { endpoints, issues };
}

function statusOf(scope: string, boundary: Boundary): Status {
  if (boundary === "retired") return "retired";
  return scope === "later" ? "deferred" : "cutover";
}

interface Built {
  readonly signature?: Signature;
  readonly issues?: readonly string[];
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
  const opId = parent.opId as string;
  const route = entry.route as string;
  const requestKind = text(entry.requestKind);
  const name = sub
    ? requestKind === undefined
      ? route
      : `${requestKind} @ ${route}`
    : (parent.kind as string);
  const label = sub ? `${opId} ${name}` : opId;
  const endpoints = endpointsOf(entry, label);
  if (endpoints.issues.length > 0 || endpoints.endpoints.length === 0)
    return {
      issues:
        endpoints.issues.length > 0
          ? endpoints.issues
          : [`${label}: no usable endpoints`],
    };
  const boundary = classify({
    audience: entry.audience as string,
    direction: entry.direction as string,
    route,
  });
  if (boundary === undefined)
    return {
      issues: [
        `${label}: cannot place ${String(entry.audience)} ${String(entry.direction)} ${route} in a boundary`,
      ],
    };
  const scope = parent.scope as string;
  return {
    signature: {
      key: `${opId} ${name}`,
      label,
      opId,
      name,
      suboperation: sub,
      routeName: requestKind ?? (parent.kind as string),
      version: parent.version as number,
      scope,
      status: statusOf(scope, boundary),
      boundary,
      endpoints: endpoints.endpoints,
      idempotencyClass: entry.idempotencyClass as string,
      ...messageFields(entry, sub),
    },
  };
}

const SCOPES = new Set(["cutover", "later"]);

const unset = (entry: Record<string, unknown>, field: string): boolean =>
  typeof entry[field] !== "string" || entry[field] === "";

/** What an operation entry must carry before a signature can be built from it. */
function operationIssues(op: Record<string, unknown>): string[] {
  const opId = String(op.opId);
  const issues = ["kind", "route", "audience", "direction", "scope"]
    .filter((field) => unset(op, field))
    .map((field) => `${opId}: needs a ${field}`);
  if (typeof op.version !== "number" || !Number.isSafeInteger(op.version))
    issues.push(`${opId}: version must be an integer`);
  const scope = op.scope;
  if (typeof scope === "string" && scope !== "" && !SCOPES.has(scope))
    issues.push(`${opId}: scope ${scope} must be cutover or later`);
  if (unset(op, "idempotencyClass"))
    issues.push(`${opId}: needs an idempotencyClass`);
  return issues;
}

/** What a suboperation entry must carry before a signature can be built from it. */
function suboperationIssues(
  opId: string,
  sub: Record<string, unknown>,
): string[] {
  const issues = ["route", "audience", "direction"]
    .filter((field) => unset(sub, field))
    .map((field) => `${opId}: suboperation needs a ${field}`);
  if (unset(sub, "idempotencyClass"))
    issues.push(`${opId}: suboperation needs an idempotencyClass`);
  return issues;
}

/** Every signature of the registry under `root`, and why any could not be placed. */
export function readSignatures(root: string): {
  signatures: Signature[];
  issues: string[];
} {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(root, REGISTRY_FILE), "utf8"));
  } catch (error) {
    return {
      signatures: [],
      issues: [
        `${REGISTRY_FILE}: cannot be read: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ],
    };
  }
  if (!isRecord(raw)) {
    return {
      signatures: [],
      issues: [`${REGISTRY_FILE}: registry must be an object`],
    };
  }
  if (!Array.isArray(raw.operations)) {
    return {
      signatures: [],
      issues: [`${REGISTRY_FILE}: operations must be a list`],
    };
  }
  const signatures: Signature[] = [];
  const issues: string[] = [];
  const add = (built: Built): void => {
    if (built.signature) signatures.push(built.signature);
    if (built.issues) issues.push(...built.issues);
  };
  raw.operations.forEach((op, i) => {
    if (!isRecord(op)) {
      issues.push(`${REGISTRY_FILE}: operation ${i} is not an object`);
      return;
    }
    if (typeof op.opId !== "string" || op.opId === "") {
      issues.push(`${REGISTRY_FILE}: operation ${i} needs an opId`);
      return;
    }
    const opId = op.opId;
    const wrong = operationIssues(op);
    issues.push(...wrong);
    if (wrong.length > 0) return;
    add(build(op, op, false));
    if (op.subOperations === undefined) return;
    if (!Array.isArray(op.subOperations)) {
      issues.push(`${opId}: subOperations must be a list`);
      return;
    }
    op.subOperations.forEach((sub, j) => {
      if (!isRecord(sub)) {
        issues.push(`${opId}: suboperation ${j} is not an object`);
        return;
      }
      const subWrong = suboperationIssues(opId, sub);
      issues.push(...subWrong);
      if (subWrong.length > 0) return;
      add(build(op, sub, true));
    });
  });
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
