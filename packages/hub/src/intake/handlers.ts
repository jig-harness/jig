// Scope: the two webhook handlers (OP-SRC-01, OP-SRC-02). The listener has
// already verified the signature over the exact bytes. A delivery is kept as
// an obligation to read its item again, never as a fact, and it is durable
// before the reply says so.
import { createHash } from "node:crypto";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import { failedCheck, RequestRefusal } from "../server/refusal.ts";
import type {
  HubHandler,
  HubReply,
  HubRequest,
  WebhookSource,
} from "../server/types.ts";
import { object } from "../server/wire.ts";
import type { SourceTarget, StorageRefusal } from "../storage/index.ts";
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
  readonly linear?: {
    readonly organizationId: string;
    readonly teamIds: readonly string[];
  };
  /** Told which label a recorded GitHub event put on an item or took off it. */
  readonly onLabel?: (target: SourceTarget, label: string) => void;
  /** Told of a signed delivery answered 2xx with nothing to read: a kind the
   * Hub does not use, or an item it keeps no row of. */
  readonly onIgnored?:
    | ((source: WebhookSource, event: string) => void)
    | undefined;
}

const RETRY_MS = 2_000;

const REPLY = {
  recorded: { status: 202, message: { result: "recorded" } },
  duplicate: { status: 200, message: { result: "duplicate" } },
  ignored: { status: 200, message: { result: "ignored" } },
} as const satisfies Record<string, HubReply>;

/** Keep what this Hub serves of the sources an event concerns. An event of
 * none of them is refused, so a replay elsewhere writes nothing. */
async function served<Concern extends { readonly subject: SourceSubject }>(
  { scope, onDefect }: WebhookHandlerOptions,
  concerns: readonly Concern[],
): Promise<readonly Concern[]> {
  const kept: Concern[] = [];
  for (const concern of concerns) {
    const answer = await scope.check(concern.subject, true);
    // Nothing was proved, so the source must send the delivery again.
    if (answer.kind === "unavailable") {
      const partition = subjectPartition(concern.subject);
      onDefect?.({ stage: "scope", partition, cause: answer.cause });
      throw new RequestRefusal("recovery-paused", RETRY_MS);
    }
    if (answer.kind === "served") kept.push(concern);
  }
  if (kept.length === 0) throw failedCheck("scope", "unauthorized");
  return kept;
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
  { target, identity, baseMove, baseOnly }: DeliveredItem,
  bodyDigest: string,
  { deliveryHint, signal }: HubRequest,
  label: string | undefined,
): Promise<Kept> {
  const kept = await keep(options, {
    ...target,
    authenticatedIdentity:
      baseMove && deliveryHint !== undefined
        ? JSON.stringify([identity, deliveryHint])
        : identity,
    bodyDigest,
    ...(deliveryHint === undefined ? {} : { providerDeliveryId: deliveryHint }),
    receivedAtMs: options.nowMs(),
    ...(baseMove ? { baseMove } : {}),
    ...(baseOnly ? { baseOnly } : {}),
  });
  if (kept === "recorded" && label !== undefined)
    options.onLabel?.(target, label);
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

function configuredConcerns<
  Concern extends { readonly subject: SourceSubject },
>(
  options: WebhookHandlerOptions,
  concerns: readonly Concern[],
): readonly Concern[] {
  const { linear } = options;
  return concerns.filter(
    ({ subject }) =>
      subject.kind !== "tracker" ||
      linear === undefined ||
      linear.teamIds.includes(subject.trackerNamespace),
  );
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

function changedGithubLabel(payload: Json): string | undefined {
  if (payload.action !== "labeled" && payload.action !== "unlabeled")
    return undefined;
  const label = object(payload.label)?.name;
  return typeof label === "string" ? label : undefined;
}

async function intake(
  options: WebhookHandlerOptions,
  source: WebhookSource,
  map: DeliveryMapper,
  request: HubRequest,
): Promise<HubReply> {
  const { message, rawBody } = request;
  const payload = object(message);
  if (!payload) throw failedCheck("body", "invalid-request");
  if (
    source === "linear" &&
    options.linear &&
    payload.organizationId !== options.linear.organizationId
  )
    throw failedCheck("scope", "unauthorized");
  const ignored = () => {
    options.onIgnored?.(source, request.webhookEvent ?? "unknown");
    return REPLY.ignored;
  };
  const bodyDigest = eventDigest(source, payload, rawBody);
  const mapped = map(payload, bodyDigest);
  if (mapped.kind === "invalid") throw failedCheck("shape", "invalid-request");
  if (mapped.kind === "unscoped") return ignored();
  if (mapped.kind === "untracked") {
    const concerns = configuredConcerns(options, [mapped]);
    if (concerns.length > 0) await served(options, concerns);
    return ignored();
  }
  const items = configuredConcerns(options, await itemsOf(options, mapped));
  if (items.length === 0) return ignored();
  const kept = new Set<Kept>();
  const label = source === "github" ? changedGithubLabel(payload) : undefined;
  for (const item of await served(options, items))
    kept.add(await record(options, item, bodyDigest, request, label));
  if (kept.has("recorded")) return recordedFor(source);
  return kept.has("duplicate") ? REPLY.duplicate : ignored();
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
