import { REPORTED_ANSWERS_HEADER } from "@jig/protocol/decision-calls";
import { WRITE_TEXT_HEADER } from "@jig/protocol/write-check";
import {
  countLoopRead,
  measureLoopWork,
  observeLoopPass,
} from "../adapters/loop-stalls.ts";
import { writeFirst } from "../adapters/writer-turn.ts";
import { computerBrowser } from "./computer-browser.ts";
import { randomUUID } from "node:crypto";
import {
  ACTIVE_WORK_HEADER,
  FOLLOWUP_WRITES_HEADER,
  PAUSED_LANE_HEADER,
  VIEWER_ICONS_ACCEPT,
  PULL_STANDING_HEADER,
  TOKEN_AGENT_HEADER,
  WORK_PARENT_REF_HEADER,
  WORK_TIMING_ACCEPT,
} from "@jig/protocol/contract";
import { CYCLE_MEDIAN_HEADER } from "@jig/protocol/health-totals";
import {
  OPEN_COMMENTS_HEADER,
  ROUND_READS_HEADER,
} from "@jig/protocol/work-rounds";
import { NEWER_ENTRIES_HEADER, TASKS_HEADER } from "@jig/protocol/topic-calls";
import { QUESTION_NOTICES_HEADER } from "@jig/protocol/web-push";
import type { IncomingMessage } from "node:http";
import {
  type AuthContext,
  authenticateHost,
  authenticateViewer,
  checkedInstance,
  checkEpoch,
  signInCookies,
} from "./auth.ts";
import { type RequestScope, withinRequestDeadline } from "./deadline.ts";
import { reportDefect } from "./defect.ts";
import {
  type createChallengeQuota,
  type createLanes,
  type Lane,
  laneFor,
  REQUEST_DEADLINE_MS,
} from "./lanes.ts";
import type { Outcome } from "./outcome.ts";
import { checkQuarantine, type QuarantineContext } from "./quarantine.ts";
import { webhookEventOf, webhookSourceOf } from "./webhook-events.ts";
import {
  type RequestFailure,
  requestFailure,
  RequestRefusal,
  failedCheck,
} from "./refusal.ts";
import {
  checkReply,
  type ReplyContext,
  type ReplyCorrelation,
  replyTraceId,
  accountFields,
  hostCapacityFields,
  withoutShownOccurrence,
  withoutHubQuestions,
  attemptDeclineFields,
  withoutTokenAgent,
  withoutTokenRenewals,
  withoutWebhookRefusals,
  withoutReviewerHealth,
  withoutSourceReads,
  viewerRowFields,
  withoutWorkRanOn,
} from "./reply.ts";
import {
  bodyLimit,
  browserWrite,
  isChallengeRoute,
  isSignInRoute,
  type ListenerRoute,
  parseToolCall,
  readsQuery,
  routesAt,
  selectRoute,
} from "./routes.ts";
import {
  hostSignatureNonce,
  type HostSignatureProof,
  parseHostSignature,
} from "./signatures.ts";
import { isId, isNonNegativeInteger } from "./startup.ts";
import type {
  HubHandlers,
  HubListener,
  HubPrincipal,
  HubRateLimitRequest,
  HubReply,
  HubRequest,
  HubRequestDeadline,
  WebhookSource,
} from "./types.ts";
import {
  checkBodyLength,
  decodeBody,
  object,
  readBody,
  readHeaders,
  readTarget,
  type RequestTarget,
} from "./wire.ts";

export interface DispatchContext
  extends AuthContext,
    ReplyContext,
    QuarantineContext {
  readonly compatibleDigests: ReadonlySet<string>;
  readonly handlers: HubHandlers;
  readonly lanes: ReturnType<typeof createLanes>;
  readonly challengeQuota: ReturnType<typeof createChallengeQuota>;
  readonly serviceWorker: boolean;
}

async function authenticate(
  context: DispatchContext,
  listener: HubListener,
  target: RequestTarget,
  headers: Headers,
  body: Uint8Array,
  proof: HostSignatureProof | undefined,
  candidates: readonly ListenerRoute[],
  deadline: HubRequestDeadline,
): Promise<HubPrincipal> {
  if (listener === "host") {
    if (!proof) throw new RequestRefusal("invalid-request");
    return await authenticateHost(
      context,
      target,
      headers,
      body,
      proof,
      deadline,
    );
  }
  if (listener === "webhooks") {
    const first = candidates[0];
    const source: WebhookSource | undefined =
      first?.audience === "native" ? first.source : undefined;
    if (!source) throw failedCheck("route", "unauthorized");
    if (
      (await context.auth.webhook?.(
        {
          source,
          instanceId: context.instanceId,
          headers: new Headers(headers),
          body: new Uint8Array(body),
        },
        deadline.signal,
        deadline.deadlineAtMs,
      )) !== true
    ) {
      throw failedCheck("signature", "unauthorized");
    }
    return { kind: "webhook", source };
  }
  if (isSignInRoute(listener, target.path)) return { kind: "anonymous" };
  return await authenticateViewer(
    context,
    listener,
    target,
    headers,
    browserWrite(listener, target.path, target.method, candidates),
    deadline,
  );
}

/** Health fields an older viewer's closed schema lacks go only to a viewer
 * that asks for them. */
function withHealthOptIns(request: HubRequest, reply: HubReply): HubReply {
  const renewals = request.tokenRenewals ? reply : withoutTokenRenewals(reply);
  const webhooks = request.webhookRefusals
    ? renewals
    : withoutWebhookRefusals(renewals);
  const reads = request.sourceReads ? webhooks : withoutSourceReads(webhooks);
  return request.reviewerHealth ? reads : withoutReviewerHealth(reads);
}

/** A request body as its listener reads it. A webhook must have one, and a
 * body that does not decode fails the webhook check `body`. */
function decodedBody(
  listener: HubListener,
  path: string,
  rawBody: Uint8Array,
): Record<string, unknown> | undefined {
  if (listener === "webhooks") {
    if (!rawBody.byteLength) throw failedCheck("body", "invalid-request");
    return webhookBody(rawBody);
  }
  if (rawBody.byteLength) return decodeBody(rawBody);
  if (path === "/mcp") throw new RequestRefusal("invalid-request");
  return undefined;
}

function webhookBody(rawBody: Uint8Array) {
  try {
    return decodeBody(rawBody);
  } catch (error) {
    if (error instanceof RequestRefusal)
      throw failedCheck("body", error.failure.code);
    throw error;
  }
}

function deliveryHint(
  listener: HubListener,
  headers: Headers,
  path: string,
): Pick<HubRequest, "deliveryHint" | "webhookEvent"> {
  if (listener !== "webhooks") return {};
  const hint =
    headers.get("x-github-delivery") ?? headers.get("linear-delivery");
  return {
    ...(hint !== null && /^[A-Za-z0-9._-]{1,128}$/.test(hint)
      ? { deliveryHint: hint }
      : {}),
    webhookEvent: webhookEventOf(headers, webhookSourceOf(path)),
  };
}

function challengeFrom(
  path: string,
  message: Record<string, unknown> | undefined,
): string | undefined {
  const payload = object(message?.payload);
  const nonce =
    path === "/v1/join-redeem" ? payload?.redeemChallenge : payload?.challenge;
  if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{22,64}$/.test(nonce))
    return undefined;
  return Buffer.from(nonce, "base64url").toString("base64url") === nonce
    ? nonce
    : undefined;
}

async function checkChallenge(
  context: DispatchContext,
  request: HubRequest,
  challenge: string | undefined,
  deadline: HubRequestDeadline,
): Promise<void> {
  const { path, message } = request;
  if (!challenge) throw new RequestRefusal("invalid-request");
  const expectedInstanceId = object(
    object(message)?.payload,
  )?.expectedInstanceId;
  if (
    expectedInstanceId !== undefined &&
    expectedInstanceId !== context.instanceId
  ) {
    throw new RequestRefusal("instance-mismatch");
  }
  if (
    (path === "/v1/join-status" || path === "/v1/join-redeem") &&
    (await context.auth.enrollment?.(
      {
        instanceId: context.instanceId,
        recoveryEpoch: context.recoveryEpoch,
        path,
        message,
      },
      deadline.signal,
      deadline.deadlineAtMs,
    )) !== true
  ) {
    throw new RequestRefusal("unauthorized");
  }
}

async function checkRate(
  context: DispatchContext,
  caller: HubRateLimitRequest,
): Promise<void> {
  const retryMs = await context.auth.rateLimit?.(caller);
  if (retryMs === undefined) return;
  if (!isNonNegativeInteger(retryMs))
    throw new RequestRefusal("internal-defect");
  throw new RequestRefusal("rate-limited", retryMs);
}

function epochReply(
  context: DispatchContext,
  challenge: string,
  replyTo: string,
): HubReply {
  const { active, endsAtMs } = context.quarantine();
  return {
    status: 200,
    message: {
      kind: "epoch.current",
      v: 1,
      id: randomUUID(),
      replyTo,
      payload: {
        instanceId: context.instanceId,
        recoveryEpoch: context.recoveryEpoch,
        quarantineActive: active,
        quarantineEndsAtMs: endsAtMs,
        issuedAtMs: context.now(),
        challenge,
      },
    },
  };
}

function readProof(
  listener: HubListener,
  challenge: boolean,
  headers: Headers,
): HostSignatureProof | undefined {
  if (listener !== "host" || challenge) return undefined;
  const parsed = parseHostSignature(headers);
  if (!parsed.ok) throw new RequestRefusal(parsed.code);
  return parsed.proof;
}

function decodeRequestMessage(
  request: HubRequest,
  correlation: ReplyCorrelation,
) {
  const { listener, path, principal, rawBody } = request;
  countLoopRead(0, rawBody.byteLength);
  const body = decodedBody(listener, path, rawBody);
  const tool = path === "/mcp" && body ? parseToolCall(body) : undefined;
  const message = tool?.message ?? body;
  if (isId(message?.id)) correlation.replyTo = message.id;
  if (principal.kind === "challenge") {
    const challenge = challengeFrom(path, message);
    if (challenge !== undefined) correlation.nonce = challenge;
  }
  return { message, tool };
}

async function replyForRoute(
  context: DispatchContext,
  request: HubRequest,
  operation: string,
  correlation: ReplyCorrelation,
): Promise<HubReply> {
  const handlers = context.handlers[request.listener];
  const handler =
    handlers && Object.hasOwn(handlers, operation)
      ? handlers[operation]
      : undefined;
  if (operation === "epoch.fetch" && correlation.nonce && correlation.replyTo) {
    return epochReply(context, correlation.nonce, correlation.replyTo);
  }
  if (!handler) throw new RequestRefusal("not-found");
  return await handler(request);
}

interface PreparedRequest {
  readonly request: HubRequest;
  readonly route: ListenerRoute;
  readonly tool: ReturnType<typeof parseToolCall> | undefined;
}

function prepareRequest(
  context: DispatchContext,
  request: HubRequest,
  candidates: readonly ListenerRoute[],
  correlation: ReplyCorrelation,
): PreparedRequest {
  const { path, principal } = request;
  const { message, tool } = decodeRequestMessage(request, correlation);
  const route = selectRoute(
    candidates,
    principal,
    path,
    message,
    context.compatibleDigests,
    tool?.name,
  );
  if (route.audience === "native" && !route.source && message !== undefined) {
    throw new RequestRefusal("invalid-request");
  }

  return { request: { ...request, message }, route, tool };
}

async function dispatchMessage(
  context: DispatchContext,
  { request, route, tool }: PreparedRequest,
  correlation: ReplyCorrelation,
): Promise<HubReply> {
  const local = checkQuarantine(
    context,
    request.listener,
    route.name,
    request.message,
  );
  if (!context.accepting()) throw new RequestRefusal("recovery-paused");
  correlation.once =
    route.audience !== "native" &&
    route.contract.idempotencyClass === "at-most-once-no-retry";
  const answer =
    local ?? (await replyForRoute(context, request, route.name, correlation));
  return measureLoopWork(() => {
    const withFields = viewerRowFields(
      // A tool caller sends no headers, and reads its replies without a schema.
      request.shownOccurrence || tool ? answer : withoutShownOccurrence(answer),
      request,
    );
    const withReason = hostCapacityFields(withFields, request);
    const withPlace = request.workRanOn
      ? withReason
      : withoutWorkRanOn(withReason);
    const withAccounts = accountFields(
      withPlace,
      request.accountReasons === true,
      request.accountDetails === true,
      request.accountWindowDuration === true,
    );
    const withQuestions = request.hubQuestions
      ? withAccounts
      : withoutHubQuestions(withAccounts);
    const withDeclines = attemptDeclineFields(
      withQuestions,
      request.attemptDecline,
    );
    const withHealth = withHealthOptIns(request, withDeclines);
    const reply = request.tokenAgent
      ? withHealth
      : withoutTokenAgent(withHealth);
    checkReply(reply, route, correlation.replyTo);
    return tool
      ? {
          status: reply.status,
          message: {
            jsonrpc: "2.0",
            id: tool.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(reply.message) }],
              structuredContent: reply.message,
            },
          },
        }
      : reply;
  });
}

interface RoutedRequest {
  readonly target: RequestTarget;
  readonly candidates: readonly ListenerRoute[];
  readonly lane: Lane;
  readonly proof: HostSignatureProof | undefined;
  readonly maxBytes: number;
}

function routeRequest(
  listener: HubListener,
  raw: IncomingMessage,
  headers: Headers,
  correlation: ReplyCorrelation,
): RoutedRequest {
  const traceId = headers.get("traceparent")?.split("-")[1];
  if (traceId) correlation.traceId = traceId;
  const target = readTarget(raw, headers);
  const { method, path, query } = target;
  const candidates = routesAt(listener, path, method);
  const challenge = listener === "host" && isChallengeRoute(path);
  const takesQuery =
    (listener === "host" && !challenge) || readsQuery(listener, path);
  if (query && (!takesQuery || query === "?")) {
    throw new RequestRefusal("invalid-request");
  }
  const proof = readProof(listener, challenge, headers);
  if (proof) correlation.nonce = proof.nonce;
  const maxBytes = bodyLimit(listener, path);
  checkBodyLength(headers, maxBytes);
  return {
    target,
    candidates,
    lane: laneFor(listener, path, challenge),
    proof,
    maxBytes,
  };
}

interface AuthenticatedRequest {
  readonly request: HubRequest;
  readonly prepared?: PreparedRequest;
}

async function authenticateRequest(
  context: DispatchContext,
  listener: HubListener,
  raw: IncomingMessage,
  headers: Headers,
  route: RoutedRequest,
  correlation: ReplyCorrelation,
  scope: RequestScope,
): Promise<AuthenticatedRequest> {
  const { target, candidates, proof, maxBytes } = route;
  // An upload can be replaced only while its body reader owns a slot.
  const releaseUpload = context.lanes.upload(route.lane, scope.expire);
  const rawBody = await readBody(raw, maxBytes, scope.deadline.signal).finally(
    releaseUpload,
  );
  scope.check();
  // A forge sends a delivery once. A complete one is kept, also when its sender
  // has stopped waiting for the answer.
  if (route.lane === "webhooks") scope.outlive();
  checkedInstance(headers, context.instanceId);
  const request = {
    ...scope.deadline,
    instanceId: context.instanceId,
    recoveryEpoch: context.recoveryEpoch,
    listener,
    method: target.method,
    path: target.path,
    query: target.query,
    remoteAddress: raw.socket.remoteAddress ?? "",
    ...(target.path.startsWith("/feed/merge/")
      ? { computerBrowser: computerBrowser(headers) }
      : {}),
    workTiming:
      headers.get("accept") === WORK_TIMING_ACCEPT ||
      headers.get("accept") === VIEWER_ICONS_ACCEPT,
    workRunFacts: headers.get("x-jig-work-run-facts") === "1",
    workAttemptContact: headers.get("x-jig-work-attempt-contact") === "1",
    attemptDecline: headers.get("x-jig-attempt-decline") === "1",
    pausedLane: headers.get(PAUSED_LANE_HEADER) === "1",
    followupWrites: headers.get(FOLLOWUP_WRITES_HEADER) === "1",
    roundReads: headers.get(ROUND_READS_HEADER) === "1",
    cycleMedian: headers.get(CYCLE_MEDIAN_HEADER) === "1",
    reviewOpenComments: headers.get(OPEN_COMMENTS_HEADER) === "1",
    partialHostMetrics: headers.get("x-jig-partial-machine-metrics") === "1",
    workRounds: headers.get("x-jig-work-rounds") === "1",
    workChangeAreas: headers.get("x-jig-work-change-areas") === "1",
    pullStanding: headers.get(PULL_STANDING_HEADER) === "1",
    workIdentity: headers.get("x-jig-work-identity") === "1",
    workParentRef: headers.get(WORK_PARENT_REF_HEADER) === "1",
    workOutside: headers.get("x-jig-work-outside") === "1",
    activeWork: headers.get(ACTIVE_WORK_HEADER) === "1",
    operateRepositories: headers.get("x-jig-operate-repositories") === "1",
    reviewLogins: headers.get("x-jig-review-logins") === "1",
    inboxReplaced: headers.get("x-jig-inbox-replaced") === "1",
    repoIcons: headers.get("accept") === VIEWER_ICONS_ACCEPT,
    hostCapacityReason: headers.get("x-jig-host-capacity-reason") === "1",
    workRanOn: headers.get("x-jig-work-ran-on") === "1",
    hubQuestions: headers.get("x-jig-hub-questions") === "1",
    tokenAgent: headers.get(TOKEN_AGENT_HEADER) === "1",
    questionNotices: headers.get(QUESTION_NOTICES_HEADER) === "1",
    reportedAnswers: headers.get(REPORTED_ANSWERS_HEADER) === "1",
    tasks: headers.get(TASKS_HEADER) === "1",
    newerEntries: headers.get(NEWER_ENTRIES_HEADER) === "1",
    tokenRenewals: headers.get("x-jig-token-renewals") === "1",
    webhookRefusals: headers.get("x-jig-webhook-refusals") === "1",
    reviewerHealth: headers.get("x-jig-reviewer-health") === "1",
    sourceReads: headers.get("x-jig-source-reads") === "1",
    accountReasons: headers.get("x-jig-account-reasons") === "1",
    accountDetails: headers.get("x-jig-account-details") === "1",
    accountWindowDuration: headers.get("x-jig-account-window-duration") === "1",
    askMergeAgain: headers.get("x-jig-merge-ask-again") === "1",
    mergeWaitReason: headers.get("x-jig-merge-wait-reason") === "1",
    mergeBlockers: ["1", "2"].includes(
      headers.get("x-jig-merge-blockers") ?? "",
    ),
    mergeFindings: headers.get("x-jig-merge-blockers") === "2",
    shownOccurrence: headers.get("x-jig-shown-occurrence") === "1",
    writeText: headers.get(WRITE_TEXT_HEADER) === "1",
    ...deliveryHint(listener, headers, target.path),
    ...(isSignInRoute(listener, target.path)
      ? { cookies: signInCookies(headers) }
      : {}),
    message: undefined,
    rawBody,
  };
  if (target.path === "/v1/join-redeem") {
    checkEpoch(headers, context.recoveryEpoch);
  }
  // Read the challenge once before either verification or execution can shed it.
  const prepared =
    route.lane === "challenge"
      ? prepareRequest(
          context,
          { ...request, principal: { kind: "challenge" } },
          candidates,
          correlation,
        )
      : undefined;
  scope.check();
  const releaseAuth = await context.lanes.authentication(
    route.lane,
    scope.deadline.signal,
    rawBody.byteLength,
  );
  try {
    if (prepared) {
      await checkChallenge(
        context,
        prepared.request,
        correlation.nonce,
        scope.deadline,
      );
      return { request: prepared.request, prepared };
    }
    const principal = await authenticate(
      context,
      listener,
      target,
      headers,
      rawBody,
      proof,
      candidates,
      scope.deadline,
    );
    return { request: { ...request, principal } };
  } finally {
    releaseAuth();
  }
}

/** The paths whose own deadline is shorter than their lane's. */
const PATH_DEADLINE_MS: Readonly<Record<string, number>> = {
  "/v1/join-redeem": 5_000,
  "/v1/work/decline": 2_000,
  "/v1/intake/tracker": 5_000,
  "/v1/intake/forge": 5_000,
  "/v1/intake/ci": 5_000,
  "/v1/intake/inventory/start": 10_000,
  "/v1/intake/inventory/submit": 10_000,
};

async function runRequest(
  context: DispatchContext,
  listener: HubListener,
  raw: IncomingMessage,
  headers: Headers,
  route: RoutedRequest,
  correlation: ReplyCorrelation,
): Promise<HubReply> {
  const timeoutMs =
    PATH_DEADLINE_MS[route.target.path] ?? REQUEST_DEADLINE_MS[route.lane];
  const answer = () =>
    withinRequestDeadline(
      raw.socket,
      context.now(),
      timeoutMs,
      async (scope) => {
        correlation.deadlineAtMs = scope.deadline.deadlineAtMs;
        const { request, prepared } = await observeLoopPass(
          "request.authenticate",
          () =>
            authenticateRequest(
              context,
              listener,
              raw,
              headers,
              route,
              correlation,
              scope,
            ),
        );
        scope.check();
        const leave = await context.lanes.execution(
          route.lane,
          scope.deadline.signal,
          request.rawBody.byteLength,
        );
        try {
          if (request.principal.kind === "challenge") {
            context.challengeQuota(
              request.path,
              request.remoteAddress,
              context.now(),
            );
          }
          await checkRate(context, request);
          scope.check();
          const selected =
            prepared ??
            observeLoopPass("request.decode", () =>
              prepareRequest(context, request, route.candidates, correlation),
            );
          scope.check();
          return await observeLoopPass(`request.${selected.route.name}`, () =>
            dispatchMessage(context, selected, correlation),
          );
        } finally {
          // Reclaim capacity when the cooperative hook or handler settles.
          leave();
        }
      },
      (cause) =>
        reportDefect(context.onDefect, {
          phase: "request",
          listener,
          traceId: replyTraceId(correlation),
          cause,
        }),
    );
  // A renewal has two seconds and passes a burst of deliveries. Every other
  // request keeps its place in the writer's queue.
  return await (route.lane === "renew" ? writeFirst(answer) : answer());
}

export async function dispatch(
  context: DispatchContext,
  listener: HubListener,
  raw: IncomingMessage,
  correlation: ReplyCorrelation,
): Promise<Outcome<HubReply, RequestFailure>> {
  if (raw.method) correlation.method = raw.method;
  let headers: Headers | undefined;
  let route: RoutedRequest | undefined;
  try {
    headers = readHeaders(raw);
    if (listener === "webhooks") {
      const source = webhookSourceOf(raw.url ?? "");
      correlation.webhook = { source, event: webhookEventOf(headers, source) };
    }
    route = routeRequest(listener, raw, headers, correlation);
    if (!context.accepting()) throw new RequestRefusal("recovery-paused");
    const reply = await runRequest(
      context,
      listener,
      raw,
      headers,
      route,
      correlation,
    );
    return { ok: true, value: reply };
  } catch (error) {
    if (
      listener === "host" &&
      route?.lane !== "challenge" &&
      correlation.nonce === undefined &&
      headers
    ) {
      const nonce = hostSignatureNonce(headers);
      if (nonce !== undefined) correlation.nonce = nonce;
    }
    const failure =
      error instanceof RequestRefusal &&
      error.failure.code !== "internal-defect"
        ? error.failure
        : requestFailure("internal-defect", undefined, error);
    return { ok: false, failure };
  }
}
