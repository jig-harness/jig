// Scope: what every generated audience binding runs: writing and reading the
// messages of the routes one binding holds, and refusing anything else before
// it is sent or handed on. A refusal never reaches the transport or a
// handler. The module imports nothing, so a binding carries only its own
// routes and the validators they name.

/** A message one route carries, and its compiled check. */
export interface MessageBinding {
  readonly kind: string;
  readonly check: (value: unknown) => boolean;
  /** The same rule as a JSON Schema, for a message outside the contract. */
  readonly schema?: (() => object) | undefined;
}

/** Where a route is served: an HTTP method and path on a listener, a local channel, or an MCP tool. */
export interface Endpoint {
  readonly method: string;
  readonly path: string;
  readonly listener: string;
  /** Who writes the request: the registry's direction, such as `client-to-hub`. */
  readonly direction: string;
  readonly mcpTool?: string;
}

/** One route a binding may use. */
export interface RouteBinding {
  readonly name: string;
  readonly opIds: readonly string[];
  readonly endpoints: readonly Endpoint[];
  readonly version: number;
  readonly idempotencyClass: string;
  /** The viewer capabilities that admit the call: the caller must hold one. */
  readonly capabilities?: readonly string[];
  /** A call that sends no body; its route has replies but no request. */
  readonly bodiless?: boolean;
  /** What the route's initiator writes; absent on a delivery and a body-less call. */
  readonly request?: MessageBinding;
  /** What the responder may answer, the error envelope included; empty for a notice, which nothing answers. */
  readonly replies: readonly MessageBinding[];
  /** What the hub delivers on this route without a request of its own. */
  readonly deliveries: readonly MessageBinding[];
}

/** The calls of a binding by name, for typed clients. */
export type CallMap = Record<string, { request: unknown; reply: unknown }>;

/** One audience's routes. `C` types its calls and exists only in types. */
export interface AudienceBinding<C extends CallMap = CallMap> {
  readonly name: string;
  readonly routes: Readonly<Record<string, RouteBinding>>;
  readonly calls?: C;
}

/** Why a message was not written or not read; nothing was sent or handed on. */
export type RefusalCode =
  | "not-found"
  | "version-incompatible"
  | "outside-scope"
  | "invalid-request"
  | "invalid-reply";

export interface Refusal {
  readonly ok: false;
  readonly code: RefusalCode;
  readonly reason: string;
}

/** What the other side accepts, as its handshake reported it. */
export interface Peer {
  /** The message versions it accepts. */
  readonly versions: readonly number[];
  /** The viewer capabilities the caller holds (from the hub's hello). */
  readonly capabilities?: readonly string[];
}

/** A written request, ready for a transport. */
export interface Wire extends Endpoint {
  readonly body: string;
}

export type Written = { readonly ok: true; readonly wire: Wire } | Refusal;
export type Read<T = unknown> =
  | { readonly ok: true; readonly name: string; readonly message: T }
  | Refusal;

const refuse = (code: RefusalCode, reason: string): Refusal => ({
  ok: false,
  code,
  reason,
});

/** A JSON message's field, or undefined when the message is not an object. */
const field = (message: unknown, key: string): unknown =>
  typeof message === "object" && message !== null && !Array.isArray(message)
    ? (message as Record<string, unknown>)[key]
    : undefined;

function routeOf(
  binding: AudienceBinding,
  name: string,
): RouteBinding | Refusal {
  const route = Object.hasOwn(binding.routes, name)
    ? binding.routes[name]
    : undefined;
  return route ?? refuse("not-found", `${binding.name} has no route ${name}`);
}

/** The version and capability checks both sides make before a message moves. */
function admitted(
  binding: AudienceBinding,
  route: RouteBinding,
  message: unknown,
  peer: Peer,
): Refusal | undefined {
  const v = route.request === undefined ? undefined : field(message, "v");
  if (route.request !== undefined && typeof v !== "number")
    return refuse(
      "invalid-request",
      `${route.name}: the message declares no version`,
    );
  if (!peer.versions.includes(route.version))
    return refuse(
      "version-incompatible",
      `${route.name} is version ${route.version}; the peer accepts ${peer.versions.join(", ") || "none"}`,
    );
  if (route.request !== undefined && v !== route.version)
    return refuse(
      "version-incompatible",
      `${route.name} is version ${route.version}; the message says ${String(v)}`,
    );
  const held = peer.capabilities ?? [];
  if (route.capabilities && !route.capabilities.some((c) => held.includes(c)))
    return refuse(
      "outside-scope",
      `${binding.name} ${route.name} needs one of ${route.capabilities.join(", ")}`,
    );
  return undefined;
}

function checked(
  candidates: readonly MessageBinding[],
  message: unknown,
): MessageBinding | undefined {
  const kind = field(message, "kind");
  return candidates.find((m) => m.kind === kind && m.check(message));
}

/**
 * Which of a route's endpoints to write to: the first that matches. A side
 * that writes only one direction of a binding (the worker, which never sends
 * the dispatcher's commands) names it.
 */
export interface EndpointChoice {
  readonly listener?: string;
  readonly path?: string;
  readonly direction?: string;
}

const chosen = (e: Endpoint, at: EndpointChoice | undefined): boolean =>
  (at?.listener === undefined || e.listener === at.listener) &&
  (at?.path === undefined || e.path === at.path) &&
  (at?.direction === undefined || e.direction === at.direction);

/** Writes a request on one of the binding's routes, or refuses before anything is sent. */
export function writeRequest(
  binding: AudienceBinding,
  name: string,
  message: unknown,
  peer: Peer,
  at?: EndpointChoice,
): Written {
  const route = routeOf(binding, name);
  if ("ok" in route) return route;
  if (route.request === undefined && !route.bodiless)
    return refuse("not-found", `${name} is delivered by the hub, not sent`);
  const endpoint = route.endpoints.find((e) => chosen(e, at));
  if (endpoint === undefined)
    return refuse(
      "not-found",
      `${name} is not served at ${at?.path ?? "any path"} on ${at?.listener ?? "any listener"}`,
    );
  const refusal = admitted(binding, route, message, peer);
  if (refusal) return refusal;
  if (route.request && checked([route.request], message) === undefined)
    return refuse("invalid-request", `${name}: the request fails its schema`);
  const body = route.request ? JSON.stringify(message) : "";
  return { ok: true, wire: { ...endpoint, body } };
}

/** The parsed body, or why it is not JSON. */
function parsed(body: string): { value: unknown } | { error: string } {
  try {
    return { value: JSON.parse(body) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const sameEndpoint = (a: Endpoint, b: Endpoint): boolean =>
  a.method === b.method &&
  a.path === b.path &&
  a.listener === b.listener &&
  a.direction === b.direction &&
  a.mcpTool === b.mcpTool;

/** Whether the route is served at the wire's endpoint, in a direction the reader accepts. */
const servedAt = (
  r: RouteBinding,
  wire: Wire,
  directions: readonly string[] | undefined,
): boolean =>
  r.endpoints.some(
    (e) =>
      sameEndpoint(e, wire) &&
      (directions === undefined || directions.includes(e.direction)),
  );

/** Reads a call that sends no body, found by its endpoint alone. */
function readBodiless(
  binding: AudienceBinding,
  wire: Wire,
  peer: Peer,
  directions: readonly string[] | undefined,
): Read {
  const route = Object.values(binding.routes).find(
    (r) => r.bodiless && servedAt(r, wire, directions),
  );
  if (route === undefined)
    return refuse(
      "not-found",
      `${binding.name} serves no body-less call at ${[wire.method, wire.path].filter(Boolean).join(" ")} on ${wire.listener}`,
    );
  const refusal = admitted(binding, route, undefined, peer);
  return refusal ?? { ok: true, name: route.name, message: undefined };
}

/**
 * Reads a request the binding's responder received, or refuses it before any
 * handler runs. A side that reads only some directions of a binding (the
 * dispatcher, which reads only what its worker sends) names them, and a
 * request in another direction is refused.
 */
export function readRequest(
  binding: AudienceBinding,
  wire: Wire,
  peer: Peer,
  directions?: readonly string[],
): Read {
  if (wire.body === "") return readBodiless(binding, wire, peer, directions);
  const body = parsed(wire.body);
  if ("error" in body)
    return refuse("invalid-request", `the request is not JSON: ${body.error}`);
  const kind = field(body.value, "kind");
  if (typeof kind !== "string")
    return refuse("invalid-request", "the request has no message kind");
  const route = Object.values(binding.routes).find(
    (r) => r.request?.kind === kind && servedAt(r, wire, directions),
  );
  if (route?.request === undefined)
    return refuse(
      "not-found",
      `${binding.name} serves no ${String(kind)} at ${wire.method} ${wire.path} on ${wire.listener}`,
    );
  const refusal = admitted(binding, route, body.value, peer);
  if (refusal) return refusal;
  if (checked([route.request], body.value) === undefined)
    return refuse(
      "invalid-request",
      `${route.name}: the request fails its schema`,
    );
  return { ok: true, name: route.name, message: body.value };
}

function writeOne(
  binding: AudienceBinding,
  name: string,
  message: unknown,
  pick: (route: RouteBinding) => readonly MessageBinding[],
): { readonly ok: true; readonly body: string } | Refusal {
  const route = routeOf(binding, name);
  if ("ok" in route) return route;
  return checked(pick(route), message) === undefined
    ? refuse("invalid-reply", `${name}: the message is none of its replies`)
    : { ok: true, body: JSON.stringify(message) };
}

function readOne(
  binding: AudienceBinding,
  name: string,
  body: string,
  pick: (route: RouteBinding) => readonly MessageBinding[],
): Read {
  const route = routeOf(binding, name);
  if ("ok" in route) return route;
  const value = parsed(body);
  if ("error" in value)
    return refuse(
      "invalid-reply",
      `${name}: the message is not JSON: ${value.error}`,
    );
  if (checked(pick(route), value.value) === undefined)
    return refuse(
      "invalid-reply",
      `${name}: the message is none of its replies`,
    );
  return { ok: true, name, message: value.value };
}

const replies = (r: RouteBinding) => r.replies;
const deliveries = (r: RouteBinding) => r.deliveries;

/** Writes the responder's reply to a request it read. */
export const writeReply = (
  b: AudienceBinding,
  name: string,
  message: unknown,
) => writeOne(b, name, message, replies);
/** Reads the reply to a request this side wrote. */
export const readReply = (b: AudienceBinding, name: string, body: string) =>
  readOne(b, name, body, replies);
/** Writes a message the hub delivers on a route. */
export const writeDelivery = (
  b: AudienceBinding,
  name: string,
  message: unknown,
) => writeOne(b, name, message, deliveries);
/** Reads a message the hub delivered on a route. */
export const readDelivery = (b: AudienceBinding, name: string, body: string) =>
  readOne(b, name, body, deliveries);

/** Sends a written request and returns the body of the answer. */
export type Transport = (wire: Wire) => Promise<string>;

/** A client that can call only its binding's routes. */
export interface Client<C extends CallMap> {
  call<N extends keyof C & string>(
    name: N,
    message: C[N]["request"],
  ): Promise<Read<C[N]["reply"]>>;
}

/** A client for one binding: every refusal happens before the transport is called. */
export function createClient<C extends CallMap>(
  binding: AudienceBinding<C>,
  peer: Peer,
  transport: Transport,
  at?: EndpointChoice,
): Client<C> {
  return {
    async call(name, message) {
      const written = writeRequest(binding, name, message, peer, at);
      if (!written.ok) return written;
      const answer = await transport(written.wire);
      // A notice declares no reply: an empty answer is its acknowledgement,
      // and anything else is reported, never dropped.
      if (binding.routes[name]?.replies.length === 0)
        return answer === ""
          ? { ok: true, name, message: undefined as C[typeof name]["reply"] }
          : refuse(
              "invalid-reply",
              `${name} declares no reply, but was answered: ${answer.slice(0, 200)}`,
            );
      return readReply(binding, name, answer) as Read<C[typeof name]["reply"]>;
    },
  };
}

/** One step an installed program runs through the bindings it holds, as a test drives it. */
export type Step =
  | {
      binding: string;
      op: "write-request";
      name: string;
      message?: unknown;
      peer: Peer;
      at?: EndpointChoice;
    }
  | {
      binding: string;
      op: "read-request";
      wire: Wire;
      peer: Peer;
      directions?: string[];
    }
  | {
      binding: string;
      op: "write-reply" | "write-delivery";
      name: string;
      message: unknown;
    }
  | {
      binding: string;
      op: "read-reply" | "read-delivery";
      name: string;
      body: string;
    };

function runStep(binding: AudienceBinding, step: Step): unknown {
  switch (step.op) {
    case "write-request":
      return writeRequest(binding, step.name, step.message, step.peer, step.at);
    case "read-request":
      return readRequest(binding, step.wire, step.peer, step.directions);
    case "write-reply":
      return writeReply(binding, step.name, step.message);
    case "write-delivery":
      return writeDelivery(binding, step.name, step.message);
    case "read-reply":
      return readReply(binding, step.name, step.body);
    case "read-delivery":
      return readDelivery(binding, step.name, step.body);
  }
}

/**
 * Runs each step through the named binding, when this program holds it; a
 * step naming a binding the program was not built with is refused, so a test
 * can show an installed artifact cannot write another audience's route.
 */
export function runSteps(
  bindings: Readonly<Record<string, AudienceBinding>>,
  steps: unknown,
): unknown[] {
  if (!Array.isArray(steps))
    return [refuse("invalid-request", "the steps are not a list")];
  return steps.map((step: unknown) => {
    const name = field(step, "binding");
    const binding =
      typeof name === "string" && Object.hasOwn(bindings, name)
        ? bindings[name]
        : undefined;
    if (binding === undefined)
      return refuse(
        "not-found",
        `this program holds no ${String(name)} binding`,
      );
    return STEP_OPS.has(String(field(step, "op")))
      ? runStep(binding, step as Step)
      : refuse("invalid-request", `${String(field(step, "op"))} is not a step`);
  });
}

const STEP_OPS = new Set([
  "write-request",
  "read-request",
  "write-reply",
  "write-delivery",
  "read-reply",
  "read-delivery",
]);
