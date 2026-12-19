/**
 * The test-only route skeleton for the hosted Hub's four listeners
 * (webhooks, host, feed and auth). A route table is built by mounting
 * handlers, each made by `fixtureHandler` or `productionHandler`, in a mode,
 * `test` or `production`:
 *
 * - in production mode a fixture handler is never mounted: its route stays
 *   unregistered and answers the protocol's `not-found` refusal, and it is
 *   never advertised;
 * - a deferred or retired signature, a signature outside the hub boundary, a
 *   signature on a listener the registry does not give it and an unknown
 *   signature are refused in every mode;
 * - what the skeleton advertises is derived from what is mounted;
 * - a request the codec refuses answers with the codec's own code; every
 *   status the skeleton can give is checked against the protocol's coded
 *   failure catalog;
 * - a reply that is not one of the route's declared messages is never sent:
 *   it becomes `internal-defect`.
 *
 * Nothing here is a Hub: a fixture handler answers a recorded sample, and no
 * code outside tools/design imports this module.
 */
import type {
  Peer,
  Wire,
} from "../../../packages/protocol/src/contract/binding-runtime.ts";
import { isRecord } from "../../../lib/record.ts";
import type { Caller } from "../hub-contract/cases.ts";
import type { Effect, HubState } from "../hub-contract/judge.ts";
import {
  type Codec,
  type Refused,
  type Sent,
  SkeletonDefect,
} from "./codec.ts";
import {
  type Endpoint,
  formatEndpoint,
  hubEndpoints,
  locator,
  type Signature,
  wireLocator,
} from "./signatures.ts";

export type Mode = "test" | "production";
export type Origin = "fixture" | "production";

/** What a handler is told of one request. */
export interface Call {
  readonly signature: Signature;
  readonly endpoint: Endpoint;
  readonly message: unknown;
  readonly caller: Caller;
  readonly clockMs: number;
  readonly state: HubState;
}

/** What a handler answers: a status, the reply message, and the state and effects it produced. */
export interface Answer {
  readonly status: number;
  readonly reply?: unknown;
  readonly state?: HubState;
  readonly effects?: readonly Effect[];
}

export interface Handler {
  readonly origin: Origin;
  answer(call: Call): Answer;
}

const PRODUCTION = new WeakSet<Handler>();
/** Every fixture's answer function, so one cannot be handed on as production's. */
const FIXTURE_ANSWERS = new WeakSet<Handler["answer"]>();

/** A handler that answers a recorded sample. It is never mounted in production mode. */
export function fixtureHandler(answer: (call: Call) => Answer): Handler {
  FIXTURE_ANSWERS.add(answer);
  return Object.freeze({ origin: "fixture" as const, answer });
}

/** A handler that is a Hub's own. Later batches write these. Refuses a fixture's answer function. */
export function productionHandler(answer: (call: Call) => Answer): Handler {
  if (FIXTURE_ANSWERS.has(answer))
    throw new SkeletonDefect("a fixture's answer is not a production handler");
  const handler = Object.freeze({ origin: "production" as const, answer });
  PRODUCTION.add(handler);
  return handler;
}

/**
 * A handler is production's only if `productionHandler` made it: a copy or a
 * lookalike that says `production` is still a fixture.
 */
const isFixture = (handler: Handler): boolean => !PRODUCTION.has(handler);

export type Mounting =
  | { readonly status: "mounted" }
  | { readonly status: "skipped" | "refused"; readonly reason: string };

/** What a request is sent as: who calls, when, over what state, as which peer. */
export interface Context {
  readonly caller: Caller;
  readonly clockMs: number;
  readonly state: HubState;
  readonly peer: Peer;
}

export interface Response {
  readonly status: number;
  readonly body: string;
  /** The body parsed; undefined when it is empty. */
  readonly reply: unknown;
  readonly state: HubState;
  readonly effects: readonly Effect[];
}

/**
 * The refusals the skeleton makes itself, with the status it answers. The
 * check compares each with the protocol README's coded failure catalog.
 */
export const REFUSAL_STATUS: Readonly<Record<string, number>> = {
  "invalid-request": 400,
  "outside-scope": 403,
  "not-found": 404,
  "version-incompatible": 426,
  "internal-defect": 500,
};

/** The webhook acknowledgements the catalog names: accepted, or a duplicate already applied. */
const WEBHOOK_ACK: readonly number[] = [200, 202];

interface Route {
  readonly signature: Signature;
  readonly endpoint: Endpoint;
  readonly handler: Handler;
}

const DEFAULT_CONTEXT: Context = {
  caller: {},
  clockMs: 0,
  state: {},
  peer: { versions: [1], capabilities: [] },
};

export class Skeleton {
  readonly mode: Mode;
  private readonly signatures: ReadonlyMap<string, Signature>;
  private readonly codec: Codec;
  private readonly failures: ReadonlyMap<string, number>;
  private readonly requests = new Map<string, Route[]>();
  private readonly deliveries: Route[] = [];
  private refusals = 0;

  constructor(
    mode: Mode,
    signatures: readonly Signature[],
    codec: Codec,
    failures: ReadonlyMap<string, number>,
  ) {
    this.mode = mode;
    this.codec = codec;
    this.failures = failures;
    this.signatures = new Map(
      signatures.flatMap((s) => [
        [s.key, s] as const,
        ...(s.suboperation ? [] : [[s.label, s] as const]),
      ]),
    );
  }

  /** Why a signature may not be mounted at all, in any mode. */
  private forbidden(s: Signature, at: string | undefined): string | undefined {
    if (s.status === "retired") return `${s.label}: retired, never mounted`;
    if (s.status === "deferred")
      return `${s.label}: deferred (scope later), never mounted`;
    if (s.boundary !== "hub")
      return `${s.label}: boundary ${s.boundary} is not served on a Hub listener`;
    if (at !== undefined && !hubEndpoints(s).some((e) => e.listener === at))
      return `${s.label}: the registry does not give it the ${at} listener`;
    return undefined;
  }

  /** Mounts a handler on a signature's Hub endpoints, or on those of one listener. */
  mount(key: string, handler: Handler, at?: string): Mounting {
    const signature = this.signatures.get(key);
    if (!signature)
      return { status: "refused", reason: `${key}: unknown signature` };
    const reason = this.forbidden(signature, at);
    if (reason) return { status: "refused", reason };
    if (this.mode === "production" && isFixture(handler))
      return {
        status: "skipped",
        reason: `${signature.label}: a fixture handler is not mounted in production mode`,
      };
    const endpoints = hubEndpoints(signature).filter(
      (endpoint) => at === undefined || endpoint.listener === at,
    );
    if (endpoints.length === 0)
      return {
        status: "refused",
        reason: `${signature.label}: no Hub endpoint${
          at === undefined ? "" : ` on the ${at} listener`
        } to mount`,
      };
    for (const endpoint of endpoints) {
      const duplicate = this.routes().find(
        (route) =>
          sameEndpoint(route.endpoint, endpoint) &&
          (endpoint.direction === "hub-to-client"
            ? route.signature.key === signature.key
            : route.signature.routeName === signature.routeName),
      );
      if (duplicate)
        return {
          status: "refused",
          reason: `${signature.label}: already mounted on ${formatEndpoint(endpoint)}`,
        };
    }
    for (const endpoint of endpoints)
      this.add({ signature, endpoint, handler });
    return { status: "mounted" };
  }

  private routes(): Route[] {
    return [...this.requests.values(), this.deliveries].flat();
  }

  private add(route: Route): void {
    if (route.endpoint.direction === "hub-to-client") {
      this.deliveries.push(route);
      return;
    }
    const key = locator(route.endpoint);
    this.requests.set(key, [...(this.requests.get(key) ?? []), route]);
  }

  /** What is mounted, by signature label: derived, never declared. */
  advertised(): string[] {
    const mounted = this.routes();
    return [...new Set(mounted.map((r) => r.signature.label))].sort((a, b) =>
      a.localeCompare(b),
    );
  }

  private refuse(
    code: string,
    reason: string,
    ctx: Context,
    state: HubState = ctx.state,
    effects: readonly Effect[] = [],
  ): Response {
    const status = REFUSAL_STATUS[code];
    if (status === undefined || this.failures.get(code) !== status) {
      if (code === "internal-defect")
        throw new SkeletonDefect(
          `the coded failure catalog does not give internal-defect the status ${status}: ${reason}`,
        );
      return this.refuse(
        "internal-defect",
        `${code}: no catalog status (${reason})`,
        ctx,
        state,
        effects,
      );
    }
    this.refusals += 1;
    const payload = {
      code,
      reason: reason.slice(0, 500) || code,
      ...(code === "internal-defect"
        ? { traceId: `trace-${this.refusals}` }
        : {}),
    };
    const envelope = {
      kind: "error",
      v: 1,
      id: `err-${this.refusals}`,
      payload,
    };
    if (!this.codec.errorOk(envelope))
      throw new SkeletonDefect(`the ${code} envelope fails the contract`);
    return {
      status,
      body: JSON.stringify(envelope),
      reply: envelope,
      state,
      effects: [...effects],
    };
  }

  /** The reason a handler's status does not go with its reply, if it does not. */
  private statusProblem(route: Route, answer: Answer): string | undefined {
    const { status } = answer;
    if (route.endpoint.listener === "webhooks" && answer.reply === undefined)
      return WEBHOOK_ACK.includes(status)
        ? undefined
        : `${status} is not a webhook acknowledgement`;
    const reply = isRecord(answer.reply) ? answer.reply : {};
    if (
      reply.kind === "error" ||
      (reply.kind === "effect.refused" &&
        route.endpoint.listener !== "webhooks")
    ) {
      const code = isRecord(reply.payload) ? String(reply.payload.code) : "";
      return this.failures.get(code) === status
        ? undefined
        : `${status} is not the catalog's status for ${code}`;
    }
    if (route.endpoint.listener === "webhooks")
      return `${status} is not a webhook acknowledgement`;
    return status === 200
      ? undefined
      : `${status} does not go with a ${String(reply.kind)} reply`;
  }

  private finish(
    route: Route,
    sent: Sent,
    answer: Answer,
    ctx: Context,
  ): Response {
    const state = answer.state ?? ctx.state;
    const effects = answer.effects ?? [];
    if (!sent.ok)
      return this.refuse(
        "internal-defect",
        `${route.signature.label}: ${sent.reason}`,
        ctx,
        state,
        effects,
      );
    const problem = this.statusProblem(route, answer);
    if (problem)
      return this.refuse(
        "internal-defect",
        `${route.signature.label}: ${problem}`,
        ctx,
        state,
        effects,
      );
    return {
      status: answer.status,
      body: sent.body,
      reply: sent.body === "" ? undefined : JSON.parse(sent.body),
      state,
      effects,
    };
  }

  /** A request on a listener: unregistered routes answer `not-found`, refused requests the codec's own code. */
  handle(wire: Wire, ctx: Context = DEFAULT_CONTEXT): Response {
    const routes = this.requests.get(wireLocator(wire));
    if (!routes)
      return this.refuse(
        "not-found",
        `nothing is registered at ${wire.method} ${wire.path} on ${wire.listener}`,
        ctx,
      );
    const read = this.codec.read(wire, ctx.peer);
    if (!read.ok) return this.refuse(read.code, read.reason, ctx);
    const route = read.raw
      ? routes[0]
      : routes.find((r) => r.signature.routeName === read.name);
    if (!route)
      return this.refuse(
        "not-found",
        `${wire.listener} serves no ${read.name} here`,
        ctx,
      );
    const answer = route.handler.answer({
      signature: route.signature,
      endpoint: route.endpoint,
      message: read.message,
      caller: ctx.caller,
      clockMs: ctx.clockMs,
      state: ctx.state,
    });
    return this.finish(route, read.reply(answer.reply), answer, ctx);
  }

  /** The message a mounted delivery route would send, written and checked; refused when nothing is mounted. */
  deliver(
    key: string,
    endpoint: Endpoint,
    ctx: Context = DEFAULT_CONTEXT,
  ): Sent | Refused {
    const route = this.deliveries.find(
      (r) => r.signature.key === key && sameEndpoint(r.endpoint, endpoint),
    );
    if (!route)
      return {
        ok: false,
        code: "not-found",
        reason: `${key}: no delivery is mounted at ${formatEndpoint(endpoint)}`,
      };
    const answer = route.handler.answer({
      signature: route.signature,
      endpoint: route.endpoint,
      message: undefined,
      caller: ctx.caller,
      clockMs: ctx.clockMs,
      state: ctx.state,
    });
    if (answer.status !== 200)
      return {
        ok: false,
        code: "internal-defect",
        reason: `${key}: the delivery handler answered ${answer.status}`,
      };
    return this.codec.delivery(route.signature, route.endpoint, answer.reply);
  }
}

const sameEndpoint = (a: Endpoint, b: Endpoint): boolean =>
  a.listener === b.listener &&
  a.direction === b.direction &&
  a.route === b.route &&
  a.mcpTool === b.mcpTool;
