import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  type AuthContext,
  authenticateHost,
  authenticateViewer,
  checkedInstance,
  checkEpoch,
} from "./auth.ts";
import {
  type createChallengeQuota,
  type createLanes,
  INGRESS_DEADLINE_MS,
  type Lane,
  laneFor,
} from "./lanes.ts";
import { RequestRefusal } from "./refusal.ts";
import {
  checkReply,
  frameRefusal,
  frameReply,
  type ReplyContext,
  type ReplyCorrelation,
  type ReplyFrame,
} from "./reply.ts";
import {
  bodyLimit,
  browserWrite,
  isChallengeRoute,
  type ListenerRoute,
  parseToolCall,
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

export interface DispatchContext extends AuthContext, ReplyContext {
  readonly compatibleDigests: ReadonlySet<string>;
  readonly handlers: HubHandlers;
  readonly lanes: ReturnType<typeof createLanes>;
  readonly challengeQuota: ReturnType<typeof createChallengeQuota>;
  readonly quarantineActive: boolean;
  readonly quarantineEndsAtMs: number | null | undefined;
  readonly accepting: () => boolean;
}

async function authenticate(
  context: DispatchContext,
  listener: HubListener,
  target: RequestTarget,
  headers: Headers,
  body: Uint8Array,
  proof: HostSignatureProof | undefined,
  candidates: readonly ListenerRoute[],
  signal: AbortSignal,
): Promise<HubPrincipal> {
  checkedInstance(headers, context.instanceId);
  if (listener === "host") {
    if (proof) {
      return await authenticateHost(
        context,
        target,
        headers,
        body,
        proof,
        signal,
      );
    }
    if (target.path === "/v1/join-redeem")
      checkEpoch(headers, context.recoveryEpoch);
    return { kind: "challenge" };
  }
  if (listener === "webhooks") {
    const first = candidates[0];
    const source: WebhookSource | undefined =
      first?.audience === "native" ? first.source : undefined;
    if (
      !source ||
      (await context.auth.webhook?.(
        {
          source,
          instanceId: context.instanceId,
          headers: new Headers(headers),
          body: new Uint8Array(body),
        },
        signal,
      )) !== true
    ) {
      throw new RequestRefusal("unauthorized");
    }
    return { kind: "webhook", source };
  }
  return await authenticateViewer(
    context,
    listener,
    target,
    headers,
    browserWrite(listener, target.path, target.method, candidates),
    signal,
  );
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
  signal: AbortSignal,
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
      signal,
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
        quarantineActive: context.quarantineActive,
        ...(context.quarantineEndsAtMs === undefined
          ? {}
          : { quarantineEndsAtMs: context.quarantineEndsAtMs }),
        issuedAtMs: context.now(),
        challenge,
      },
    },
  };
}

const QUARANTINE_OPERATIONS = new Set([
  "epoch.fetch",
  "host.hello",
  "host.status",
  "host.held-state",
  "host.feed",
  "host.resync",
  "host.ack",
  "work.result",
  "lease.release",
  "effect.status",
  "effect.abandon",
  "effect.reconcile",
  "effect.escalate",
]);

function checkQuarantine(
  context: DispatchContext,
  listener: HubListener,
  operation: string,
): void {
  if (
    listener === "host" &&
    context.quarantineActive &&
    !QUARANTINE_OPERATIONS.has(operation)
  ) {
    const retryMs =
      context.quarantineEndsAtMs == null
        ? 2_000
        : Math.max(
            1_000,
            Math.min(300_000, context.quarantineEndsAtMs - context.now()),
          );
    throw new RequestRefusal("quarantine-active", retryMs);
  }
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
  const body = rawBody.byteLength ? decodeBody(rawBody) : undefined;
  if (!body && (listener === "webhooks" || path === "/mcp")) {
    throw new RequestRefusal("invalid-request");
  }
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
  checkQuarantine(context, request.listener, route.name);
  if (!context.accepting()) throw new RequestRefusal("recovery-paused");
  const reply = await replyForRoute(context, request, route.name, correlation);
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
  if (query && (listener !== "host" || challenge || query === "?")) {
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

async function readAuthenticatedRequest(
  context: DispatchContext,
  listener: HubListener,
  raw: IncomingMessage,
  headers: Headers,
  route: RoutedRequest,
  correlation: ReplyCorrelation,
  signal: AbortSignal,
): Promise<AuthenticatedRequest> {
  const { target, candidates, proof, maxBytes } = route;
  const rawBody = await readBody(raw, maxBytes, signal);
  signal.throwIfAborted();
  const principal = await authenticate(
    context,
    listener,
    target,
    headers,
    rawBody,
    proof,
    candidates,
    signal,
  );
  signal.throwIfAborted();
  const request: HubRequest = {
    instanceId: context.instanceId,
    recoveryEpoch: context.recoveryEpoch,
    listener,
    method: target.method,
    path: target.path,
    query: target.query,
    remoteAddress: raw.socket.remoteAddress ?? "",
    principal,
    message: undefined,
    rawBody,
  };
  if (principal.kind !== "challenge") return { request };

  // An overload reply on the challenge lane must carry the body challenge.
  const prepared = prepareRequest(context, request, candidates, correlation);
  await checkChallenge(context, prepared.request, correlation.nonce, signal);
  return { request, prepared };
}

async function admit(
  context: DispatchContext,
  listener: HubListener,
  raw: IncomingMessage,
  headers: Headers,
  route: RoutedRequest,
  correlation: ReplyCorrelation,
): Promise<AuthenticatedRequest> {
  const release = context.lanes.ingress(route.lane);
  const controller = new AbortController();
  const refused = Promise.withResolvers<never>();
  function cancel(error: RequestRefusal) {
    controller.abort(error);
    refused.reject(error);
  }
  const disconnected = () => cancel(new RequestRefusal("invalid-request"));
  const timeoutMs = INGRESS_DEADLINE_MS[route.lane];
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(
    () => cancel(new RequestRefusal("deadline-passed")),
    timeoutMs,
  );
  raw.socket.once("close", disconnected);
  try {
    // Keep counting a slow authentication hook until it settles.
    const admission = readAuthenticatedRequest(
      context,
      listener,
      raw,
      headers,
      route,
      correlation,
      controller.signal,
    ).finally(release);
    const authenticated = await Promise.race([admission, refused.promise]);
    if (performance.now() >= deadline) {
      throw new RequestRefusal("deadline-passed");
    }
    return authenticated;
  } finally {
    raw.socket.off("close", disconnected);
    clearTimeout(timer);
  }
}

export async function dispatch(
  context: DispatchContext,
  listener: HubListener,
  raw: IncomingMessage,
): Promise<ReplyFrame> {
  const correlation: ReplyCorrelation = {};
  if (raw.method) correlation.method = raw.method;
  let headers: Headers | undefined;
  let route: RoutedRequest | undefined;
  let leave: (() => void) | undefined;
  try {
    headers = readHeaders(raw);
    route = routeRequest(listener, raw, headers, correlation);
    if (!context.accepting()) throw new RequestRefusal("recovery-paused");
    const { request, prepared } = await admit(
      context,
      listener,
      raw,
      headers,
      route,
      correlation,
    );
    leave = context.lanes.execution(route.lane);
    if (request.principal.kind === "challenge") {
      context.challengeQuota(
        request.path,
        request.remoteAddress,
        context.now(),
      );
    }
    await checkRate(context, request);
    const reply = await dispatchMessage(
      context,
      prepared ??
        prepareRequest(context, request, route.candidates, correlation),
      correlation,
    );
    return frameReply(context, listener, correlation, reply);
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
    return frameRefusal(context, listener, correlation, error);
  } finally {
    leave?.();
  }
}
