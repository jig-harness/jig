// Scope: the two webhook handlers (OP-SRC-01, OP-SRC-02). The listener has
// already verified the signature over the exact bytes. A delivery is kept as
// an obligation to read its item again, never as a fact, and it is durable
// before the reply says so.
import { createHash } from "node:crypto";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type {
  HubHandler,
  HubReply,
  HubRequest,
  WebhookSource,
} from "../server/types.ts";
import { object } from "../server/wire.ts";
import type { StorageRefusal } from "../storage/index.ts";
import { faultKind } from "./defect.ts";
import type { DeliveredItem, DeliveryMapping } from "./delivery.ts";
import { type DrainStorage, notifyWork, type WorkNotice } from "./drain.ts";
import { mapGithubDelivery } from "./github-delivery.ts";
import { mapLinearDelivery } from "./linear-delivery.ts";
import type { SourceScope } from "./scope.ts";
import type { StoragePort } from "./storage-port.ts";
import { subjectPartition } from "./targets.ts";
import type { Json } from "./values.ts";

export type WebhookStorage = StoragePort<
  "recordWebhookDelivery" | "issueNamespaces"
> &
  DrainStorage;

export interface WebhookHandlerOptions extends WorkNotice {
  readonly storage: WebhookStorage;
  readonly scope: SourceScope;
  /** The stable ID of the forge whose webhook secret the listener checks. */
  readonly forgeId: string;
  /** The Linear organization and teams this Hub is configured to read.
   * A signed event for another team of that organization is acknowledged as
   * `200 ignored` instead of `401`, so a workspace-wide webhook stays enabled. */
  readonly linear?: {
    readonly organizationId: string;
    readonly teamIds: ReadonlySet<string>;
  };
}

const RETRY_MS = 2_000;

const REPLY = {
  recorded: { status: 202, message: { result: "recorded" } },
  duplicate: { status: 200, message: { result: "duplicate" } },
  ignored: { status: 200, message: { result: "ignored" } },
} as const satisfies Record<string, HubReply>;

function isUnconfiguredLinearTeam(
  { linear }: WebhookHandlerOptions,
  subject: SourceSubject,
): boolean {
  return (
    linear !== undefined &&
    subject.kind === "tracker" &&
    subject.trackerInstanceId === linear.organizationId &&
    !linear.teamIds.has(subject.trackerNamespace)
  );
}

/** Keep what this Hub serves of the sources an event concerns. An event for an
 * unconfigured team of the configured Linear organization is ignored with 200
 * so Linear does not disable a workspace-wide webhook; any other unserved
 * source is refused, so a replay elsewhere writes nothing. */
async function served<Concern extends { readonly subject: SourceSubject }>(
  options: WebhookHandlerOptions,
  concerns: readonly Concern[],
): Promise<readonly Concern[]> {
  const { scope, onDefect } = options;
  const kept: Concern[] = [];
  let ignoredUnconfigured = false;
  let rejected = false;
  for (const concern of concerns) {
    if (isUnconfiguredLinearTeam(options, concern.subject)) {
      ignoredUnconfigured = true;
      continue;
    }
    const answer = await scope.check(concern.subject);
    // Nothing was proved, so the source must send the delivery again.
    if (answer.kind === "unavailable") {
      const partition = subjectPartition(concern.subject);
      onDefect?.({ stage: "scope", partition, cause: answer.cause });
      throw new RequestRefusal("recovery-paused", RETRY_MS);
    }
    if (answer.kind === "served") kept.push(concern);
    else rejected = true;
  }
  if (kept.length > 0) return kept;
  if (ignoredUnconfigured && !rejected) return [];
  throw new RequestRefusal("unauthorized");
}

function storageRefusal(code: StorageRefusal): RequestRefusal {
  switch (code) {
    case "busy":
      return new RequestRefusal("hub-busy", RETRY_MS);
    // An identity holds its item and body digest, so two can never conflict.
    case "revision-conflict":
      return new RequestRefusal("internal-defect");
    default:
      return new RequestRefusal("recovery-paused", RETRY_MS);
  }
}

type WebhookDelivery = Parameters<WebhookStorage["recordWebhookDelivery"]>[0];

/** What became of one item of a delivery. `unkept` is final: the Hub has no
 * partition for the source, and sending the event again would not add one. */
type Kept = "recorded" | "duplicate" | "unkept";

/** Make one delivery durable. The source learns a closed code at most, so the
 * supervisor is told what stood in the way. */
async function keep(
  { storage, onDefect }: WebhookHandlerOptions,
  delivery: WebhookDelivery,
): Promise<Kept> {
  const { partition } = delivery;
  const report = (cause: string) =>
    onDefect?.({ stage: "delivery", partition, cause });
  try {
    const decision = await storage.recordWebhookDelivery(delivery);
    if (decision.ok) return decision.changed ? "recorded" : "duplicate";
    report(decision.code);
    if (decision.code === "missing-partition") return "unkept";
    throw storageRefusal(decision.code);
  } catch (error) {
    if (!(error instanceof RequestRefusal)) report(faultKind(error));
    throw error;
  }
}

/** Keep one obligation, then tell the work partition. */
async function record(
  options: WebhookHandlerOptions,
  { target, identity }: DeliveredItem,
  bodyDigest: string,
  { deliveryHint, signal }: HubRequest,
): Promise<Kept> {
  const kept = await keep(options, {
    ...target,
    authenticatedIdentity: identity,
    bodyDigest,
    ...(deliveryHint === undefined ? {} : { providerDeliveryId: deliveryHint }),
    receivedAtMs: options.nowMs(),
  });
  if (kept !== "unkept") await notifyWork(options, target.partition, signal);
  return kept;
}

/** The items an event concerns: those it names, or its issue in every place the
 * Hub keeps a row of it. */
async function itemsOf(
  { storage }: WebhookHandlerOptions,
  mapped: Extract<DeliveryMapping, { kind: "tracked" | "unplaced" }>,
): Promise<readonly DeliveredItem[]> {
  if (mapped.kind === "tracked") return mapped.items;
  const { partition, issueId, itemIn } = mapped;
  const places = await storage.issueNamespaces(partition, issueId);
  return places.flatMap((place) => (place === null ? [] : [itemIn(place)]));
}

type DeliveryMapper = (payload: Json, bodyDigest: string) => DeliveryMapping;

const digestOf = (body: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(body).digest("hex")}`;

/** An object with its keys in one order, for `JSON.stringify`. A tracker's
 * numbers have fractions, which the storage's own encoder refuses. */
const inKeyOrder = (_key: string, value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
      )
    : value;

/** A tracker signs the send time with the event, so sending the event again
 * changes the bytes. The digest leaves that one field out and takes the others
 * in one order, and a redelivery stays the same event. Every other field still tells two events apart. */
function eventDigest(
  source: WebhookSource,
  payload: Json,
  rawBody: Uint8Array,
): string {
  if (source !== "linear") return digestOf(rawBody);
  const { webhookTimestamp: _sentAtMs, ...event } = payload;
  return digestOf(JSON.stringify(event, inKeyOrder));
}

/** What a recorded delivery is answered with. GitHub takes any 2xx. Linear
 * counts only 200 as delivered, and otherwise sends the event again and may
 * disable the webhook. */
const recordedFor = (source: WebhookSource): HubReply =>
  source === "linear" ? { ...REPLY.recorded, status: 200 } : REPLY.recorded;

async function intake(
  options: WebhookHandlerOptions,
  source: WebhookSource,
  map: DeliveryMapper,
  request: HubRequest,
): Promise<HubReply> {
  const { message, rawBody } = request;
  const payload = object(message);
  if (!payload) throw new RequestRefusal("invalid-request");
  const bodyDigest = eventDigest(source, payload, rawBody);
  const mapped = map(payload, bodyDigest);
  if (mapped.kind === "invalid") throw new RequestRefusal("invalid-request");
  if (mapped.kind === "unscoped") return REPLY.ignored;
  if (mapped.kind === "untracked") {
    await served(options, [mapped]);
    return REPLY.ignored;
  }
  const items = await itemsOf(options, mapped);
  if (items.length === 0) return REPLY.ignored;
  const active = await served(options, items);
  if (active.length === 0) return REPLY.ignored;
  const kept = new Set<Kept>();
  for (const item of active)
    kept.add(await record(options, item, bodyDigest, request));
  if (kept.has("recorded")) return recordedFor(source);
  return kept.has("duplicate") ? REPLY.duplicate : REPLY.ignored;
}

/** The handlers for `HubHandlers.webhooks`, by the listener's source name. */
export function createWebhookHandlers(
  options: WebhookHandlerOptions,
): Readonly<Record<WebhookSource, HubHandler>> {
  const { forgeId } = options;
  return {
    github: (request) =>
      intake(
        options,
        "github",
        (payload, bodyDigest) =>
          mapGithubDelivery(payload, { forgeId, bodyDigest }),
        request,
      ),
    linear: (request) =>
      intake(
        options,
        "linear",
        (payload, bodyDigest) => mapLinearDelivery(payload, { bodyDigest }),
        request,
      ),
  };
}
