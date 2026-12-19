/**
 * Exercises every cutover Hub call signature end to end on the test-only
 * skeleton, on every endpoint it has on a Hub listener: the client binding
 * writes the request, the listener reads it, the fixture handler answers, the
 * listener writes the reply and the client binding reads it. Every delivery
 * is written by the Hub's side and read by the client's. Signatures with no
 * message schema are handled by name: a webhook is acknowledged without a
 * body, and `feed.watch` is reported only by its shared locator (its
 * `watchRecord` is a local output, not a wire message). Feed events are
 * checked as binding codec round trips, separate from controller delivery
 * evidence.
 */
import {
  type AudienceBinding,
  type Peer,
  readDelivery,
  readReply,
  type RouteBinding,
  type Wire,
  writeDelivery,
  writeRequest,
} from "../../../packages/protocol/src/contract/binding-runtime.ts";
import { isRecord } from "../../../lib/record.ts";
import { type Bindings, type Codec, routeOf } from "./codec.ts";
import { cutoverHub, type Samples, sampleOf } from "./fixtures.ts";
import { type Context, type Mode, Skeleton } from "./skeleton.ts";
import {
  type Endpoint,
  formatEndpoint,
  hubEndpoints,
  locator,
  methodAndPath,
  type Signature,
} from "./signatures.ts";
import type { Tally } from "./tally.ts";

/** Every viewer capability, so a positive case is never refused for one. */
export const ALL: Peer = {
  versions: [1],
  capabilities: [
    "work.read",
    "health.read",
    "fleet.read",
    "work.operate",
    "fleet.admin",
  ],
};

export const CONTEXT: Context = {
  caller: {},
  clockMs: 0,
  state: {},
  peer: ALL,
};

/** What a phase needs: the signatures, the generated bindings and the recorded samples. */
export interface Rig {
  readonly signatures: readonly Signature[];
  readonly bindings: Bindings;
  readonly samples: Samples;
  readonly codec: Codec;
  /** Status by code, from the protocol's coded failure catalog. */
  readonly failures: ReadonlyMap<string, number>;
  /** Routes the registry does not list, which the contract cases call. */
  readonly legacyRoutes: readonly { listener: string; route: string }[];
}

/** A skeleton over the rig's signatures, codec and failure catalog, with nothing mounted. */
export const buildSkeleton = (rig: Rig, mode: Mode): Skeleton =>
  new Skeleton(mode, rig.signatures, rig.codec, rig.failures);

export interface Unit {
  readonly signature: Signature;
  readonly endpoint: Endpoint;
  readonly id: string;
}

const REQUEST_SIDE = (e: Endpoint): boolean => e.direction !== "hub-to-client";

/** The wire a client binding writes for a signature's endpoint, or why none can be written. */
export function writeWire(
  rig: Rig,
  s: Signature,
  e: Endpoint,
): { wire: Wire; binding: AudienceBinding; route: RouteBinding } | string {
  const found = routeOf(rig.bindings, s, e);
  if (!found) return `no generated binding serves ${formatEndpoint(e)}`;
  const { binding, route } = found;
  const message = route.request
    ? sampleOf(rig.samples, s.requestSchemaRef)
    : undefined;
  if (route.request && message === undefined)
    return `no sample of ${s.requestSchemaRef ?? "its request"}`;
  const { path } = methodAndPath(e.route);
  const written = writeRequest(binding, route.name, message, ALL, {
    listener: e.listener,
    path,
    direction: e.direction,
  });
  return written.ok
    ? { wire: written.wire, binding, route }
    : `the client binding refused to write it: ${written.code}: ${written.reason}`;
}

/** The client binding reads the reply and it is the signature's own. */
function replyIssue(
  s: Signature,
  binding: AudienceBinding,
  name: string,
  body: string,
): string | undefined {
  const read = readReply(binding, name, body);
  if (!read.ok)
    return `the client binding refused the reply: ${read.code}: ${read.reason}`;
  const kind = isRecord(read.message) ? read.message.kind : undefined;
  return kind === s.replyKind
    ? undefined
    : `the reply is ${String(kind)}, not ${String(s.replyKind)}`;
}

/** Each feed event a route carries is written and read by the generated bindings alone. */
function eventCodecs(
  rig: Rig,
  u: Unit,
  binding: AudienceBinding,
  route: RouteBinding,
  tally: Tally,
): void {
  for (const event of u.signature.events) {
    const message = sampleOf(rig.samples, event.schemaRef);
    const sent = writeDelivery(binding, route.name, message);
    const read = sent.ok ? readDelivery(binding, route.name, sent.body) : sent;
    if (read.ok) tally.add("eventCodecs");
    else
      tally.fail(
        `${u.id}: the ${event.kind} event codec did not round-trip: ${read.reason}`,
      );
  }
}

function exerciseCall(
  rig: Rig,
  skeleton: Skeleton,
  u: Unit,
  tally: Tally,
): boolean {
  const prepared = writeWire(rig, u.signature, u.endpoint);
  if (typeof prepared === "string") return failed(tally, u, prepared);
  const response = skeleton.handle(prepared.wire, CONTEXT);
  if (response.status !== 200)
    return failed(
      tally,
      u,
      `answered ${response.status}, not 200: ${response.body.slice(0, 160)}`,
    );
  const issue = replyIssue(
    u.signature,
    prepared.binding,
    prepared.route.name,
    response.body,
  );
  if (issue) return failed(tally, u, issue);
  tally.add("requests");
  tally.add("replies");
  eventCodecs(rig, u, prepared.binding, prepared.route, tally);
  return true;
}

/** The wire a unit's request is sent as; undefined for a delivery, which is not sent. */
export function unitWire(rig: Rig, u: Unit): Wire | string | undefined {
  if (u.endpoint.direction === "hub-to-client") return undefined;
  if (u.endpoint.listener === "webhooks")
    return {
      ...methodAndPath(u.endpoint.route),
      listener: u.endpoint.listener,
      direction: u.endpoint.direction,
      body: "{}",
    };
  const prepared = writeWire(rig, u.signature, u.endpoint);
  return typeof prepared === "string" ? prepared : prepared.wire;
}

function failed(tally: Tally, u: Unit, why: string): false {
  tally.fail(`${u.id}: ${why}`);
  return false;
}

function exerciseWebhook(
  rig: Rig,
  skeleton: Skeleton,
  u: Unit,
  tally: Tally,
): boolean {
  const wire = unitWire(rig, u);
  if (typeof wire !== "object") return failed(tally, u, "no webhook wire");
  const response = skeleton.handle(wire, CONTEXT);
  if (response.status !== 202 || response.body !== "")
    return failed(
      tally,
      u,
      `a webhook was answered ${response.status} ${response.body.slice(0, 80)}, not 202 with no body`,
    );
  tally.add("webhooks");
  return true;
}

/** A signature with no wire message of its own is counted only by its shared locator. */
function exerciseDelegated(rig: Rig, u: Unit, tally: Tally): boolean {
  const here = locator(u.endpoint);
  const carrier = cutoverHub(rig.signatures).find(
    (o) =>
      o !== u.signature &&
      hubEndpoints(o).some((e) => REQUEST_SIDE(e) && locator(e) === here),
  );
  if (!carrier)
    return failed(
      tally,
      u,
      "it has no wire message and no other signature serves its locator",
    );
  tally.add("delegatedLocators");
  return true;
}

function exerciseDelivery(
  rig: Rig,
  skeleton: Skeleton,
  u: Unit,
  tally: Tally,
): boolean {
  if (u.signature.requestKind === undefined)
    return exerciseDelegated(rig, u, tally);
  const sent = skeleton.deliver(u.signature.key, u.endpoint, CONTEXT);
  if (!sent.ok)
    return failed(tally, u, `the delivery was not written: ${sent.reason}`);
  const found = routeOf(rig.bindings, u.signature, u.endpoint);
  if (!found)
    return failed(tally, u, "no generated binding serves its delivery");
  const read = readDelivery(found.binding, found.route.name, sent.body);
  if (!read.ok)
    return failed(
      tally,
      u,
      `the client binding refused the delivery: ${read.code}: ${read.reason}`,
    );
  tally.add("deliveries");
  return true;
}

function exerciseUnit(
  rig: Rig,
  skeleton: Skeleton,
  u: Unit,
  tally: Tally,
): boolean {
  if (u.endpoint.listener === "webhooks")
    return exerciseWebhook(rig, skeleton, u, tally);
  if (u.endpoint.direction === "hub-to-client")
    return exerciseDelivery(rig, skeleton, u, tally);
  return exerciseCall(rig, skeleton, u, tally);
}

/** Every cutover Hub signature on each of its Hub endpoints. */
export const hubUnits = (signatures: readonly Signature[]): Unit[] =>
  cutoverHub(signatures).flatMap((signature) =>
    hubEndpoints(signature).map((endpoint) => ({
      signature,
      endpoint,
      id: `${signature.label} at ${formatEndpoint(endpoint)}`,
    })),
  );

/** Exercises every unit on a test-mode skeleton and fails on any that was not. */
export function exerciseHub(rig: Rig, skeleton: Skeleton, tally: Tally): void {
  const units = hubUnits(rig.signatures);
  tally.add("endpoints", units.length);
  const missed = units.filter((u) => {
    const ok = exerciseUnit(rig, skeleton, u, tally);
    if (ok) tally.exercised.push(u.id);
    return !ok;
  });
  if (missed.length > 0)
    tally.fail(
      `never exercised end to end: ${missed.map((u) => u.id).join("; ")}`,
    );
}
