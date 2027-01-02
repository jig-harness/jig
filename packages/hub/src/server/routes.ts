import { API_DESCRIBE_PATH } from "@jig/protocol/api-describe";
import { browser } from "@jig/protocol/bindings/browser";
import { cli, TEAM_BODY_BYTES } from "@jig/protocol/bindings/cli";
import { host } from "@jig/protocol/bindings/host";
import { integration } from "@jig/protocol/bindings/integration";
import {
  type AudienceBinding,
  mcp,
  type RouteBinding,
} from "@jig/protocol/bindings/mcp";
import {
  HELLO_V2_PATH,
  isHelloV2Reply,
  isHelloV2Request,
  isSwitchReply,
  isSwitchRequest,
  SWITCH_PATH,
} from "@jig/protocol/rolling-upgrade-host";
import {
  isJiraFactsReply,
  isJiraFactsRequest,
  isJiraStopReply,
  isJiraStopRequest,
  JIRA_FACTS_PATH,
  JIRA_STOP_PATH,
} from "@jig/protocol/jira-claim";
import {
  isSentTextReply,
  isSentTextRequest,
  SENT_TEXT_PATH,
} from "@jig/protocol/sent-text";
import { EXPORT_PAGE_PATH, EXPORT_START_PATH } from "@jig/protocol/hub-export";
import {
  HEALTH_STALL_PATH,
  HEALTH_STALL_ROUTE,
} from "@jig/protocol/health-stall";
import { HEALTH_CACHING_ROUTE } from "@jig/protocol/cache-use";
import {
  INBOX_POST_PATH,
  MAX_INBOX_POST_BYTES,
} from "@jig/protocol/inbox-post";
import { WORK_DIFF_ROUTE } from "@jig/protocol/work-diff";
import { WRITE_ROUTES } from "@jig/protocol/write-check";
import { ROLLOUT_STATUS_ROUTE } from "@jig/protocol/rolling-upgrade-viewer";
import {
  BESIDE_ROUTES,
  isAgentCall,
  TOKEN_ONLY_ROUTES,
  tokenMay,
} from "@jig/protocol/token-calls";
import {
  TEAMS_HISTORY_PATH,
  TEAMS_LIST_PATH,
  TEAMS_PATH,
  TEAMS_REMOVE_PATH,
} from "@jig/protocol/teams";
import {
  AGENT_TOKEN_NEEDED,
  DECISION_ASK_PATH,
  MAX_ASK_BYTES,
  MAX_TOPIC_WRITE_BYTES,
  TASK_WRITE_PATH,
  TOPIC_READ_PATH,
  TOPIC_WAIT_PATH,
  TOPIC_WRITE_PATH,
} from "@jig/protocol/topic-calls";
import { TOPIC_OWN_PATH, TOPIC_OWN_ROUTE } from "@jig/protocol/topic-own";
import {
  DECISION_ANSWER_PATH,
  DECISION_LATER_PATH,
  DECISION_LIST_PATH,
  DECISION_ROUTES,
  DECISION_TELL_PATH,
  MAX_TELL_BYTES,
} from "@jig/protocol/decision-calls";
import {
  TASK_DONE_PATH,
  TASK_LIST_PATH,
  TASK_ROUTES,
  TASK_TELL_PATH,
} from "@jig/protocol/task-calls";
import {
  TOPIC_ARCHIVE_PATH,
  TOPIC_LIST_PATH,
  TOPIC_PAGE_PATH,
  TOPIC_PAGE_ROUTES,
  TOPIC_QUESTION_PATH,
} from "@jig/protocol/topic-page";
import { PUSH_ROUTES } from "@jig/protocol/web-push";
import {
  MAX_WORKING_SET_BYTES,
  WORKING_SET_PATH,
  WORKING_SET_ROUTE,
} from "@jig/protocol/working-set";
import { RequestRefusal } from "./refusal.ts";
import { digestHex, isNonNegativeInteger } from "./startup.ts";
import { JIRA_CALLBACK_PATH } from "./jira-callback-path.ts";
import type { HubListener, HubPrincipal, WebhookSource } from "./types.ts";
import { WEBHOOK_SOURCES } from "./webhook-events.ts";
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

/** What a host says beside the frozen contract: in a rolling upgrade, of the
 * text of a write, and of the claim of a Jira issue. An installation that never uses them is not concerned. */
const HOST_ROUTES = [
  {
    name: "host.hello.v2",
    path: HELLO_V2_PATH,
    kind: "host.hello",
    version: 2,
    isRequest: isHelloV2Request,
    isReply: isHelloV2Reply,
  },
  {
    name: "rollout.switch",
    path: SWITCH_PATH,
    kind: "rollout.switch",
    version: 1,
    isRequest: isSwitchRequest,
    isReply: isSwitchReply,
  },
  {
    name: "effect.sent-text",
    path: SENT_TEXT_PATH,
    kind: "effect.sent-text",
    version: 1,
    isRequest: isSentTextRequest,
    isReply: isSentTextReply,
  },
  {
    name: "jira-claim.facts",
    path: JIRA_FACTS_PATH,
    kind: "jira-claim.facts",
    version: 1,
    isRequest: isJiraFactsRequest,
    isReply: isJiraFactsReply,
  },
  {
    name: "jira-claim.stop",
    path: JIRA_STOP_PATH,
    kind: "jira-claim.stop",
    version: 1,
    isRequest: isJiraStopRequest,
    isReply: isJiraStopReply,
  },
] as const;

function mountHostRoutes(table: ListenerRoutes): void {
  for (const { name, path, kind, version, ...route } of HOST_ROUTES)
    addRoute(table, path, "POST", {
      audience: "host",
      name,
      contract: {
        name,
        opIds: [],
        endpoints: [
          {
            method: "POST",
            path,
            listener: "host",
            direction: "client-to-hub",
          },
        ],
        version,
        idempotencyClass: "state-idempotent",
        request: { kind, check: route.isRequest },
        replies: [{ kind, check: route.isReply }],
        deliveries: [],
      },
    });
}

/** The only viewer routes served without a session. */
const SIGN_IN_ROUTES = new Map([
  ["/auth/login", "auth.login.start"],
  ["/auth/callback", "auth.login.callback"],
]);

export const JIRA_CALLBACK_ROUTE = "jira.consent.callback";

/** The routes whose query the Hub reads, beside those of the hosts. */
export const readsQuery = (listener: HubListener, path: string): boolean =>
  isSignInRoute(listener, path) ||
  (listener === "feed" && path === JIRA_CALLBACK_PATH);

export const isSignInRoute = (listener: HubListener, path: string): boolean =>
  listener === "auth" && SIGN_IN_ROUTES.has(path);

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
  mountHostRoutes(tables.host);
  mountBinding(tables, "browser", {
    name: "rollout",
    routes: { [ROLLOUT_STATUS_ROUTE.name]: ROLLOUT_STATUS_ROUTE },
  });
  mountBinding(tables, "browser", {
    name: "work-diff",
    routes: { [WORK_DIFF_ROUTE.name]: WORK_DIFF_ROUTE },
  });
  mountBinding(tables, "browser", {
    name: "write-check",
    routes: WRITE_ROUTES,
  });
  mountBinding(tables, "browser", {
    name: "health-stall",
    routes: { [HEALTH_STALL_ROUTE.name]: HEALTH_STALL_ROUTE },
  });
  mountBinding(tables, "browser", {
    name: "health-caching",
    routes: { [HEALTH_CACHING_ROUTE.name]: HEALTH_CACHING_ROUTE },
  });
  for (const audience of ["browser", "cli"] as const) {
    mountBinding(tables, audience, { name: "beside", routes: BESIDE_ROUTES });
  }
  mountBinding(tables, "cli", { name: "token", routes: TOKEN_ONLY_ROUTES });
  // An answer is a person's: no token, host or tool has a binding with it.
  mountBinding(tables, "browser", {
    name: "decisions",
    routes: DECISION_ROUTES,
  });
  // So is the word that a task is done.
  mountBinding(tables, "browser", { name: "tasks", routes: TASK_ROUTES });
  mountBinding(tables, "browser", {
    name: "topic-pages",
    routes: TOPIC_PAGE_ROUTES,
  });
  mountBinding(tables, "browser", {
    name: "own-topics",
    routes: { [TOPIC_OWN_ROUTE.name]: TOPIC_OWN_ROUTE },
  });
  mountBinding(tables, "browser", {
    name: "push",
    routes: PUSH_ROUTES,
  });
  mountBinding(tables, "browser", {
    name: "working-set",
    routes: { [WORKING_SET_ROUTE.name]: WORKING_SET_ROUTE },
  });
  for (const source of WEBHOOK_SOURCES) {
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
  for (const [path, name] of SIGN_IN_ROUTES)
    addRoute(tables.auth, path, "GET", { audience: "native", name });
  addRoute(tables.feed, JIRA_CALLBACK_PATH, "GET", {
    audience: "native",
    name: JIRA_CALLBACK_ROUTE,
  });
  return tables;
}

const TABLES = routeTables();

/** Every route of a listener, for a check that has to reach them all. */
export const mountedRoutes = (
  listener: HubListener,
): { path: string; method: string; route: ListenerRoute }[] =>
  [...TABLES[listener]].flatMap(([path, methods]) =>
    [...methods].flatMap(([method, routes]) =>
      routes.map((route) => ({ path, method, route })),
    ),
  );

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
  if (
    listener === "auth" ||
    path.startsWith("/feed/tokens/") ||
    path.startsWith("/feed/push/")
  )
    return true;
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

const WRITE_PATHS: ReadonlySet<string> = new Set(
  Object.values(WRITE_ROUTES).flatMap(({ endpoints }) =>
    endpoints.map(({ path }) => path),
  ),
);

/** What a host says in a few fields. */
const SHORT_HOST_PATHS: ReadonlySet<string> = new Set([
  SENT_TEXT_PATH,
  JIRA_FACTS_PATH,
  JIRA_STOP_PATH,
  "/v1/ack",
  "/v1/work/decline",
  "/v1/join-redeem",
]);

/** What takes a name or two, a revision and a key. */
const SMALL_PATHS: ReadonlySet<string> = new Set([
  TEAMS_HISTORY_PATH,
  TEAMS_LIST_PATH,
  TEAMS_REMOVE_PATH,
  API_DESCRIBE_PATH,
  HEALTH_STALL_PATH,
  TOPIC_READ_PATH,
  TOPIC_WAIT_PATH,
  TOPIC_OWN_PATH,
  TOPIC_LIST_PATH,
  TOPIC_PAGE_PATH,
  TOPIC_QUESTION_PATH,
  TOPIC_ARCHIVE_PATH,
  TASK_LIST_PATH,
  TASK_DONE_PATH,
  "/feed/version",
  "/feed/merge/withdraw",
  "/feed/work/dispatch",
  "/v1/epoch",
  "/v1/join-status",
]);

const SHORT_FEED_PATHS: ReadonlySet<string> = new Set([
  "/feed/merge/wish",
  "/feed/work/publication/decide",
  "/feed/work/answer",
  "/feed/push/config",
  "/feed/push/subscribe",
  "/feed/push/unsubscribe",
  EXPORT_PAGE_PATH,
  EXPORT_START_PATH,
  DECISION_LIST_PATH,
  DECISION_ANSWER_PATH,
  DECISION_LATER_PATH,
]);

export function bodyLimit(listener: HubListener, path: string): number {
  if (listener === "webhooks") return 25 * 1024 * 1024;
  if (WRITE_PATHS.has(path) || SHORT_FEED_PATHS.has(path)) return 8 * 1024;
  if (SHORT_HOST_PATHS.has(path)) return 16 * 1024;
  if (SMALL_PATHS.has(path)) return 4 * 1024;
  switch (path) {
    case INBOX_POST_PATH:
      return MAX_INBOX_POST_BYTES;
    case WORKING_SET_PATH:
      return MAX_WORKING_SET_BYTES;
    case DECISION_ASK_PATH:
      return MAX_ASK_BYTES;
    case TASK_WRITE_PATH:
      return MAX_ASK_BYTES;
    case TASK_TELL_PATH:
    case DECISION_TELL_PATH:
      return MAX_TELL_BYTES;
    case TOPIC_WRITE_PATH:
      return MAX_TOPIC_WRITE_BYTES;
    case TEAMS_PATH:
      return TEAM_BODY_BYTES;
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

function checkPeerCompatibility(
  payload: Record<string, unknown> | undefined,
  version: number,
  compatibleDigests: ReadonlySet<string>,
): void {
  const digest = payload?.packageDigest;
  const versions = payload?.protocolVersions;
  if (
    !Array.isArray(versions) ||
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
  if (route.name === "host.hello" || route.name === "viewer.hello") {
    checkPeerCompatibility(
      object(message?.payload),
      contract.version,
      compatibleDigests,
    );
  }
}

/** Whether the caller's token is one that a person made for an agent. */
function isForAgent(principal: HubPrincipal): boolean {
  const access = "session" in principal && principal.session?.access;
  return !!access && "forAgent" in access && access.forAgent;
}

export function selectRoute(
  candidates: readonly ListenerRoute[],
  principal: HubPrincipal,
  path: string,
  message: Record<string, unknown> | undefined,
  compatibleDigests: ReadonlySet<string>,
  tool?: string,
): ListenerRoute {
  const audience = audienceFor(principal, path);
  const allowed = candidates.filter(
    (route) => route.audience === audience || route.audience === "native",
  );
  if (!allowed.length) throw new RequestRefusal("outside-scope");
  const asked = allowed.filter(
    (candidate) =>
      candidate.audience === "native" ||
      (candidate.tool === tool &&
        (candidate.contract.bodiless ||
          candidate.contract.request?.kind === message?.kind)),
  );
  // One path can carry two versions of a message.
  const route =
    asked.find(
      (candidate) =>
        candidate.audience !== "native" &&
        candidate.contract.version === message?.v,
    ) ?? asked[0];
  if (!route) throw new RequestRefusal("invalid-request");
  if (route.audience === "native") return route;
  checkContractRequest(route, message, compatibleDigests);
  if (
    principal.kind === "bearer" &&
    !tokenMay(route.contract, principal.capabilities, isForAgent(principal))
  )
    throw new RequestRefusal(
      "outside-scope",
      undefined,
      undefined,
      isAgentCall(route.contract) ? AGENT_TOKEN_NEEDED : undefined,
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
