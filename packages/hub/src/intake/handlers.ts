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
import type { DeliveredItem, DeliveryMapping } from "./delivery.ts";
import { type DrainStorage, notifyWork, type WorkNotice } from "./drain.ts";
import { mapGithubDelivery } from "./github-delivery.ts";
import { mapLinearDelivery } from "./linear-delivery.ts";
import type { SourceScope } from "./scope.ts";
import type { StoragePort } from "./storage-port.ts";
import type { Json } from "./values.ts";

export type WebhookStorage = StoragePort<"recordWebhookDelivery"> &
  DrainStorage;

export interface WebhookHandlerOptions extends WorkNotice {
  readonly storage: WebhookStorage;
  readonly scope: SourceScope;
  /** The stable ID of the forge whose webhook secret the listener checks. */
  readonly forgeId: string;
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
  scope: SourceScope,
  concerns: readonly Concern[],
): Promise<readonly Concern[]> {
  const kept: Concern[] = [];
  for (const concern of concerns) {
    const answer = await scope.check(concern.subject);
    // Nothing was proved, so the source must send the delivery again.
    if (answer.kind === "unavailable")
      throw new RequestRefusal("recovery-paused", RETRY_MS);
    if (answer.kind === "served") kept.push(concern);
  }
  if (kept.length === 0) throw new RequestRefusal("unauthorized");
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

/** Keep one obligation, then tell the work partition. Whether it is new. */
async function record(
  options: WebhookHandlerOptions,
  { target, identity }: DeliveredItem,
  bodyDigest: string,
  { deliveryHint, signal }: HubRequest,
): Promise<boolean> {
  const decision = await options.storage.recordWebhookDelivery({
    ...target,
    authenticatedIdentity: identity,
    bodyDigest,
    ...(deliveryHint === undefined ? {} : { providerDeliveryId: deliveryHint }),
    receivedAtMs: options.nowMs(),
  });
  if (!decision.ok) throw storageRefusal(decision.code);
  await notifyWork(options, target.partition, signal);
  return decision.changed;
}

type DeliveryMapper = (payload: Json, bodyDigest: string) => DeliveryMapping;

const digestOf = (body: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(body).digest("hex")}`;

/** A tracker signs the send time with the event, so sending the event again
 * changes the bytes. The digest leaves that one field out, and a redelivery
 * stays the same event. Every other field still tells two events apart. */
function eventDigest(
  source: WebhookSource,
  payload: Json,
  rawBody: Uint8Array,
): string {
  if (source !== "linear") return digestOf(rawBody);
  const { webhookTimestamp: _sentAtMs, ...event } = payload;
  return digestOf(JSON.stringify(event));
}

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
    await served(options.scope, [mapped]);
    return REPLY.ignored;
  }
  let recorded = false;
  for (const item of await served(options.scope, mapped.items))
    recorded = (await record(options, item, bodyDigest, request)) || recorded;
  return recorded ? REPLY.recorded : REPLY.duplicate;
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
