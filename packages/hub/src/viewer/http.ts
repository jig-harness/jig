import {
  cli,
  type AudienceBinding,
  type CliCalls,
  type Endpoint,
  readRequest,
  readViewerBody,
  VIEWER_BODY_BYTES,
  viewerDeadlineMs,
  viewerReplyLimit,
  writeReply,
} from "@jig/protocol/bindings/cli";
import { mcp } from "@jig/protocol/bindings/mcp";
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
  /**
   * From the trusted browser listener only. For a write this verifies Origin
   * and the synchronizer token along with the human session.
   */
  browserTokenSession?: (
    request: Request,
    write: boolean,
  ) => Promise<ViewerResult<TokenSession>>;
}

async function untilAbort<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  const aborted = Promise.withResolvers<undefined>();
  const cancel = () => aborted.resolve(undefined);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([work(), aborted.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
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
  } catch {
    return refuse(
      "invalid-request",
      "The viewer request must contain valid UTF-8.",
    );
  }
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
): Promise<Response> {
  const changed = new AbortController();
  const unsubscribe = authority.subscribe(access, () => changed.abort());
  const remaining = Math.max(
    0,
    Math.min(2_147_483_647, access.grantExpiresAtMs - nowMs()),
  );
  const expiry = AbortSignal.timeout(remaining);
  const signal = AbortSignal.any([changed.signal, deadline, expiry]);
  try {
    const authorized = await untilAbort(deadline, () =>
      authority.recheck(access),
    );
    if (authorized === undefined) return failureResponse(admissionExpired);
    if (!authorized.ok) return failureResponse(authorized);
    const response = await untilAbort(signal, () => call(signal));
    const current = await untilAbort(deadline, () => authority.recheck(access));
    if (current !== undefined && !current.ok) return failureResponse(current);
    if (expiry.aborted)
      return failureResponse(
        refuse("token-revoked", "The viewer authorization expired."),
      );
    if (changed.signal.aborted)
      return failureResponse(
        refuse(
          "grant-changed",
          "Viewer authorization changed while serving the request.",
        ),
      );
    return current === undefined || response === undefined
      ? failureResponse(deliveryExpired)
      : response;
  } finally {
    unsubscribe();
  }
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
  const authority = createViewerAuthority(instanceId, directory, nowMs);
  const tokens = createViewerTokens(instanceId, directory, tokenPageKey, nowMs);
  const operate = createViewerOperations(
    projection,
    createWorkRequests(requests, nowMs),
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
      return bindingFailure(read.code, failedRoute);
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
      ? serveTokenRequest(tokens, route, body.value, actor)
      : feedError(body);
  }

  async function serveBrowserToken(
    request: Request,
    deadline: AbortSignal,
    route: Route,
    authenticate: NonNullable<PrivateViewerFeedOptions["browserTokenSession"]>,
  ): Promise<Response> {
    const answered = await untilAbort(deadline, async () => {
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
    });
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

  async function serveBearer(
    request: Request,
    destination: Destination,
    authorization: string | null,
    deadline: AbortSignal,
  ): Promise<Response> {
    const { failure, audience } = destination;
    const authorized = await untilAbort(deadline, () =>
      authority.authorize(authorization, audience),
    );
    if (authorized === undefined) return failure(admissionExpired);
    if (!authorized.ok) return failure(authorized);
    const access = authorized.value;
    const permit = admit(access.principalId);
    if (typeof permit !== "function") return failure(permit);

    try {
      // Self-revocation authenticates again inside the directory transaction.
      // Its acknowledgement is the only result that can leave after it revokes its caller.
      if (
        destination.audience === "cli" &&
        destination.route.name === "viewer.token.revoke"
      ) {
        const revoked = await untilAbort(deadline, () =>
          serveTokens(request, deadline, destination.route, { bearer: access }),
        );
        return revoked ?? failure(deliveryExpired);
      }
      return await guard(
        authority,
        access,
        deadline,
        nowMs,
        failure,
        (signal) => serveView(request, destination, access, signal),
      );
    } finally {
      permit();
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
    } catch {
      return failure(
        refuse(
          "internal-defect",
          "The Hub could not serve the viewer request.",
        ),
      );
    }
  };
}
