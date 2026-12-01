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
 * 3. **Rate**: at most 100 deliveries a second per source, counted in
 *    storage by one conditional statement; above it, 429. GitHub's
 *    refused deliveries come back through the redrive job
 *    (`redrive.ts`); Linear retries its own.
 * 4. **Parse and route**: a GitHub delivery belongs to its repository's
 *    partition, or the directory's when it names none. Linear deliveries
 *    go to the directory, since no repository maps to a Linear issue yet;
 *    one whose own timestamp is more than a minute from the clock is
 *    refused.
 * 5. **Linear queue filter**: a delivery for an issue outside every
 *    served queue is acknowledged and dropped, counted as filtered,
 *    unless the hub holds that issue already: then it is admitted as the
 *    issue's departure, and the bodies held for the issue are cleared in
 *    the same atomic batch.
 * 6. **Admit and acknowledge**: one statement admits the delivery,
 *    ignoring a delivery id or a body the partition already holds, and
 *    the answer goes back at once; the apply job is asked to run soon.
 *
 * Nothing is kept in memory between deliveries.
 */
import { ok, type Outcome } from "../../shared/outcome.ts";
import type { Field } from "./observability.ts";
import { DIRECTORY_PARTITION } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import { codedResponse } from "./routes.ts";
import type { JobHandler } from "./scheduling.ts";
import type { HubRequest, HubResponse, RequestHandler } from "./serving.ts";
import { step } from "./storage.ts";
import type { UnitContext } from "./unit.ts";
import {
  type Admission,
  admitDelivery,
  holdIssue,
  indexAdmittedDelivery,
  purgeIssue,
  readHeldIssue,
  takeWebhookSlot,
  type WebhookSource,
} from "./webhook-operations.ts";
import {
  githubPartition,
  linearEvent,
  linearSubject,
  linearTimestamp,
  type Payload,
  parsePayload,
} from "./webhook-payload.ts";
import { bodyHash, signedBy } from "./webhook-signature.ts";

/** The largest body taken: GitHub's own cap on a payload. */
export const WEBHOOK_BODY_LIMIT = 25 * 1024 * 1024;
/** The most deliveries a second one source may send. */
export const DELIVERIES_PER_SECOND = 100;
/** How far a Linear delivery's own timestamp may be from the clock. */
const LINEAR_TIMESTAMP_SKEW_MS = 60_000;

/**
 * The job that applies admitted deliveries to the world view. It is
 * registered and asked to run after each admission; its run applies
 * nothing yet, since the world view it would apply to has no tables.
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
}

/** What became of a delivery, as the answer and the telemetry name it. */
type Outcomes =
  | Admission
  | "ping"
  | "filtered"
  | "departure"
  | "refused"
  | "rate-limited";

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
    name: "hub_webhook_deliveries",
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

/** A storage failure as the answer the sender retries or the redrive finds. */
function unavailable(reason: string): Outcome<HubResponse> {
  return ok(codedResponse(503, "unavailable", reason));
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

/** Steps 1 and 2 of the module comment: null when the delivery is bounded and signed, else its refusal. */
async function authenticate(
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
  if (!secrets.ok || secrets.value.length === 0)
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
): Promise<{ verified: Verified } | Refusal> {
  const refuse = (status: number, code: string, reason: string) => ({
    answer: refused(ports, context, source, status, code, reason),
  });
  const unsigned = await authenticate(intake, source, context, request, refuse);
  if (unsigned !== null) return unsigned;
  const slot = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    takeWebhookSlot,
    {
      source,
      secondAt: Math.floor(request.receivedAt / 1000) * 1000,
      cap: DELIVERIES_PER_SECOND,
    },
  );
  if (!slot.ok) return { answer: unavailable(slot.failure.reason) };
  if (!slot.value.taken)
    return refuse(
      429,
      "rate-limited",
      `at most ${DELIVERIES_PER_SECOND} deliveries a second`,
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
      fields: { job: APPLY_JOB },
    });
}

/** Admits a verified GitHub delivery to its repository's partition, then indexes its id in the directory. */
async function admitGithub(
  ports: HubPorts,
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
  const partition = githubPartition(payload);
  const admitted = await ports.storage.run(context, partition, admitDelivery, {
    source: "github",
    deliveryId,
    event,
    receivedAt: request.receivedAt,
    bodyHash: await bodyHash(request.body),
    body: text,
    issue: null,
    departure: false,
  });
  if (!admitted.ok) return unavailable(admitted.failure.reason);
  const { admission } = admitted.value;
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
    if (!indexed.ok) return unavailable(indexed.failure.reason);
  }
  return finish(ports, context, "github", admission, deliveryId);
}

/** The answer to a delivery that met `admission`, the apply job asked to run when it was admitted. */
async function finish(
  ports: HubPorts,
  context: UnitContext,
  source: WebhookSource,
  admission: Admission | "departure",
  deliveryId: string,
): Promise<Outcome<HubResponse>> {
  count(ports, context, source, admission);
  if (admission === "duplicate-id" || admission === "replayed-body")
    return ok(acknowledged(200, admission, deliveryId));
  await applySoon(ports, context);
  return ok(acknowledged(202, admission, deliveryId));
}

/** What the queue filter makes of a Linear delivery: dropped, or kept with its issue and whether it departs. */
type LinearRoute =
  | { readonly filtered: true }
  | {
      readonly filtered: false;
      readonly issue: string | null;
      readonly departure: boolean;
    };

/**
 * The queue filter (step 5 of the module comment). Whether the hub holds
 * the issue is read before the change; either answer a concurrent
 * delivery races with leaves the store whole, since a departure whose
 * held row is gone clears nothing.
 */
async function linearRoute(
  ports: HubPorts,
  intake: WebhookIntake,
  context: UnitContext,
  payload: Payload,
): Promise<Outcome<LinearRoute, string>> {
  const { issue, team } = linearSubject(payload);
  const served = team !== null && intake.linearQueues.includes(team);
  if (issue === null || served)
    return ok({ filtered: false, issue, departure: false });
  const held = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    readHeldIssue,
    { source: "linear", issue },
  );
  if (!held.ok) return held;
  // A team outside every queue moves a held issue out; no team named
  // says nothing of a move, and the delivery is admitted as it comes.
  return ok(
    held.value.held
      ? { filtered: false, issue, departure: team !== null }
      : { filtered: true },
  );
}

/** The changes that admit a kept Linear delivery: with its issue held, or its content cleared when it departs. */
async function linearSteps(
  request: HubRequest,
  { payload, text, deliveryId }: Verified,
  { issue, departure }: { issue: string | null; departure: boolean },
) {
  const admit = step(admitDelivery, {
    source: "linear",
    deliveryId,
    event: linearEvent(payload),
    receivedAt: request.receivedAt,
    bodyHash: await bodyHash(request.body),
    body: departure ? null : text,
    issue,
    departure,
  });
  if (issue === null) return [admit] as const;
  return departure
    ? ([admit, step(purgeIssue, { source: "linear", issue })] as const)
    : ([
        admit,
        step(holdIssue, { source: "linear", issue, at: request.receivedAt }),
      ] as const);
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
  const route = await linearRoute(ports, intake, context, verified.payload);
  if (!route.ok) return unavailable(route.failure.reason);
  if (route.value.filtered) {
    count(ports, context, "linear", "filtered");
    return ok(acknowledged(200, "filtered", verified.deliveryId));
  }
  const { departure } = route.value;
  const batch = await ports.storage.batch(
    context,
    DIRECTORY_PARTITION,
    await linearSteps(request, verified, route.value),
  );
  if (!batch.ok) return unavailable(batch.failure.reason);
  const { admission } = batch.value[0];
  return finish(
    ports,
    context,
    "linear",
    departure && admission === "admitted" ? "departure" : admission,
    verified.deliveryId,
  );
}

/** One source's handler: verify, then admit by the source's rules. */
function intakeHandler(
  ports: HubPorts,
  intake: WebhookIntake,
  source: WebhookSource,
): RequestHandler {
  return async (context, request) => {
    const checked = await verify(ports, intake, source, context, request);
    if ("answer" in checked) return checked.answer;
    return source === "github"
      ? admitGithub(ports, context, request, checked.verified)
      : admitLinear(ports, intake, context, request, checked.verified);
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

/** The apply job's handler: its run applies nothing, as `APPLY_JOB` says. */
export function applyHandler(): JobHandler {
  return async () => ok(undefined);
}
