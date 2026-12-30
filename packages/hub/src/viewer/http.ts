import {
  cli,
  type AudienceBinding,
  type CliCalls,
  type Endpoint,
  isJsonObject,
  readRequest,
  readViewerBody,
  ViewerBodyEncodingError,
  VIEWER_BODY_BYTES,
  viewerDeadlineMs,
  viewerReplyLimit,
  writeReply,
} from "@jig/protocol/bindings/cli";
import { mcp } from "@jig/protocol/bindings/mcp";
import { TOKEN_AGENT_HEADER } from "@jig/protocol/contract";
import type {
  ViewerBatchReply,
  ViewerChangesRequest,
} from "@jig/protocol/contract";
import {
  createViewerAuthority,
  type ViewerAuthority,
} from "../core/viewer/authority.ts";
import {
  type BearerViewerAccess,
  refuse,
  succeed,
  type ViewerFailure,
  type ViewerProjection,
  type ViewerResult,
  type ViewerTokenDirectory,
} from "../core/viewer/ports.ts";
import {
  createViewerTokens,
  type TokenActor,
  type TokenSession,
} from "../core/viewer/tokens.ts";
import {
  createWorkRequests,
  overlongReason,
  type ViewerWorkStore,
} from "../core/viewer/work-requests.ts";
import { viewerLimiter } from "./limit.ts";
import { mcpError, serveMcp } from "./mcp.ts";
import { createViewerOperations } from "./operations.ts";
import { feedError, jsonResponse } from "./responses.ts";
import { serveTokenRequest } from "./token-routes.ts";

type Route = { name: string; endpoint: Endpoint };
type Incoming = CliCalls[keyof CliCalls]["request"];
type ErrorResponse = (failure: ViewerFailure) => Response;
type DefectEvent = {
  traceId: string;
  category: "syntax" | "type" | "range" | "unknown";
};
type WorkObserver = (running: Promise<unknown>) => void;
type GuardOptions = {
  onLate: (error: unknown) => void;
  observe?: WorkObserver;
  onNarrowing?: (current: BearerViewerAccess) => Response;
};
type Destination =
  | { audience: "mcp"; failure: ErrorResponse; deadlineMs: number }
  | {
      audience: "cli";
      failure: ErrorResponse;
      deadlineMs: number;
      route: Route;
    };
const tokenRoutes = new Set([
  "viewer.token.issue",
  "viewer.token.refresh",
  "viewer.token.list",
  "viewer.token.revoke",
]);
const admissionExpired = refuse(
  "deadline-passed",
  "The viewer request expired before admission.",
);
const deliveryExpired = refuse(
  "deadline-passed",
  "The viewer request expired before delivery.",
);
const accessChanged = refuse(
  "grant-changed",
  "Viewer authorization changed while serving the request.",
);

function feedRoutes(): Map<string, Route> {
  const routes = new Map<string, Route>();
  for (const route of Object.values(cli.routes))
    for (const endpoint of route.endpoints)
      if (
        endpoint.listener === "feed" &&
        endpoint.direction === "client-to-hub"
      )
        routes.set(endpoint.path, { name: route.name, endpoint });
  return routes;
}

function findDestination(
  request: Request,
  routes: Map<string, Route>,
): Response | Destination {
  const path = new URL(request.url).pathname;
  const methodNotAllowed = refuse(
    "method-not-allowed",
    "This method is not served on the viewer route.",
  );
  if (path === "/mcp") {
    if (request.method !== "POST")
      return mcpError(methodNotAllowed, null, { allow: "POST" });
    if (request.headers.has("origin"))
      return mcpError(
        refuse(
          "outside-scope",
          "The private MCP endpoint does not accept browser origins.",
        ),
      );
    return { audience: "mcp", failure: mcpError, deadlineMs: 5_000 };
  }
  const route = routes.get(path);
  if (route === undefined)
    return feedError(refuse("not-found", "No such viewer route."));
  if (request.method !== route.endpoint.method)
    return feedError(methodNotAllowed, undefined, {
      allow: route.endpoint.method,
    });
  return {
    audience: "cli",
    failure: feedError,
    deadlineMs: viewerDeadlineMs(route.name),
    route,
  };
}

/**
 * Mount this handler on the dedicated viewer ingress. The live projections and
 * write transactions are the same authorities used by the dashboard and scheduler.
 */
export interface PrivateViewerFeedOptions {
  instanceId: string;
  directory: ViewerTokenDirectory;
  tokenPageKey: CryptoKey;
  projection: ViewerProjection;
  requests: ViewerWorkStore;
  nowMs: () => number;
  /** Receives only a trace ID and the exception category. */
  onDefect?: (event: DefectEvent) => void;
  /**
   * From the trusted browser listener only. For a write this verifies Origin
   * and the synchronizer token along with the human session.
   */
  browserTokenSession?: (
    request: Request,
    write: boolean,
  ) => Promise<ViewerResult<TokenSession>>;
}

function isCancellation(error: unknown, signal: AbortSignal): boolean {
  return (
    error === signal.reason ||
    (error instanceof DOMException &&
      (error.name === "AbortError" || error.name === "TimeoutError"))
  );
}

async function untilAbort<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
  options: {
    observe?: WorkObserver | undefined;
    onLate?: ((error: unknown) => void) | undefined;
  } = {},
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  const aborted = Promise.withResolvers<undefined>();
  const cancel = () => aborted.resolve(undefined);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const running = work();
    options.observe?.(running);
    void running.then(
      () => undefined,
      (error: unknown) => {
        if (signal.aborted && !isCancellation(error, signal))
          options.onLate?.(error);
      },
    );
    return await Promise.race([running, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** Keeps admission until the observed operations settle after the response. */
function admissionScope(permit: () => void): {
  observe: WorkObserver;
  finish: () => void;
} {
  const active = new Set<Promise<unknown>>();
  let finished = false;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    permit();
  };
  const settled = (running: Promise<unknown>) => () => {
    active.delete(running);
    if (finished && active.size === 0) release();
  };
  return {
    observe(running) {
      active.add(running);
      void running.then(settled(running), settled(running));
    },
    finish() {
      finished = true;
      if (active.size === 0) release();
    },
  };
}

async function bodyOf(
  request: Request,
  signal: AbortSignal,
): Promise<ViewerResult<string>> {
  if (request.method === "GET") return succeed("");
  if (
    request.headers.get("content-type")?.split(";")[0]?.toLowerCase().trim() !==
    "application/json"
  )
    return refuse(
      "invalid-request",
      "The viewer request must contain application/json.",
    );
  try {
    const value = await readViewerBody(request, VIEWER_BODY_BYTES, signal);
    return value === null
      ? refuse("payload-too-large", "The viewer request exceeds 16 KiB.")
      : succeed(value);
  } catch (error) {
    if (signal.aborted) return deliveryExpired;
    return error instanceof ViewerBodyEncodingError
      ? refuse(
          "invalid-request",
          "The viewer request must contain valid UTF-8.",
        )
      : refuse(
          "dependency-unavailable",
          "The Hub could not read the viewer request body.",
        );
  }
}

function reportDefect(
  onDefect: PrivateViewerFeedOptions["onDefect"],
  error: unknown,
): DefectEvent {
  const event: DefectEvent = {
    traceId: crypto.randomUUID(),
    category:
      error instanceof SyntaxError
        ? "syntax"
        : error instanceof TypeError
          ? "type"
          : error instanceof RangeError
            ? "range"
            : "unknown",
  };
  try {
    onDefect?.(event);
  } catch {
    // Diagnostics are outside the viewer response.
  }
  return event;
}

function serveDefect(
  error: unknown,
  failureResponse: ErrorResponse,
  onDefect: PrivateViewerFeedOptions["onDefect"],
): Response {
  const { traceId } = reportDefect(onDefect, error);
  return failureResponse({
    ...refuse("internal-defect", "The Hub could not serve the viewer request."),
    traceId,
  });
}

function bindingFailure(code: string, route: string): ViewerFailure {
  if (code === "version-incompatible")
    return refuse(code, "This operation requires viewer protocol version 1.");
  if (code === "outside-scope")
    return route === "receipt.get"
      ? refuse("not-found", "No such receipt is visible to the viewer.")
      : refuse(code, "The viewer grant does not admit this operation.");
  return refuse(
    "invalid-request",
    "The request does not match the viewer operation schema.",
  );
}

/** The schema's refusal names no field. An over-long reason is worth naming. */
function reasonFailure(body: string): ViewerFailure | undefined {
  let request: unknown;
  try {
    request = JSON.parse(body);
  } catch {
    request = undefined;
  }
  return isJsonObject(request) &&
    typeof request.kind === "string" &&
    isJsonObject(request.payload)
    ? overlongReason(request.kind, request.payload.reason)
    : undefined;
}

function serialize(
  binding: AudienceBinding,
  route: string,
  value: unknown,
): ViewerResult<string> {
  const result = writeReply(binding, route, value);
  if (
    !result.ok ||
    new TextEncoder().encode(result.body).byteLength > viewerReplyLimit(route)
  )
    return refuse(
      "internal-defect",
      "The Hub produced an invalid or oversized viewer result.",
    );
  return succeed(result.body);
}

async function guard(
  authority: ViewerAuthority,
  access: BearerViewerAccess,
  deadline: AbortSignal,
  nowMs: () => number,
  failureResponse: ErrorResponse,
  call: (signal: AbortSignal) => Promise<Response>,
  options: GuardOptions,
): Promise<Response> {
  const changed = new AbortController();
  let changes = 0;
  const unsubscribe = authority.subscribe(access, () => {
    changes++;
    changed.abort();
  });
  const remaining = Math.max(
    0,
    Math.min(2_147_483_647, access.grantExpiresAtMs - nowMs()),
  );
  const expiry = AbortSignal.timeout(remaining);
  const signal = AbortSignal.any([changed.signal, deadline, expiry]);
  async function checkGrant(
    onDeadline: ViewerFailure,
  ): Promise<Response | undefined> {
    const observedChanges = changes;
    const check = await untilAbort(
      deadline,
      () => authority.recheck(access, deadline),
      { onLate: options.onLate, observe: options.observe },
    );
    if (check === undefined || deadline.aborted)
      return failureResponse(onDeadline);
    if (!check.ok) return failureResponse(check);
    if (changes !== observedChanges) return failureResponse(accessChanged);
    if (check.value.change === "narrowed")
      return (
        options.onNarrowing?.(check.value.access) ??
        failureResponse(accessChanged)
      );
    return undefined;
  }

  try {
    const early = await checkGrant(admissionExpired);
    if (early !== undefined) return early;
    const response = await untilAbort(signal, () => call(signal), {
      onLate: options.onLate,
      observe: options.observe,
    });
    const late = await checkGrant(deliveryExpired);
    if (late !== undefined) return late;
    if (expiry.aborted)
      return failureResponse(
        refuse("token-revoked", "The viewer authorization expired."),
      );
    if (changed.signal.aborted) return failureResponse(accessChanged);
    return response ?? failureResponse(deliveryExpired);
  } finally {
    unsubscribe();
  }
}

function narrowingReset(
  replyTo: string,
  access: BearerViewerAccess,
  now: number,
): Response {
  if (access.grantExpiresAtMs <= now)
    return feedError(
      refuse("grant-stale", "The narrowed grant expired before delivery."),
    );
  const reset: ViewerBatchReply = {
    kind: "viewer.batch",
    v: 1,
    id: crypto.randomUUID(),
    replyTo,
    payload: {
      cursor: null,
      streamSeq: 0,
      grantRevision: access.grantRevision,
      grantExpiresAtMs: access.grantExpiresAtMs,
      scopeDigest: access.scopeDigest,
      serverTimeMs: now,
      reset: true,
      updates: [],
      removals: [],
      scopeInvalidation: { reason: "grant-narrowed" },
    },
  };
  const result = serialize(cli, "viewer.changes", reset);
  return result.ok ? jsonResponse(result.value) : feedError(result);
}

export function createPrivateViewerFeed(options: PrivateViewerFeedOptions) {
  const {
    instanceId,
    directory,
    tokenPageKey,
    projection,
    requests,
    nowMs,
    browserTokenSession,
  } = options;
  const reportLateDefect = (error: unknown) => {
    reportDefect(options.onDefect, error);
  };
  const authority = createViewerAuthority(instanceId, directory, nowMs);
  const tokens = createViewerTokens(instanceId, directory, tokenPageKey, nowMs);
  const operate = createViewerOperations(
    projection,
    createWorkRequests(requests),
    nowMs,
  );
  const routes = feedRoutes();
  const admit = viewerLimiter(nowMs);

  async function invoke(
    binding: AudienceBinding,
    endpoint: Endpoint,
    body: string,
    access: BearerViewerAccess,
    signal: AbortSignal,
  ): Promise<ViewerResult<string>> {
    const read = readRequest(
      binding,
      { ...endpoint, body },
      { versions: [1], capabilities: access.capabilities },
    );
    if (!read.ok) {
      const failedRoute =
        endpoint.mcpTool === "hub_receipt_get"
          ? "receipt.get"
          : (routes.get(endpoint.path)?.name ?? "");
      return (
        (read.code === "invalid-request" ? reasonFailure(body) : undefined) ??
        bindingFailure(read.code, failedRoute)
      );
    }
    const result = await operate(read.name, read.message as Incoming, {
      access,
      signal,
    });
    return result.ok ? serialize(binding, read.name, result.value) : result;
  }

  async function serveTokens(
    request: Request,
    signal: AbortSignal,
    route: Route,
    actor: TokenActor,
  ) {
    const body = await bodyOf(request, signal);
    return body.ok
      ? serveTokenRequest(
          tokens,
          route,
          body.value,
          actor,
          signal,
          request.headers.get(TOKEN_AGENT_HEADER) === "1",
        )
      : feedError(body);
  }

  async function serveBrowserToken(
    request: Request,
    deadline: AbortSignal,
    route: Route,
    authenticate: NonNullable<PrivateViewerFeedOptions["browserTokenSession"]>,
  ): Promise<Response> {
    const answered = await untilAbort(
      deadline,
      async () => {
        const writing = route.name !== "viewer.token.list";
        const origin = request.headers.get("origin");
        if (
          writing &&
          (!origin || origin === "null" || !request.headers.get("x-jig-csrf"))
        )
          return feedError(
            refuse(
              "csrf-failed",
              "The browser token request needs Origin and CSRF proof.",
            ),
          );
        const session = await authenticate(request, writing);
        if (!session.ok) return feedError(session);
        const permit = admit(session.value.principalId);
        if (typeof permit !== "function") return feedError(permit);
        try {
          return await serveTokens(request, deadline, route, {
            session: session.value,
          });
        } finally {
          permit();
        }
      },
      { onLate: reportLateDefect },
    );
    return answered ?? feedError(deliveryExpired);
  }

  async function serveView(
    request: Request,
    destination: Destination,
    access: BearerViewerAccess,
    signal: AbortSignal,
  ): Promise<Response> {
    if (
      destination.audience === "cli" &&
      tokenRoutes.has(destination.route.name)
    )
      return serveTokens(request, signal, destination.route, {
        bearer: access,
      });
    const body = await bodyOf(request, signal);
    if (!body.ok) return destination.failure(body);
    if (destination.audience === "mcp")
      return serveMcp(
        body.value,
        request.headers.get("mcp-protocol-version"),
        access,
        (endpoint, payload) => invoke(mcp, endpoint, payload, access, signal),
      );
    const result = await invoke(
      cli,
      destination.route.endpoint,
      body.value,
      access,
      signal,
    );
    return result.ok ? jsonResponse(result.value) : feedError(result);
  }

  async function servePoll(
    request: Request,
    route: Route,
    access: BearerViewerAccess,
    deadline: AbortSignal,
    observe: WorkObserver,
  ): Promise<Response> {
    const body = await untilAbort(deadline, () => bodyOf(request, deadline), {
      onLate: reportLateDefect,
      observe,
    });
    if (body === undefined || deadline.aborted)
      return feedError(admissionExpired);
    if (!body.ok) return feedError(body);
    const read = readRequest(
      cli,
      { ...route.endpoint, body: body.value },
      {
        versions: [1],
        capabilities: access.capabilities,
      },
    );
    if (!read.ok) return feedError(bindingFailure(read.code, route.name));
    const message = read.message as ViewerChangesRequest;
    return guard(
      authority,
      access,
      deadline,
      nowMs,
      feedError,
      async (signal) => {
        const result = await operate(route.name, message, { access, signal });
        if (!result.ok) return feedError(result);
        const response = serialize(cli, route.name, result.value);
        return response.ok ? jsonResponse(response.value) : feedError(response);
      },
      {
        onLate: reportLateDefect,
        observe,
        onNarrowing: (current) => narrowingReset(message.id, current, nowMs()),
      },
    );
  }

  async function serveBearer(
    request: Request,
    destination: Destination,
    authorization: string | null,
    deadline: AbortSignal,
  ): Promise<Response> {
    const { failure, audience } = destination;
    const authorized = await untilAbort(
      deadline,
      () => authority.authorize(authorization, audience, deadline),
      { onLate: reportLateDefect },
    );
    if (authorized === undefined) return failure(admissionExpired);
    if (!authorized.ok) return failure(authorized);
    const access = authorized.value;
    const permit = admit(
      access.principalId,
      destination.audience === "cli" &&
        destination.route.name === "viewer.changes",
    );
    if (typeof permit !== "function") return failure(permit);
    const scope = admissionScope(permit);

    try {
      // Self-revocation authenticates again inside the directory transaction.
      // Its acknowledgement is the only result that can leave after it revokes its caller.
      if (
        destination.audience === "cli" &&
        destination.route.name === "viewer.token.revoke"
      ) {
        const revoked = await untilAbort(
          deadline,
          () =>
            serveTokens(request, deadline, destination.route, {
              bearer: access,
            }),
          { onLate: reportLateDefect, observe: scope.observe },
        );
        return revoked ?? failure(deliveryExpired);
      }
      if (
        destination.audience === "cli" &&
        destination.route.name === "viewer.changes"
      )
        return await servePoll(
          request,
          destination.route,
          access,
          deadline,
          scope.observe,
        );
      return await guard(
        authority,
        access,
        deadline,
        nowMs,
        failure,
        (signal) => serveView(request, destination, access, signal),
        { onLate: reportLateDefect, observe: scope.observe },
      );
    } finally {
      scope.finish();
    }
  }

  return async function viewerFetch(request: Request): Promise<Response> {
    const destination = findDestination(request, routes);
    if (destination instanceof Response) return destination;
    const { failure } = destination;
    const deadline = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(destination.deadlineMs),
    ]);
    try {
      const suppliedInstance = request.headers.get("x-jig-instance-id");
      if (suppliedInstance !== null && suppliedInstance !== instanceId)
        return failure(
          refuse(
            "instance-mismatch",
            "The request names a different Hub instance.",
          ),
        );
      const authorization = request.headers.get("authorization");
      if (
        destination.audience === "cli" &&
        tokenRoutes.has(destination.route.name) &&
        authorization === null &&
        browserTokenSession
      )
        return await serveBrowserToken(
          request,
          deadline,
          destination.route,
          browserTokenSession,
        );
      return await serveBearer(request, destination, authorization, deadline);
    } catch (error) {
      return serveDefect(error, failure, options.onDefect);
    }
  };
}
