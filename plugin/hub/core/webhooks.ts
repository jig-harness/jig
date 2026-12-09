/**
 * Webhook intake: verify, bound, admit and acknowledge each delivery from
 * the hub's GitHub App and Linear application on `/webhooks/<source>`
 * ([design/control-plane.md § The world view: events first, reconciled](../../../design/control-plane.md#the-world-view-events-first-reconciled),
 * [§ Reaching the hub](../../../design/control-plane.md#reaching-the-hub-only-the-webhook-path-is-public)).
 *
 * Each delivery is one unit, the adapter's `runUnit` around its handler,
 * and runs in this order:
 *
 * 1. **Bound**: a body over 25 MiB is refused (413) before anything else.
 * 2. **Verify**: the HMAC-SHA256 over the exact body bytes, against each
 *    live secret of the source (two while one replaces the other), before
 *    anything is parsed; a delivery that does not verify answers 401 and
 *    leaves nothing behind.
 * 3. **Rate**: per source, at most 500 deliveries in any one second
 *    (a CI fan-out is one burst) and at most 100 a second on average over
 *    the 10 seconds ending with this one, counted in storage by one
 *    conditional statement; a delivery above either is answered 429 and
 *    not counted. GitHub's refused deliveries come back through the
 *    redrive job (`redrive.ts`); Linear retries its own.
 * 4. **Parse and route**: a GitHub delivery belongs to its repository's
 *    partition, or the directory's when it names none. Linear deliveries
 *    go to the directory, since no repository maps to a Linear issue yet;
 *    one whose own timestamp is more than a minute from the clock is
 *    refused.
 * 5. **Linear queue filter**: a delivery that concerns no issue (a
 *    project's, a cycle's, a document's) is acknowledged and dropped,
 *    counted as filtered, since the world view holds issues only. A
 *    delivery for an issue outside every served queue is dropped the same
 *    way, unless the hub holds that issue (a body kept for it, or its copy
 *    in the world view): then it is admitted as the issue's departure, and
 *    the bodies kept and the facts copied for the issue are cleared. A delivery that names no
 *    team, such as a comment, is filtered too unless the hub holds its
 *    issue: the hub admits nothing
 *    it cannot place in a served queue, and the reconciliation sweep
 *    brings such an issue in. The decision is made in storage, in the
 *    transaction that writes it (`admitIssueDelivery`).
 * 6. **Admit and acknowledge**: one statement admits the delivery,
 *    ignoring a delivery id or a body the partition already holds, and
 *    the answer goes back at once; the apply job is asked to run soon. A
 *    body that would take its partition past `BODY_BUDGET` in pending bodies is not kept:
 *    the delivery is admitted by id, marked for an authoritative re-read
 *    and counted as `admitted-reread`; the re-read is the apply job's
 *    (`APPLY_JOB`).
 *
 * Nothing is kept in memory between deliveries.
 */
import { githubDeliveryOwner } from "./github-owners.ts";
import { ok, type Outcome } from "../../shared/outcome.ts";
import type { Field } from "./observability.ts";
import { DIRECTORY_PARTITION } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import { codedResponse } from "./routes.ts";
import { METRIC } from "./signals.ts";
import type { HubRequest, HubResponse, RequestHandler } from "./serving.ts";
import type { UnitContext } from "./unit.ts";
import {
  type Admission,
  admitDelivery,
  admitIssueDelivery,
  type DeliveryInput,
  indexAdmittedDelivery,
  type IssuePlace,
  takeWebhookSlot,
  type WebhookSource,
} from "./webhook-operations.ts";
import {
  githubPartition,
  githubReadHint,
  linearEvent,
  linearPlacementVersion,
  linearSubject,
  linearTimestamp,
  type Payload,
  parsePayload,
} from "./webhook-payload.ts";
import { bodyHash, signedBy } from "./webhook-signature.ts";

/** The largest body taken: GitHub's own cap on a payload. */
export const WEBHOOK_BODY_LIMIT = 25 * 1024 * 1024;
/** The most deliveries one source may send in any one second. */
export const WEBHOOK_BURST = 500;
/** The sustained rate: the most deliveries a second one source may send on average over the window. */
export const DELIVERIES_PER_SECOND = 100;
/**
 * How many seconds the sustained rate is averaged over, the second of the
 * delivery included. Shorter than the retention of the second counts
 * (`RETENTION.webhookRate`), which the window reads.
 */
export const WEBHOOK_RATE_WINDOW_SECONDS = 10;
/** The bytes of unapplied delivery bodies one partition holds at most: 100 MiB. */
const BODY_BUDGET = 100 * 1024 * 1024;
/** How far a Linear delivery's own timestamp may be from the clock. */
const LINEAR_TIMESTAMP_SKEW_MS = 60_000;

/**
 * The job that applies admitted deliveries to the world view. It is
 * registered and asked to run after each admission.
 */
export const APPLY_JOB = "webhooks:apply";

/** Where each source puts its signature, and how the value is written. */
const SIGNATURE: Readonly<
  Record<WebhookSource, { header: string; prefix: string }>
> = {
  github: { header: "x-hub-signature-256", prefix: "sha256=" },
  linear: { header: "linear-signature", prefix: "" },
};

/** Where each source names its delivery. */
const DELIVERY_HEADER: Readonly<Record<WebhookSource, string>> = {
  github: "x-github-delivery",
  linear: "linear-delivery",
};

/** What intake needs beyond the ports. */
export interface WebhookIntake {
  /** The sources served; a path naming another answers 404. */
  readonly sources: readonly WebhookSource[];
  /**
   * The secrets a delivery from `source` may be signed with, at most two,
   * newest last; none when no secret is set, which refuses every delivery.
   */
  secrets(
    context: UnitContext,
    source: WebhookSource,
  ): Promise<Outcome<readonly string[], string>>;
  /** The Linear teams whose issues the hub serves, by key in upper case (`ENG`). */
  readonly linearQueues: readonly string[];
  readonly githubOwners?: readonly string[];
  /** The bytes of bodies one partition holds at most; `BODY_BUDGET` when absent. */
  readonly bodyBudget?: number;
}

/** Every outcome a delivery's counted event name is built from at runtime. */
const OUTCOMES = [
  "admitted",
  "duplicate-id",
  "replayed-body",
  "admitted-reread",
  "ping",
  "filtered",
  "owner-not-served",
  "departure",
  "refused",
  "rate-limited",
] as const;

/** What became of a delivery, as the answer and the telemetry name it. */
type Outcomes = (typeof OUTCOMES)[number];

function acknowledged(
  status: number,
  outcome: Outcomes,
  deliveryId: string,
): HubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ acknowledged: true, outcome, delivery: deliveryId }),
  };
}

/** Counts one delivery's outcome: an event and a metric sample. */
function count(
  ports: Pick<HubPorts, "observability" | "clock">,
  context: UnitContext,
  source: WebhookSource,
  outcome: Outcomes,
  code?: string,
): void {
  const at = ports.clock.now();
  const fields: Record<string, Field> = { source, outcome };
  ports.observability.event(context, {
    name: `hub.webhook.${outcome}`,
    at,
    ...(code === undefined ? {} : { code }),
    fields,
  });
  ports.observability.metric(context, {
    name: METRIC.webhookDeliveries,
    value: 1,
    at,
    labels: { source, outcome },
  });
}

/** A refusal, counted. */
function refused(
  ports: Pick<HubPorts, "observability" | "clock">,
  context: UnitContext,
  source: WebhookSource,
  status: number,
  code: string,
  reason: string,
): Outcome<HubResponse> {
  count(
    ports,
    context,
    source,
    status === 429 ? "rate-limited" : "refused",
    code,
  );
  return ok(codedResponse(status, code, reason));
}

/** A storage failure as the answer the sender retries or the redrive finds, counted with its code and reason. */
function unavailable(
  ports: Pick<HubPorts, "observability" | "clock">,
  context: UnitContext,
  source: WebhookSource,
  failure: { readonly code: string; readonly reason: string },
): Outcome<HubResponse> {
  const at = ports.clock.now();
  ports.observability.event(context, {
    name: "hub.webhook.unavailable",
    at,
    code: failure.code,
    fields: { source, outcome: "unavailable", reason: failure.reason },
  });
  ports.observability.metric(context, {
    name: METRIC.webhookDeliveries,
    value: 1,
    at,
    labels: { source, outcome: "unavailable" },
  });
  return ok(codedResponse(503, "unavailable", failure.reason));
}

/** The delivery's signature as hex, without its source's prefix; null when it sent none. */
function signatureOf(
  source: WebhookSource,
  request: HubRequest,
): string | null {
  const { header, prefix } = SIGNATURE[source];
  const value = request.signatureHeaders[header];
  if (value === undefined || !value.startsWith(prefix)) return null;
  return value.slice(prefix.length);
}

/** A delivery verified, counted within the rate and parsed. */
interface Verified {
  readonly payload: Payload;
  readonly text: string;
  readonly deliveryId: string;
}

/** A refusal as `verify` answers it. */
type Refusal = { answer: Outcome<HubResponse> };

/**
 * A secrets provider that failed (a file another user can read, one that
 * does not parse or cannot be read): refused 503, and the failure's code
 * and reason recorded, since no delivery verifies until a person fixes it.
 */
function secretsUnavailable(
  ports: Pick<HubPorts, "observability" | "clock">,
  context: UnitContext,
  source: WebhookSource,
  failure: { readonly code: string; readonly reason: string },
): Refusal {
  ports.observability.event(context, {
    name: "hub.webhook.secrets-unavailable",
    at: ports.clock.now(),
    code: failure.code,
    fields: { source, reason: failure.reason },
  });
  return {
    answer: refused(
      ports,
      context,
      source,
      503,
      "secrets-unavailable",
      `the ${source} webhook secrets cannot be read`,
    ),
  };
}

/** Steps 1 and 2 of the module comment: null when the delivery is bounded and signed, else its refusal. */
async function authenticate(
  ports: Pick<HubPorts, "observability" | "clock">,
  intake: WebhookIntake,
  source: WebhookSource,
  context: UnitContext,
  request: HubRequest,
  refuse: (status: number, code: string, reason: string) => Refusal,
): Promise<Refusal | null> {
  if (request.body.byteLength > WEBHOOK_BODY_LIMIT)
    return refuse(413, "too-large", "a delivery's body is at most 25 MiB");
  if (request.method !== "POST")
    return refuse(405, "method-not-allowed", "a delivery is a POST");
  const secrets = await intake.secrets(context, source);
  if (!secrets.ok)
    return secretsUnavailable(ports, context, source, secrets.failure);
  if (secrets.value.length === 0)
    return refuse(503, "not-configured", `no ${source} webhook secret is set`);
  const signature = signatureOf(source, request);
  if (signature === null)
    return refuse(401, "unsigned", "the delivery carries no signature");
  return (await signedBy(secrets.value, request.body, signature))
    ? null
    : refuse(401, "bad-signature", "the signature does not verify");
}

/** Steps 1 to 4 of the module comment: the verified delivery, or the answer that refuses it. */
async function verify(
  ports: HubPorts,
  intake: WebhookIntake,
  source: WebhookSource,
  context: UnitContext,
  request: HubRequest,
  onVerified?: () => void,
): Promise<{ verified: Verified } | Refusal> {
  const refuse = (status: number, code: string, reason: string) => ({
    answer: refused(ports, context, source, status, code, reason),
  });
  const unsigned = await authenticate(
    ports,
    intake,
    source,
    context,
    request,
    refuse,
  );
  if (unsigned !== null) return unsigned;
  // The signature verified: the source is delivering. Everything a later
  // refusal says (the rate slot, the parse, the delivery id) is about this
  // delivery, not about the source being live, so the verified count a
  // source's feed age reads is emitted here, before those checks.
  onVerified?.();
  const slot = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    takeWebhookSlot,
    {
      source,
      secondAt: Math.floor(request.receivedAt / 1000) * 1000,
      burst: WEBHOOK_BURST,
      windowSeconds: WEBHOOK_RATE_WINDOW_SECONDS,
      windowCap: DELIVERIES_PER_SECOND * WEBHOOK_RATE_WINDOW_SECONDS,
    },
  );
  if (!slot.ok)
    return { answer: unavailable(ports, context, source, slot.failure) };
  if (!slot.value.taken)
    return refuse(
      429,
      "rate-limited",
      `at most ${WEBHOOK_BURST} deliveries in one second and ${DELIVERIES_PER_SECOND} a second on average over ${WEBHOOK_RATE_WINDOW_SECONDS} seconds`,
    );
  const text = new TextDecoder().decode(request.body);
  const payload = parsePayload(text);
  if (payload === null)
    return refuse(400, "malformed", "the body is not a JSON object");
  const deliveryId = request.signatureHeaders[DELIVERY_HEADER[source]] ?? "";
  return deliveryId === ""
    ? refuse(400, "no-delivery-id", "the delivery names no delivery id")
    : { verified: { payload, text, deliveryId } };
}

/** Asks the apply job to run soon; a refusal is reported, and the next admission or run asks again. */
async function applySoon(ports: HubPorts, context: UnitContext): Promise<void> {
  const asked = await ports.scheduling.runSoon(context, APPLY_JOB);
  if (!asked.ok)
    ports.observability.event(context, {
      name: "hub.webhook.apply-not-scheduled",
      at: ports.clock.now(),
      code: asked.failure.code,
      fields: { job: APPLY_JOB, reason: asked.failure.reason },
    });
}

/** What admitting `verified` stores: its row, its body, its hash and the partition's budget. */
async function deliveryInput(
  intake: WebhookIntake,
  request: HubRequest,
  { text, deliveryId }: Pick<Verified, "text" | "deliveryId">,
  source: WebhookSource,
  event: string,
): Promise<DeliveryInput> {
  return {
    source,
    deliveryId,
    event,
    receivedAt: request.receivedAt,
    bodyHash: await bodyHash(request.body),
    body: text,
    bodyBudget: intake.bodyBudget ?? BODY_BUDGET,
  };
}

/** Admits a verified GitHub delivery to its repository's partition, then indexes its id in the directory. */
async function admitGithub(
  ports: HubPorts,
  intake: WebhookIntake,
  context: UnitContext,
  request: HubRequest,
  { payload, text, deliveryId }: Verified,
): Promise<Outcome<HubResponse>> {
  const event = request.signatureHeaders["x-github-event"] ?? "unknown";
  // GitHub's ping when a webhook is set up or tested: acknowledged, never admitted.
  if (event === "ping") {
    count(ports, context, "github", "ping");
    return ok(acknowledged(200, "ping", deliveryId));
  }
  if (intake.githubOwners !== undefined) {
    const owner = await githubDeliveryOwner(
      ports.outbound,
      context,
      intake.githubOwners,
      payload.installation,
    );
    if (!owner.ok) return unavailable(ports, context, "github", owner.failure);
    if (owner.value !== "served") {
      count(ports, context, "github", "owner-not-served", owner.value);
      return ok(acknowledged(200, "owner-not-served", deliveryId));
    }
  }
  const partition = githubPartition(payload);
  const admitted = await ports.storage.run(context, partition, admitDelivery, {
    ...(await deliveryInput(
      intake,
      request,
      { text, deliveryId },
      "github",
      event,
    )),
    hint: githubReadHint(payload, event),
  });
  if (!admitted.ok)
    return unavailable(ports, context, "github", admitted.failure);
  const { admission, reread, heldBodyBytes } = admitted.value;
  if (heldBodyBytes !== null)
    ports.observability.metric(context, {
      name: METRIC.webhookHeldBodyBytes,
      value: heldBodyBytes,
      at: ports.clock.now(),
      labels: { source: "github", partition },
    });
  // The repository's row first, then the directory's index: a stop
  // between them leaves a delivery admitted but not indexed, which fails
  // its acknowledgement, so the redrive asks for it again and its second
  // arrival, a duplicate id, writes the index. The other order could index
  // a delivery never admitted, which the redrive would never ask for.
  if (admission !== "replayed-body") {
    const indexed = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      indexAdmittedDelivery,
      { source: "github", deliveryId, admittedAt: request.receivedAt },
    );
    if (!indexed.ok)
      return unavailable(ports, context, "github", indexed.failure);
  }
  return finish(
    ports,
    context,
    "github",
    reread ? "admitted-reread" : admission,
    deliveryId,
  );
}

/** The answer to a delivery that met `admission`, the apply job asked to run when it was admitted. */
async function finish(
  ports: HubPorts,
  context: UnitContext,
  source: WebhookSource,
  admission: Admission | "departure" | "admitted-reread",
  deliveryId: string,
): Promise<Outcome<HubResponse>> {
  count(ports, context, source, admission);
  if (admission === "duplicate-id" || admission === "replayed-body")
    return ok(acknowledged(200, admission, deliveryId));
  await applySoon(ports, context);
  return ok(acknowledged(202, admission, deliveryId));
}

/** Where a Linear delivery's team puts its issue, by the served queues. */
function placeOf(intake: WebhookIntake, team: string | null): IssuePlace {
  if (team === null) return "unnamed";
  return intake.linearQueues.includes(team) ? "served" : "elsewhere";
}

/** Whether a Linear delivery's own timestamp is within the skew of the clock. */
function fresh(ports: Pick<HubPorts, "clock">, payload: Payload): boolean {
  const at = linearTimestamp(payload);
  return (
    at !== null && Math.abs(ports.clock.now() - at) <= LINEAR_TIMESTAMP_SKEW_MS
  );
}

/** Admits, filters or departs a verified Linear delivery, in the directory's partition. */
async function admitLinear(
  ports: HubPorts,
  intake: WebhookIntake,
  context: UnitContext,
  request: HubRequest,
  verified: Verified,
): Promise<Outcome<HubResponse>> {
  if (!fresh(ports, verified.payload))
    return refused(
      ports,
      context,
      "linear",
      401,
      "stale-delivery",
      "the delivery's timestamp is more than a minute from the hub's clock",
    );
  const { issue, team } = linearSubject(verified.payload);
  if (issue === null) return filtered(ports, context, verified.deliveryId);
  const input = await deliveryInput(
    intake,
    request,
    verified,
    "linear",
    linearEvent(verified.payload),
  );
  const sourceVersion = linearPlacementVersion(verified.payload);
  const removed =
    verified.payload.type === "Issue" && verified.payload.action === "remove";
  // The admission transaction decides whether the hub holds the issue
  // and orders a departure against both copied and queued placements.
  const decided = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    admitIssueDelivery,
    {
      ...input,
      issue,
      place: removed ? "elsewhere" : placeOf(intake, team),
      ...(sourceVersion === undefined ? {} : { sourceVersion }),
    },
  );
  if (!decided.ok)
    return unavailable(ports, context, "linear", decided.failure);
  const outcome = decided.value;
  if (outcome.admission === "filtered")
    return filtered(ports, context, verified.deliveryId);
  return finish(
    ports,
    context,
    "linear",
    linearOutcome(outcome),
    verified.deliveryId,
  );
}

/** A Linear delivery the queue filter dropped: acknowledged and counted. */
function filtered(
  ports: HubPorts,
  context: UnitContext,
  deliveryId: string,
): Outcome<HubResponse> {
  count(ports, context, "linear", "filtered");
  return ok(acknowledged(200, "filtered", deliveryId));
}

/** What an admitted Linear issue delivery is counted as. */
function linearOutcome(outcome: {
  readonly admission: Admission;
  readonly reread: boolean;
  readonly departure: boolean;
}): Admission | "departure" | "admitted-reread" {
  if (outcome.admission !== "admitted") return outcome.admission;
  if (outcome.departure) return "departure";
  return outcome.reread ? "admitted-reread" : "admitted";
}

/** One source's handler: verify, then admit by the source's rules. */
function intakeHandler(
  ports: HubPorts,
  intake: WebhookIntake,
  source: WebhookSource,
): RequestHandler {
  const tally = (context: UnitContext, name: string, value = 1) =>
    ports.observability.metric(context, {
      name,
      value,
      at: ports.clock.now(),
      labels: { source },
    });
  return async (context, request) => {
    tally(context, METRIC.webhookReceived);
    const checked = await verify(ports, intake, source, context, request, () =>
      tally(context, METRIC.webhookVerified),
    );
    const answer =
      "answer" in checked
        ? checked.answer
        : await (source === "github"
            ? admitGithub(ports, intake, context, request, checked.verified)
            : admitLinear(ports, intake, context, request, checked.verified));
    tally(
      context,
      METRIC.webhookAckMs,
      Math.max(0, ports.clock.now() - request.receivedAt),
    );
    return answer;
  };
}

/** The webhook listener's route table: one handler per served source. */
export function webhookRoutes(
  ports: HubPorts,
  intake: WebhookIntake,
): ReadonlyMap<string, RequestHandler> {
  return new Map(
    intake.sources.map((source) => [
      source,
      intakeHandler(ports, intake, source),
    ]),
  );
}
