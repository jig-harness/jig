import { cli, type CliCalls } from "@jig/protocol/bindings/cli";
import type {
  RequestShowRequest,
  ViewerHelloRequest,
} from "@jig/protocol/contract";
import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerProjection,
  type ViewerReadContext,
  type ViewerReadRoute,
  type ViewerResult,
} from "../core/viewer/ports.ts";
import type {
  WorkRequest,
  WorkRequests,
} from "../core/viewer/work-requests.ts";

type Frame = {
  kind: string;
  v: 1;
  id: string;
  replyTo?: string;
  payload: object;
};
type Incoming = CliCalls[keyof CliCalls]["request"];

function isReadRoute(route: string): route is ViewerReadRoute {
  return (
    route === "health.check" ||
    route === "viewer.snapshot" ||
    route === "viewer.changes" ||
    route === "work.list" ||
    route === "work.show" ||
    route === "receipt.get" ||
    route === "thread.get" ||
    route === "host.capacity"
  );
}

function isOperatorRequest(route: string): route is WorkRequest["kind"] {
  return (
    route === "work.retry" ||
    route === "work.hold" ||
    route === "work.release" ||
    route === "work.stop"
  );
}

function withScopeDigest(route: string): boolean {
  return (
    route === "viewer.snapshot" ||
    route === "viewer.changes" ||
    route === "work.list" ||
    route === "work.show" ||
    route === "host.capacity"
  );
}

export function viewerHello(
  request: ViewerHelloRequest,
  access: ViewerAccess,
  admittedVersions: readonly number[] = [1],
): ViewerResult<object> {
  if (
    !request.payload.protocolVersions.some((version) =>
      admittedVersions.includes(version),
    )
  )
    return refuse(
      "version-incompatible",
      `This Hub serves viewer exchange versions ${admittedVersions.join(", ") || "none"}.`,
    );
  if (request.payload.clientKind !== access.audience)
    return refuse(
      "outside-scope",
      "The requested client kind differs from the authenticated viewer.",
    );
  if (!access.capabilities.length)
    return refuse(
      "outside-scope",
      "The viewer grant leaves this credential no capability.",
    );
  return succeed({
    instanceId: access.instanceId,
    principalId: access.principalId,
    principalKind: access.principalKind,
    fleetScope: access.fleetScope,
    scopeDigest: access.scopeDigest,
    capabilities: access.capabilities,
  });
}

function read<N extends ViewerReadRoute>(
  projection: ViewerProjection,
  route: N,
  payload: unknown,
  context: ViewerReadContext,
) {
  return projection[route](
    payload as Parameters<ViewerProjection[N]>[0],
    context,
  );
}

/** Transport sends only generated, validated requests to this shared service. */
export function createViewerOperations(
  projection: ViewerProjection,
  work: WorkRequests,
  nowMs: () => number,
) {
  function perform(
    route: string,
    message: Incoming,
    context: ViewerReadContext,
  ) {
    const { access, signal } = context;
    if (route === "viewer.hello")
      return viewerHello(message as ViewerHelloRequest, access);
    if (isOperatorRequest(route))
      return work.record(access, message as WorkRequest, signal);
    if (route === "request.show")
      return work.show(
        access,
        (message as RequestShowRequest).payload.requestId,
        signal,
      );
    if (isReadRoute(route))
      return read(projection, route, message?.payload, context);
    return refuse("not-found", "The Hub viewer does not serve this operation.");
  }

  return async function operate(
    route: string,
    message: Incoming,
    context: ViewerReadContext,
  ): Promise<ViewerResult<Frame>> {
    const { access } = context;
    const spec = Object.hasOwn(cli.routes, route)
      ? cli.routes[route]
      : undefined;
    if (spec === undefined)
      return refuse(
        "not-found",
        "The Hub viewer does not serve this operation.",
      );
    if (
      spec.capabilities &&
      !spec.capabilities.some((capability) =>
        access.capabilities.some((granted) => granted === capability),
      )
    )
      return route === "receipt.get"
        ? refuse("not-found", "No such receipt is visible to the viewer.")
        : refuse(
            "outside-scope",
            "The viewer grant does not admit this operation.",
          );
    const result = await perform(route, message, context);
    if (!result.ok) return result;

    const kind = spec.replies[0]?.kind;
    if (kind === undefined)
      return refuse(
        "internal-defect",
        "The viewer operation has no declared result.",
      );
    const now = nowMs();
    const grant =
      route === "health.check"
        ? {}
        : {
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            ...(withScopeDigest(route)
              ? { scopeDigest: access.scopeDigest }
              : {}),
          };
    return succeed({
      kind,
      v: 1,
      id: crypto.randomUUID(),
      ...(message === undefined ? {} : { replyTo: message.id }),
      payload: { ...result.value, ...grant, serverTimeMs: now },
    });
  };
}
