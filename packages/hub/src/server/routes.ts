import { browser } from "@jig/protocol/bindings/browser";
import { cli } from "@jig/protocol/bindings/cli";
import { host } from "@jig/protocol/bindings/host";
import { integration } from "@jig/protocol/bindings/integration";
import {
  type AudienceBinding,
  mcp,
  type RouteBinding,
} from "@jig/protocol/bindings/mcp";
import {
  HOST_HELLO_V2_PATH,
  HOST_HELLO_V2_REPLY_SHAPE,
  HOST_HELLO_V2_REQUEST_SHAPE,
  SWITCH_OUTCOME_PATH,
  SWITCH_OUTCOME_REPLY_SHAPE,
  SWITCH_OUTCOME_REQUEST_SHAPE,
  SWITCH_PERMISSION_PATH,
  SWITCH_PERMISSION_REPLY_SHAPE,
  SWITCH_PERMISSION_REQUEST_SHAPE,
} from "@jig/protocol/rolling-upgrade-host";
import {
  ROLLOUT_STATUS_PATH,
  ROLLOUT_STATUS_REPLY_SHAPE,
  ROLLOUT_STATUS_REQUEST_SHAPE,
} from "@jig/protocol/rolling-upgrade-viewer";
import { RequestRefusal } from "./refusal.ts";
import { digestHex, isNonNegativeInteger } from "./startup.ts";
import type { HubListener, HubPrincipal, WebhookSource } from "./types.ts";
import { object } from "./wire.ts";

type Audience = "host" | "integration" | "browser" | "cli" | "mcp";

interface ContractRoute {
  readonly name: string;
  readonly audience: Audience;
  readonly contract: RouteBinding;
  readonly tool?: string;
}

interface NativeRoute {
  readonly name: string;
  readonly audience: "native";
  readonly source?: WebhookSource;
}

export type ListenerRoute = ContractRoute | NativeRoute;
type ListenerRoutes = Map<string, Map<string, ListenerRoute[]>>;

function addRoute(
  table: ListenerRoutes,
  path: string,
  method: string,
  route: ListenerRoute,
): void {
  let pathRoutes = table.get(path);
  if (!pathRoutes) {
    pathRoutes = new Map();
    table.set(path, pathRoutes);
  }
  const routes = pathRoutes.get(method) ?? [];
  routes.push(route);
  pathRoutes.set(method, routes);
}

function isProtocolListener(
  listener: string,
): listener is Exclude<HubListener, "webhooks"> {
  return listener === "host" || listener === "feed" || listener === "auth";
}

function mountBinding(
  tables: Record<HubListener, ListenerRoutes>,
  audience: Audience,
  binding: AudienceBinding,
): void {
  for (const route of Object.values(binding.routes)) {
    if (!route.request && !route.bodiless) continue;
    for (const endpoint of route.endpoints) {
      const { method, path, listener, mcpTool, direction } = endpoint;
      if (!isProtocolListener(listener) || direction !== "client-to-hub")
        continue;
      addRoute(tables[listener], path, method, {
        audience,
        name: route.name,
        contract: route,
        ...(mcpTool ? { tool: mcpTool } : {}),
      });
    }
  }
}

function routeTables(): Record<HubListener, ListenerRoutes> {
  const tables: Record<HubListener, ListenerRoutes> = {
    host: new Map(),
    webhooks: new Map(),
    feed: new Map(),
    auth: new Map(),
  };
  const bindings: Record<Audience, AudienceBinding> = {
    host,
    integration,
    browser,
    cli,
    mcp,
  };
  for (const [audience, binding] of Object.entries(bindings)) {
    mountBinding(tables, audience as Audience, binding);
  }
  for (const source of ["github", "linear"] as const) {
    addRoute(tables.webhooks, `/webhooks/${source}`, "POST", {
      audience: "native",
      name: source,
      source,
    });
  }
  // Session endpoints from the catalog are bodiless and run only with a verified session.
  const session: NativeRoute = {
    audience: "native",
    name: "auth.session.manage",
  };
  addRoute(tables.auth, "/auth/me", "GET", session);
  addRoute(tables.auth, "/auth/logout", "POST", session);
  addRoute(tables.auth, "/auth/logout-all", "POST", session);

  // Rolling-upgrade extension routes: versioned host.hello v2 (alongside v1),
  // single-use switch permissions, switch outcomes, and scoped read-only status.
  const hostHelloV2: RouteBinding = {
    name: "host.hello.v2",
    opIds: ["OP-ID-06"],
    endpoints: [
      {
        method: "POST",
        path: HOST_HELLO_V2_PATH,
        listener: "host",
        direction: "client-to-hub",
      },
    ],
    version: 2,
    idempotencyClass: "state-idempotent",
    request: {
      kind: "host.hello",
      check: (value) => HOST_HELLO_V2_REQUEST_SHAPE(value, "host.hello").ok,
    },
    replies: [
      {
        kind: "host.hello",
        check: (value) => HOST_HELLO_V2_REPLY_SHAPE(value, "host.hello").ok,
      },
    ],
    deliveries: [],
  };
  for (const audience of ["host", "integration"] as const) {
    addRoute(tables.host, HOST_HELLO_V2_PATH, "POST", {
      audience,
      name: "host.hello.v2",
      contract: hostHelloV2,
    });
  }

  const switchPermissionRoute: RouteBinding = {
    name: "rollout.switch-permission",
    opIds: ["OP-ID-06"],
    endpoints: [
      {
        method: "POST",
        path: SWITCH_PERMISSION_PATH,
        listener: "host",
        direction: "client-to-hub",
      },
    ],
    version: 1,
    idempotencyClass: "keyed-replay",
    request: {
      kind: "rollout.switch-permission",
      check: (value) =>
        SWITCH_PERMISSION_REQUEST_SHAPE(value, "rollout.switch-permission").ok,
    },
    replies: [
      {
        kind: "rollout.switch-permission",
        check: (value) =>
          SWITCH_PERMISSION_REPLY_SHAPE(value, "rollout.switch-permission").ok,
      },
    ],
    deliveries: [],
  };
  const switchOutcomeRoute: RouteBinding = {
    name: "rollout.switch-outcome",
    opIds: ["OP-ID-06"],
    endpoints: [
      {
        method: "POST",
        path: SWITCH_OUTCOME_PATH,
        listener: "host",
        direction: "client-to-hub",
      },
    ],
    version: 1,
    idempotencyClass: "state-idempotent",
    request: {
      kind: "rollout.switch-outcome",
      check: (value) =>
        SWITCH_OUTCOME_REQUEST_SHAPE(value, "rollout.switch-outcome").ok,
    },
    replies: [
      {
        kind: "rollout.switch-outcome",
        check: (value) =>
          SWITCH_OUTCOME_REPLY_SHAPE(value, "rollout.switch-outcome").ok,
      },
    ],
    deliveries: [],
  };
  for (const audience of ["host", "integration"] as const) {
    addRoute(tables.host, SWITCH_PERMISSION_PATH, "POST", {
      audience,
      name: "rollout.switch-permission",
      contract: switchPermissionRoute,
    });
    addRoute(tables.host, SWITCH_OUTCOME_PATH, "POST", {
      audience,
      name: "rollout.switch-outcome",
      contract: switchOutcomeRoute,
    });
  }

  const rolloutStatusRoute: RouteBinding = {
    name: "rollout.status",
    opIds: ["OP-VIEW-14"],
    endpoints: [
      {
        method: "POST",
        path: ROLLOUT_STATUS_PATH,
        listener: "feed",
        direction: "client-to-hub",
      },
      {
        method: "POST",
        path: ROLLOUT_STATUS_PATH,
        listener: "auth",
        direction: "client-to-hub",
      },
    ],
    version: 1,
    idempotencyClass: "read-idempotent",
    capabilities: ["health.read", "fleet.read"],
    request: {
      kind: "rollout.status",
      check: (value) =>
        ROLLOUT_STATUS_REQUEST_SHAPE(value, "rollout.status").ok,
    },
    replies: [
      {
        kind: "rollout.status",
        check: (value) =>
          ROLLOUT_STATUS_REPLY_SHAPE(value, "rollout.status").ok,
      },
    ],
    deliveries: [],
  };
  for (const listener of ["feed", "auth"] as const) {
    for (const audience of ["browser", "cli"] as const) {
      addRoute(tables[listener], ROLLOUT_STATUS_PATH, "POST", {
        audience,
        name: "rollout.status",
        contract: rolloutStatusRoute,
      });
    }
  }
  return tables;
}

const TABLES = routeTables();

export function routesAt(
  listener: HubListener,
  path: string,
  method: string,
): readonly ListenerRoute[] {
  const methods = TABLES[listener].get(path);
  if (!methods) throw new RequestRefusal("not-found");
  const routes = methods.get(method);
  if (!routes) throw new RequestRefusal("method-not-allowed");
  return routes;
}

export const isChallengeRoute = (path: string): boolean =>
  path === "/v1/epoch" ||
  path === "/v1/join" ||
  path === "/v1/join-status" ||
  path === "/v1/join-redeem";

export function browserWrite(
  listener: "feed" | "auth",
  path: string,
  method: string,
  candidates: readonly ListenerRoute[],
): boolean {
  if (method !== "POST") return false;
  if (listener === "auth" || path.startsWith("/feed/tokens/")) return true;
  const browserRoutes = candidates.filter(
    (candidate): candidate is ContractRoute => candidate.audience === "browser",
  );
  return (
    !browserRoutes.length ||
    browserRoutes.some(
      (candidate) => candidate.contract.idempotencyClass !== "read-idempotent",
    )
  );
}

export function bodyLimit(listener: HubListener, path: string): number {
  if (listener === "webhooks") return 25 * 1024 * 1024;
  switch (path) {
    case "/feed/merge/wish":
    case "/feed/work/publication/decide":
      return 8 * 1024;
    case "/feed/merge/withdraw":
    case "/v1/epoch":
    case "/v1/join-status":
      return 4 * 1024;
    case "/v1/ack":
    case "/v1/join-redeem":
      return 16 * 1024;
    case "/v1/join":
      return 32 * 1024;
    case "/v1/intake/ci":
      return 256 * 1024;
    default:
      return 1024 * 1024;
  }
}

function audienceFor(
  principal: HubPrincipal,
  path: string,
): ListenerRoute["audience"] {
  switch (principal.kind) {
    case "host":
      return principal.audience;
    case "challenge":
      return "host";
    case "bearer":
      return path === "/mcp" ? "mcp" : "cli";
    case "webhook":
      return "native";
    default:
      return "browser";
  }
}

function checkViewerHelloCompatibility(
  payload: Record<string, unknown> | undefined,
  versions: readonly unknown[],
  admitted: readonly number[],
  compatibleDigests: ReadonlySet<string>,
): void {
  const hasAdmitted = versions.some(
    (offered) => typeof offered === "number" && admitted.includes(offered),
  );
  if (!hasAdmitted) throw new RequestRefusal("version-incompatible");
  const digest = payload?.packageDigest;
  // Browser build reports (including optional packageDigest) stay advisory:
  // the server enforces exchange and operation versions, never attesting
  // browser asset bytes from a client-supplied digest.
  if (
    payload?.clientKind !== "browser" &&
    typeof digest === "string" &&
    !compatibleDigests.has(digestHex(digest) ?? "")
  ) {
    throw new RequestRefusal("version-incompatible");
  }
}

function checkPeerCompatibility(
  routeName: string,
  payload: Record<string, unknown> | undefined,
  version: number,
  compatibleDigests: ReadonlySet<string>,
  admittedViewerExchangeVersions?: readonly number[],
): void {
  const versions = payload?.protocolVersions;
  if (!Array.isArray(versions)) {
    throw new RequestRefusal("version-incompatible");
  }
  if (routeName === "viewer.hello") {
    checkViewerHelloCompatibility(
      payload,
      versions,
      admittedViewerExchangeVersions ?? [version],
      compatibleDigests,
    );
    return;
  }
  if (routeName === "host.hello.v2") {
    if (!versions.includes(2)) {
      throw new RequestRefusal("version-incompatible");
    }
    return;
  }
  const digest = payload?.packageDigest;
  // Cutover host.hello v1 stays strictly restricted to one signed set.
  if (
    !versions.includes(version) ||
    (typeof digest === "string" &&
      !compatibleDigests.has(digestHex(digest) ?? ""))
  ) {
    throw new RequestRefusal("version-incompatible");
  }
}

function checkContractRequest(
  route: ContractRoute,
  message: Record<string, unknown> | undefined,
  compatibleDigests: ReadonlySet<string>,
  admittedViewerExchangeVersions?: readonly number[],
): void {
  const { contract } = route;
  if (contract.bodiless) {
    if (message !== undefined) throw new RequestRefusal("invalid-request");
    return;
  }
  const version = message?.v;
  if (!isNonNegativeInteger(version) || version < 1)
    throw new RequestRefusal("invalid-request");
  if (version !== contract.version)
    throw new RequestRefusal("version-incompatible");
  if (!contract.request?.check(message))
    throw new RequestRefusal("invalid-request");
  if (
    route.name === "host.hello" ||
    route.name === "host.hello.v2" ||
    route.name === "viewer.hello"
  ) {
    checkPeerCompatibility(
      route.name,
      object(message?.payload),
      contract.version,
      compatibleDigests,
      admittedViewerExchangeVersions,
    );
  }
}

export function selectRoute(
  candidates: readonly ListenerRoute[],
  principal: HubPrincipal,
  path: string,
  message: Record<string, unknown> | undefined,
  compatibleDigests: ReadonlySet<string>,
  tool?: string,
  admittedViewerExchangeVersions?: readonly number[],
): ListenerRoute {
  const audience = audienceFor(principal, path);
  const allowed = candidates.filter(
    (route) => route.audience === audience || route.audience === "native",
  );
  if (!allowed.length) throw new RequestRefusal("outside-scope");
  const matchingKind = allowed.filter(
    (candidate) =>
      candidate.audience === "native" ||
      (candidate.tool === tool &&
        (candidate.contract.bodiless ||
          candidate.contract.request?.kind === message?.kind)),
  );
  if (!matchingKind.length) throw new RequestRefusal("invalid-request");
  const route =
    matchingKind.find(
      (candidate) =>
        candidate.audience === "native" ||
        candidate.contract.bodiless ||
        candidate.contract.version === message?.v,
    ) ?? matchingKind[0];
  if (!route) throw new RequestRefusal("invalid-request");
  if (route.audience === "native") return route;
  checkContractRequest(
    route,
    message,
    compatibleDigests,
    admittedViewerExchangeVersions,
  );
  const { capabilities } = route.contract;
  if (
    capabilities &&
    (!("capabilities" in principal) ||
      !capabilities.some((capability) =>
        principal.capabilities.includes(capability),
      ))
  ) {
    throw new RequestRefusal("outside-scope");
  }
  return route;
}

export function parseToolCall(message: Record<string, unknown>): {
  id: string | number;
  name: string;
  message: Record<string, unknown>;
} {
  const { jsonrpc, id, method, params } = message;
  const parameters = object(params);
  const args = object(parameters?.arguments);
  if (
    jsonrpc !== "2.0" ||
    (typeof id !== "string" && !Number.isSafeInteger(id)) ||
    method !== "tools/call" ||
    Object.keys(message).length !== 4 ||
    !parameters ||
    Object.keys(parameters).length !== 2 ||
    typeof parameters.name !== "string" ||
    !args
  ) {
    throw new RequestRefusal("invalid-request");
  }
  return { id: id as string | number, name: parameters.name, message: args };
}
