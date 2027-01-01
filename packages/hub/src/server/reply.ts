import { ACTIVE_WORK_HEADER } from "@jig/protocol/contract";
import { randomUUID } from "node:crypto";
import {
  isEffectAdmittedReply,
  isEffectReservedReply,
  isWorkGrantedReply,
} from "@jig/protocol/contract";
import { reportDefect } from "./defect.ts";
import {
  type RefusalCode,
  type RequestFailure,
  requestFailure,
  RequestRefusal,
  checkOf,
} from "./refusal.ts";
import type { ListenerRoute } from "./routes.ts";
import type { createHubReplySigner } from "./signatures.ts";
import type {
  HubListener,
  HubOptions,
  HubReply,
  HubRequest,
  WebhookSource,
} from "./types.ts";
import { object } from "./wire.ts";

type ReplySigner = ReturnType<typeof createHubReplySigner>;

export interface ReplyContext {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
  readonly expectedManifestDigest: string;
  readonly signer: ReplySigner;
  readonly authority: HubOptions["authority"];
  readonly paused?: HubOptions["paused"];
  readonly accepting: () => boolean;
  /** Refusals waiting to be signed under the authority's fence. */
  readonly refusals: { waiting: number };
  readonly now: () => number;
  readonly onDefect: HubOptions["onDefect"];
  readonly onWebhookRefusal?: HubOptions["onWebhookRefusal"];
}

export interface ReplyCorrelation {
  nonce?: string;
  replyTo?: string;
  traceId?: string;
  method?: string;
  deadlineAtMs?: number;
  /** The host may send this request only once: a repeat never gets its answer. */
  once?: boolean;
  /** Who a webhook request says it comes from, for its refusal report. */
  webhook?: {
    readonly source: WebhookSource | "unknown";
    readonly event: string;
  };
}

export interface ReplyFrame {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Buffer;
}

export function replyTraceId(correlation: ReplyCorrelation): string {
  correlation.traceId ??= randomUUID().replaceAll("-", "");
  return correlation.traceId;
}

const viewerRows = new Map([
  ["viewer.snapshot", "rows"],
  ["viewer.batch", "updates"],
  ["work.list", "items"],
  ["work.show", "row"],
]);

/** Keep replies readable by viewers with older closed row schemas. */
export function viewerRowFields(
  reply: HubReply,
  {
    workTiming,
    workRunFacts,
    workAttemptContact,
    reviewOpenComments,
    workIdentity,
    workParentRef,
    pausedLane,
    followupWrites,
    workChangeAreas,
    pullStanding,
  }: Pick<
    HubRequest,
    | "workTiming"
    | "workRunFacts"
    | "workAttemptContact"
    | "reviewOpenComments"
    | "workIdentity"
    | "workParentRef"
    | "pausedLane"
    | "followupWrites"
    | "workChangeAreas"
    | "pullStanding"
  >,
): HubReply {
  if (
    workTiming &&
    workRunFacts &&
    workAttemptContact &&
    reviewOpenComments &&
    workIdentity &&
    workParentRef &&
    pausedLane &&
    followupWrites &&
    workChangeAreas &&
    pullStanding
  )
    return reply;
  const message = object(reply.message);
  const field =
    typeof message?.kind === "string" && viewerRows.get(message.kind);
  const payload = field && object(message?.payload);
  if (!field || !payload || !(field in payload)) return reply;
  const forViewer = (value: unknown) => {
    const row = object(value);
    if (!row) return value;
    const fields = { ...row };
    if (!pausedLane) delete fields.pausedLane;
    if (!followupWrites) delete fields.followupWrites;
    if (!workChangeAreas) delete fields.changeAreas;
    if (!pullStanding) {
      delete fields.openedOutside;
      delete fields.readySinceMs;
    }
    if (!workParentRef) delete fields.parentIssueRef;
    if (!workIdentity) {
      delete fields.assigneeId;
      delete fields.assignees;
    }
    if (!workTiming) {
      delete fields.agentStartedAtMs;
      delete fields.agentEndedAtMs;
      delete fields.approvalAskedAtMs;
    }
    if (!workRunFacts) {
      delete fields.agentModel;
      delete fields.repairRounds;
    }
    if (!workAttemptContact) {
      delete fields.agentAccount;
      delete fields.lastContactAtMs;
    }
    const rounds = !reviewOpenComments && object(fields.reviewRounds);
    if (rounds && "openComments" in rounds) {
      const { openComments: _openComments, ...known } = rounds;
      fields.reviewRounds = known;
    }
    return fields;
  };
  const rows = payload[field];
  const value = Array.isArray(rows) ? rows.map(forViewer) : forViewer(rows);
  return {
    ...reply,
    message: { ...message, payload: { ...payload, [field]: value } },
  };
}

const hostCapacityRows = new Map([
  ["viewer.snapshot", "health"],
  ["viewer.batch", "healthDelta"],
]);

function healthEnvelope(reply: HubReply) {
  const message = object(reply.message);
  const payload = object(message?.payload);
  if (!message || !payload || typeof message.kind !== "string")
    return undefined;
  return { message, payload, section: hostCapacityRows.get(message.kind) };
}

/** Older viewers use a closed schema for hosts in pages and Health. */
export function hostCapacityFields(
  reply: HubReply,
  {
    hostCapacityReason,
    partialHostMetrics,
  }: Pick<HubRequest, "hostCapacityReason" | "partialHostMetrics">,
): HubReply {
  if (hostCapacityReason && partialHostMetrics) return reply;
  const envelope = healthEnvelope(reply);
  if (!envelope) return reply;
  const { message, payload, section } = envelope;
  const container = section ? object(payload[section]) : payload;
  const field = section ? "hosts" : "items";
  if ((!section && message.kind !== "host.capacity") || !container)
    return reply;
  const rows = container[field];
  if (!Array.isArray(rows)) return reply;
  const stripped = rows.map((value: unknown) => {
    const row = object(value);
    if (!row) return value;
    const rest = { ...row };
    if (!hostCapacityReason) delete rest.limitedBy;
    const metrics = !partialHostMetrics && object(rest.metrics24h);
    if (
      metrics &&
      (metrics.medianAttemptDurationMs === null ||
        metrics.slotUtilizationPct === null)
    )
      delete rest.metrics24h;
    return rest;
  });
  const result = { ...container, [field]: stripped };
  return {
    ...reply,
    message: {
      ...message,
      payload: section ? { ...payload, [section]: result } : result,
    },
  };
}

function accountWindows(
  value: unknown,
  withDetails: boolean,
  withDuration: boolean,
) {
  if (!Array.isArray(value)) return value;
  const windows = withDetails
    ? value
    : value
        .filter((window: unknown) => !object(window)?.group)
        .map(without("applies"));
  return withDuration ? windows : windows.map(without("durationMs"));
}

/** Older viewers use a closed schema for the accounts in Health. */
export function accountFields(
  reply: HubReply,
  withReasons: boolean,
  withDetails: boolean,
  withDuration: boolean,
): HubReply {
  if (withReasons && withDetails && withDuration) return reply;
  const message = object(reply.message);
  const payload = object(message?.payload);
  const section =
    typeof message?.kind === "string" && hostCapacityRows.get(message.kind);
  const health = section && object(payload?.[section]);
  if (!section || !health) return reply;
  const stripWait = !withDetails && "capacityWait" in health;
  if (!Array.isArray(health.accounts) && !stripWait) return reply;
  const { capacityWait: _capacityWait, ...healthBase } = health;
  const nextHealth = withDetails ? { ...health } : healthBase;
  if (Array.isArray(health.accounts)) {
    nextHealth.accounts = health.accounts.map((value: unknown) => {
      const account = object(value);
      if (!account) return value;
      const { noReading, models, windows, ...rest } = account;
      return {
        ...rest,
        windows: accountWindows(windows, withDetails, withDuration),
        ...(withReasons && noReading ? { noReading } : {}),
        ...(withDetails && models ? { models } : {}),
      };
    });
  }
  return {
    ...reply,
    message: {
      ...message,
      payload: { ...payload, [section]: nextHealth },
    },
  };
}

const without =
  (field: string) =>
  (value: unknown): unknown => {
    const { [field]: _left, ...rest } = object(value) ?? {};
    return object(value) ? rest : value;
  };

/** What the reply says of holds, publications and ready heads by name. */
const occurrenceFields: Readonly<
  Record<string, (payload: Readonly<Record<string, unknown>>) => object>
> = {
  "work.publication.status": (payload) => ({
    ...(without("occurrenceId")(payload) as object),
  }),
  "merge.status": ({ items, ...payload }) => ({
    ...payload,
    items: rowsOf(items).map((value) => {
      const item = object(without("occurrenceId")(value));
      return item && "releases" in item
        ? { ...item, releases: rowsOf(item.releases).map(without("holds")) }
        : item;
    }),
  }),
};

const rowsOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

/** Older viewers use closed schemas for everything a press can name. */
export function withoutShownOccurrence(reply: HubReply): HubReply {
  const message = object(reply.message);
  const payload = object(message?.payload);
  if (!message || !payload || typeof message.kind !== "string") return reply;
  const field = viewerRows.get(message.kind);
  if (field && field in payload) {
    const rows = payload[field];
    const strip = (row: unknown) => without("holds")(without("attempt")(row));
    return {
      ...reply,
      message: {
        ...message,
        payload: {
          ...payload,
          [field]: Array.isArray(rows) ? rows.map(strip) : strip(rows),
        },
      },
    };
  }
  const project = Object.hasOwn(occurrenceFields, message.kind)
    ? occurrenceFields[message.kind]
    : undefined;
  return project
    ? { ...reply, message: { ...message, payload: project(payload) } }
    : reply;
}

/** Older viewers use a closed schema for `work.show`. */
export function withoutWorkRanOn(reply: HubReply): HubReply {
  const message = object(reply.message);
  const payload = object(message?.payload);
  if (
    !message ||
    !payload ||
    message.kind !== "work.show" ||
    !("ranOn" in payload)
  )
    return reply;
  const { ranOn: _ranOn, ...rest } = payload;
  return { ...reply, message: { ...message, payload: rest } };
}

const inboxSections = new Map([
  ["viewer.snapshot", "inbox"],
  ["viewer.batch", "inboxUpdates"],
]);

/** Older viewers use closed schemas for Work rows and Inbox items. */
export function attemptDeclineFields(
  reply: HubReply,
  withDeclines: boolean | undefined,
): HubReply {
  if (withDeclines) return reply;
  const message = object(reply.message);
  if (typeof message?.kind !== "string") return reply;
  const row = viewerRows.get(message.kind);
  const inbox = inboxSections.get(message.kind);
  const payload = object(message.payload);
  if (!payload || (!row && !inbox)) return reply;
  const strip = without("attemptDecline");
  const fields = { ...payload };
  for (const field of [row, inbox]) {
    if (!field || !(field in fields)) continue;
    const value = fields[field];
    fields[field] = Array.isArray(value) ? value.map(strip) : strip(value);
  }
  return { ...reply, message: { ...message, payload: fields } };
}

/** An older dashboard would send the answer to the forge, where nobody reads
 * it, so it sees nothing of a question that an agent asks through the Hub. */
export function withoutHubQuestions(reply: HubReply): HubReply {
  const message = object(reply.message);
  const payload = object(message?.payload);
  const section =
    typeof message?.kind === "string" && inboxSections.get(message.kind);
  const items = section && payload?.[section];
  if (!section || !Array.isArray(items)) return reply;
  const kept = items.filter((value: unknown) => {
    const id = object(value)?.inboxId;
    return typeof id !== "string" || !id.startsWith("question:");
  });
  return {
    ...reply,
    message: { ...message, payload: { ...payload, [section]: kept } },
  };
}

/** Older viewers use a closed schema for `viewerHealthSummary`, so a field
 * added to it goes only to a viewer that asks for it. */
function withoutHealthField(reply: HubReply, field: string): HubReply {
  const envelope = healthEnvelope(reply);
  if (!envelope) return reply;
  const { message, payload, section } = envelope;
  const container = section ? object(payload[section]) : undefined;
  if (!section || !container || !(field in container)) return reply;
  const { [field]: _field, ...rest } = container;
  return {
    ...reply,
    message: { ...message, payload: { ...payload, [section]: rest } },
  };
}

/** Older viewers use closed schemas for a new token and for the list. */
export function withoutTokenAgent(reply: HubReply): HubReply {
  const message = object(reply.message);
  const payload = object(message?.payload);
  if (!message || !payload) return reply;
  const strip = without("forAgent");
  if (message.kind === "viewer.token.issued")
    return { ...reply, message: { ...message, payload: strip(payload) } };
  if (message.kind !== "viewer.token.list" || !Array.isArray(payload.items))
    return reply;
  const items = payload.items.map(strip);
  return { ...reply, message: { ...message, payload: { ...payload, items } } };
}

export const withoutTokenRenewals = (reply: HubReply) =>
  withoutHealthField(reply, "tokenRenewals");

export const withoutWebhookRefusals = (reply: HubReply) =>
  withoutHealthField(reply, "webhookRefusals");

export const withoutSourceReads = (reply: HubReply) =>
  withoutHealthField(reply, "sourceReads");

export const withoutReviewerHealth = (reply: HubReply) =>
  withoutHealthField(
    withoutHealthField(reply, "reviewers"),
    "reviewersOmitted",
  );

export function checkReply(
  reply: HubReply,
  route: ListenerRoute,
  replyTo: string | undefined,
): void {
  if (
    !Number.isInteger(reply.status) ||
    reply.status < 200 ||
    reply.status >= 600 ||
    reply.status === 204 ||
    reply.status === 205 ||
    reply.status === 304
  ) {
    throw new RequestRefusal("internal-defect");
  }
  const message = object(reply.message);
  if (!message) throw new RequestRefusal("internal-defect");
  if (
    route.audience !== "native" &&
    ((replyTo !== undefined && message.replyTo !== replyTo) ||
      !route.contract.replies.some(
        (candidate) =>
          candidate.kind === message.kind && candidate.check(message),
      ))
  ) {
    throw new RequestRefusal("internal-defect");
  }
}

export function frameReply(
  context: ReplyContext,
  listener: HubListener,
  correlation: ReplyCorrelation,
  reply: HubReply,
  permitSigning = true,
): ReplyFrame {
  if (reply.page) return pageFrame(reply.status, reply.page);
  const bytes =
    correlation.method === "HEAD"
      ? Buffer.alloc(0)
      : Buffer.from(JSON.stringify(reply.message), "utf8");
  const frame = {
    status: reply.status,
    headers: new Headers({
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(bytes.length),
    }),
    bytes,
  };
  // The address of a sign-in's answer carries its code.
  if (listener === "auth") frame.headers.set("Referrer-Policy", "no-referrer");
  if (reply.activeWork) frame.headers.set(ACTIVE_WORK_HEADER, reply.activeWork);
  if (replyKind(reply.message).kind === "viewer.hello") {
    frame.headers.set(ACTIVE_WORK_HEADER, "1");
    frame.headers.set("X-Jig-View-Position", "1");
  }
  if (reply.viewPosition)
    frame.headers.set("X-Jig-View-Position", reply.viewPosition);
  if (reply.linearPickupLabel)
    frame.headers.set("X-Jig-Linear-Pickup-Label", reply.linearPickupLabel);
  if (reply.unreadPulls)
    frame.headers.set("X-Jig-Unread-Pulls", reply.unreadPulls);
  if (reply.clearSession)
    frame.headers.set(
      "Set-Cookie",
      "__Host-jig_session=; Max-Age=0; HttpOnly; Secure; SameSite=Lax; Path=/",
    );
  return listener === "host" && permitSigning
    ? signFrame(context, correlation, frame, replyKind(reply.message))
    : frame;
}

function pageFrame(
  status: number,
  { headers, cookies, body }: NonNullable<HubReply["page"]>,
): ReplyFrame {
  const bytes = Buffer.from(body, "utf8");
  const sent = new Headers({
    ...headers,
    "Content-Length": String(bytes.length),
  });
  for (const cookie of cookies) sent.append("Set-Cookie", cookie);
  return { status, headers: sent, bytes };
}

function replyKind(value: unknown) {
  const message = object(value);
  return {
    kind: typeof message?.kind === "string" ? message.kind : "error",
    version: typeof message?.v === "number" ? message.v : 1,
  };
}

function signFrame(
  context: ReplyContext,
  correlation: ReplyCorrelation,
  frame: ReplyFrame,
  operation: ReturnType<typeof replyKind>,
) {
  context.signer(frame.headers, {
    instanceId: context.instanceId,
    recoveryEpoch: context.recoveryEpoch,
    nonce: correlation.nonce ?? "",
    ...operation,
    status: frame.status,
    body: frame.bytes,
  });
  return frame;
}

export function reportWebhookRefusal(
  context: ReplyContext,
  correlation: ReplyCorrelation,
  refused: RequestFailure,
): void {
  try {
    context.onWebhookRefusal?.({
      code: refused.code,
      status: refused.status,
      source: correlation.webhook?.source ?? "unknown",
      event: correlation.webhook?.event ?? "unknown",
      check: checkOf(refused),
    });
  } catch (cause) {
    reportDefect(context.onDefect, {
      phase: "request",
      listener: "webhooks",
      traceId: replyTraceId(correlation),
      cause,
    });
  }
}

/** Tell the dashboard what ends a pause. The words are closed, because nobody
 * can be signed in while the Hub is paused. */
function pauseDetails(
  context: ReplyContext,
  listener: HubListener,
  code: RefusalCode,
) {
  if (
    code !== "recovery-paused" ||
    (listener !== "feed" && listener !== "auth")
  )
    return {};
  const pause = context.paused?.();
  return pause === undefined
    ? {}
    : {
        details: {
          pausedSinceMs: pause.sinceMs,
          pausedBy: pause.cause,
          pauseNeeds: pause.needs,
        },
      };
}

export function frameRefusal(
  context: ReplyContext,
  listener: HubListener,
  correlation: ReplyCorrelation,
  refused: RequestFailure,
  permitSigning = true,
): ReplyFrame {
  const traceId = replyTraceId(correlation);
  if (listener === "webhooks")
    reportWebhookRefusal(context, correlation, refused);
  if (refused.cause !== undefined) {
    reportDefect(context.onDefect, {
      phase: "request",
      listener,
      traceId,
      cause: refused.cause,
    });
  }
  let serverTimeMs: number;
  try {
    serverTimeMs = context.now();
  } catch (cause) {
    reportDefect(context.onDefect, {
      phase: "clock",
      listener,
      traceId,
      cause,
    });
    serverTimeMs = Temporal.Now.instant().epochMilliseconds;
  }
  return frameReply(
    context,
    listener,
    correlation,
    {
      status: refused.status,
      message: {
        kind: "error",
        v: 1,
        id: randomUUID(),
        ...(correlation.replyTo === undefined
          ? {}
          : { replyTo: correlation.replyTo }),
        payload: {
          code: refused.code,
          reason:
            refused.code === "version-incompatible"
              ? `Reinstall the tested release with manifest digest sha256:${context.expectedManifestDigest}.`
              : refused.reason,
          ...(refused.code === "internal-defect" ? { traceId } : {}),
          ...pauseDetails(context, listener, refused.code),
        },
        meta: {
          serverTimeMs,
          traceId,
          ...(refused.retryMs === undefined
            ? {}
            : { retryMs: refused.retryMs }),
        },
      },
    },
    permitSigning,
  );
}

/** Signing may run out of its database budget after the decision committed.
 * Report the temporary failure without another wait or an unfenced signature. */
function unsignedWhileServing({ once }: ReplyCorrelation): RequestFailure {
  return once
    ? {
        ...requestFailure("deadline-passed"),
        reason:
          "The Hub could not sign the reply in time. Do not repeat the request. Check first what it did.",
      }
    : {
        ...requestFailure("hub-busy", 2_000),
        reason: "The Hub could not sign the reply. Try again.",
      };
}

async function signingRefusal(
  context: ReplyContext,
  authority: NonNullable<ReplyContext["authority"]>,
  correlation: ReplyCorrelation,
  code: string,
) {
  // The replacement frame also needs the live coordinator's authority.
  if (code === "grant-stale" || code === "duplicate-operation") {
    const refused = requestFailure(
      code === "grant-stale" ? "grant-stale" : "already-consumed",
    );
    const safeRefusal = await authority.sign(() =>
      frameRefusal(context, "host", correlation, refused),
    );
    if (safeRefusal.ok) return safeRefusal.value;
  }
  const busy =
    code === "busy" && context.accepting() && authority.serving?.() === true;
  const refusal = busy
    ? unsignedWhileServing(correlation)
    : requestFailure("recovery-paused");
  return frameRefusal(context, "host", correlation, refusal, false);
}

/** An unauthenticated caller can provoke refusals at no cost, and signing one
 * takes the writer that decisions share. Further refusals go out unsigned, which
 * a host treats as no answer from this Hub. */
export const MAX_WAITING_REFUSALS = 8;

async function guardRefusal(
  context: ReplyContext,
  authority: NonNullable<ReplyContext["authority"]>,
  correlation: ReplyCorrelation,
  frame: (sign: boolean) => ReplyFrame,
) {
  if (context.refusals.waiting >= MAX_WAITING_REFUSALS) return frame(false);
  context.refusals.waiting += 1;
  try {
    const signed = await authority.sign(() => frame(true));
    return signed.ok
      ? signed.value
      : await signingRefusal(context, authority, correlation, signed.code);
  } finally {
    context.refusals.waiting -= 1;
  }
}

export async function guardHostFrame(
  context: ReplyContext,
  listener: HubListener,
  correlation: ReplyCorrelation,
  frame: (sign: boolean) => ReplyFrame,
  reply?: HubReply,
): Promise<ReplyFrame> {
  const authority = context.authority;
  if (listener !== "host") return frame(true);
  const message = reply?.message;
  const admission = isEffectAdmittedReply(message) ? message : undefined;
  const reservation = isEffectReservedReply(message) ? message : undefined;
  const claim = isWorkGrantedReply(message) ? message : undefined;
  if (!authority) {
    return admission || reservation || claim
      ? frameRefusal(
          context,
          listener,
          correlation,
          requestFailure("recovery-paused"),
          false,
        )
      : frame(true);
  }
  if (!reply) return guardRefusal(context, authority, correlation, frame);
  // Capture the same payload the authority checks before awaiting the anchor.
  const prepared = frame(false);
  const operation = replyKind(message);
  const receipt = admission?.payload;
  const grant = claim
    ? {
        hostId: claim.payload.hostId,
        boot: claim.payload.incarnation,
        grantRevision: claim.payload.grantRevision,
      }
    : reply.grant;
  const late = () =>
    correlation.deadlineAtMs !== undefined &&
    context.now() >= correlation.deadlineAtMs;
  const lapsed = () =>
    claim &&
    (context.now() >= claim.payload.leaseExpiresAtMs ||
      !authority.claimOwnerLive(claim.payload));
  let refused: RefusalCode | undefined;
  function render() {
    if (late()) refused = "deadline-passed";
    else if (lapsed()) refused = "lease-expired";
    if (refused)
      return frameRefusal(
        context,
        listener,
        correlation,
        requestFailure(refused),
      );
    return signFrame(context, correlation, prepared, operation);
  }
  const sign = () => {
    if (receipt) return authority.signAdmission(receipt, render);
    if (reservation)
      return authority.signReservation(
        reservation.payload.reservationId,
        render,
      );
    return authority.sign(render, grant);
  };
  const signed = await sign();
  if (!signed.ok)
    return signingRefusal(context, authority, correlation, signed.code);
  return !refused && late()
    ? frameRefusal(
        context,
        listener,
        correlation,
        requestFailure("deadline-passed"),
        false,
      )
    : signed.value;
}
