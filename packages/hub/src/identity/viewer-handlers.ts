// Scope: the operations a viewer's own session serves: hello, its tokens, and
// the browser session itself (OP-VIEW-01, OP-ID-13 and OP-EXT-10).
import {
  holds,
  operatesOn,
  repositoriesWith,
  wholeFleetAccess,
} from "../core/viewer/access.ts";
import type { ApiDescribeRequest } from "@jig/protocol/api-describe";
import { apiDescription } from "@jig/protocol/api-description";
import { VIEWER_HELLO_MAX_BYTES } from "@jig/protocol/bindings/browser";
import { cli } from "@jig/protocol/bindings/cli";
import { BUILD } from "@jig/protocol/build-identity";
import type {
  HubVersionRequest,
  ViewerHelloRequest,
} from "@jig/protocol/contract";
import {
  type ViewerAccess,
  type ViewerSession,
  WORK_ACCOUNTS_MAX,
  workAccountsOf,
} from "../core/viewer/ports.ts";
import {
  type ReviewLogins,
  reviewLoginsOf,
} from "../core/viewer/review-logins.ts";
import type { TokenActor } from "../core/viewer/tokens.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type {
  HubHandler,
  HubHandlers,
  HubReply,
  HubRequest,
} from "../server/types.ts";
import { viewerHello } from "../viewer/operations.ts";
import {
  performTokenRequest,
  type TokenMessage,
} from "../viewer/token-routes.ts";
import type { IdentityContext } from "./context.ts";
import { endViewerSessions } from "./end-sessions.ts";
import { reply } from "./joins.ts";
import { viewerValue } from "./refusals.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

const TOKEN_OPERATIONS = [
  "viewer.token.issue",
  "viewer.token.refresh",
  "viewer.token.list",
  "viewer.token.revoke",
] as const;

export function sessionOf({ principal }: HubRequest): ViewerSession {
  const session = "session" in principal ? principal.session : undefined;
  if (!session) throw new RequestRefusal("unauthorized");
  return session;
}

function tokenActor({ access, authenticatedAtMs }: ViewerSession): TokenActor {
  if ("tokenHash" in access) return { bearer: access };
  const { principalId, grantRevision, sessionHash } = access;
  return {
    session: {
      principalId,
      grantRevision,
      authenticatedAtMs,
      ...(sessionHash ? { sessionHash } : {}),
    },
  };
}

function workAccounts(access: ViewerAccess, requested: boolean | undefined) {
  if (!requested) return {};
  // A grant from before workIdentities may hold more owners' logins than a
  // reply names; one with them is refused above the limit when granted.
  const workIdentities = workAccountsOf(access).slice(0, WORK_ACCOUNTS_MAX);
  return workIdentities.length ? { workIdentities } : {};
}

/** The person's login at each repository owner, for their own page. */
const reviewLogins = (access: ViewerAccess, requested: boolean | undefined) =>
  requested && access.audience === "browser" && access.principalKind === "human"
    ? { reviewLogins: reviewLoginsOf(access) }
    : {};

function helloReply<T extends { readonly reviewLogins?: ReviewLogins }>(
  context: IdentityContext,
  request: ViewerHelloRequest,
  payload: T,
) {
  const greeting = reply(context, request, "viewer.hello", payload);
  // Count the envelope too, using the same JSON and UTF-8 as the HTTP reply.
  if (
    payload.reviewLogins === undefined ||
    Buffer.byteLength(JSON.stringify(greeting.message), "utf8") <=
      VIEWER_HELLO_MAX_BYTES
  )
    return greeting;
  const { reviewLogins: _logins, ...withoutLogins } = payload;
  return {
    ...greeting,
    message: { ...greeting.message, payload: withoutLogins },
  };
}

/** Where the viewer may act, unless that is wherever they may read. Only the
 * parts of an access can differ in it. */
function operateRepositories(access: ViewerAccess) {
  const reads = repositoriesWith(access, "work.read");
  const acts = reads.filter((repoId) => operatesOn(access, repoId));
  return acts.length < reads.length && holds(access, "work.operate")
    ? { operateRepositories: acts }
    : {};
}

export function viewerHandlers(
  context: IdentityContext,
  viewers: ViewerSessions,
): Required<Pick<HubHandlers, "feed" | "auth">> {
  const { instance, now, githubPickupLabel } = context;
  const { tokens } = viewers;

  const serveHello: HubHandler = (request) => {
    const { access, csrfToken } = sessionOf(request);
    const message = request.message as ViewerHelloRequest;
    const { scopeDigest, grantRevision, grantExpiresAtMs } = access;
    return helloReply(context, message, {
      ...viewerValue(viewerHello(message, access)),
      scopeDigest,
      grantRevision,
      grantExpiresAtMs,
      manifestDigest: `sha256:${instance.manifestDigest}`,
      serverTimeMs: now(),
      ...(csrfToken ? { csrfToken } : {}),
      ...workAccounts(access, request.workIdentity),
      // The repositories this viewer may see, for a page that shows its
      // active work or a command line that asks where it can start work.
      ...(request.activeWork &&
      (access.audience === "browser" || access.audience === "cli")
        ? { repositories: repositoriesWith(access, "work.read") }
        : {}),
      ...(request.operateRepositories && access.audience === "browser"
        ? operateRepositories(access)
        : {}),
      ...reviewLogins(access, request.reviewLogins),
      ...(githubPickupLabel &&
      access.audience === "browser" &&
      access.principalKind === "human" &&
      access.capabilities.includes("work.operate")
        ? { githubPickupLabel }
        : {}),
      // Only a reader of the whole fleet's day may ask for its items.
      ...(wholeFleetAccess(access)
        ? { workFilters: ["endedOn" as const] }
        : {}),
    });
  };

  const serveDescription: HubHandler = ({ message }) =>
    reply(context, message as ApiDescribeRequest, "api.describe", {
      description: apiDescription,
    });

  // Only here, to somebody signed in: what the build wrote into this program.
  const serveVersion: HubHandler = ({ message }) =>
    reply(context, message as HubVersionRequest, "hub.version", {
      version: BUILD.version,
      commit: BUILD.commit,
      uncommittedChanges: BUILD.changed,
    });

  const serveToken: HubHandler = async (request) => {
    const message = request.message as TokenMessage;
    const payload = viewerValue(
      await performTokenRequest(
        tokens,
        tokenActor(sessionOf(request)),
        message,
        request.signal,
      ),
    );
    const kind = cli.routes[message.kind]?.replies[0]?.kind ?? "";
    return reply(context, message, kind, payload);
  };

  async function endSessions(
    { access }: ViewerSession,
    all: boolean,
  ): Promise<HubReply> {
    const { principalId, sessionHash } = access;
    if (!sessionHash) throw new RequestRefusal("unauthorized");
    const session = { principalId, sessionHash };
    await endViewerSessions(context, viewers, session, all);
    return { status: 200, message: { signedOut: true }, clearSession: true };
  }

  const serveSession: HubHandler = async (request) => {
    const session = sessionOf(request);
    if (request.path !== "/auth/me")
      return await endSessions(session, request.path === "/auth/logout-all");
    const { access, csrfToken } = session;
    return {
      status: 200,
      message: {
        instanceId: access.instanceId,
        principalId: access.principalId,
        capabilities: access.capabilities,
        scopeDigest: access.scopeDigest,
        grantRevision: access.grantRevision,
        grantExpiresAtMs: access.grantExpiresAtMs,
        serverTimeMs: now(),
        csrfToken,
      },
    };
  };

  const feed = {
    "viewer.hello": serveHello,
    "hub.version": serveVersion,
    ...Object.fromEntries(
      TOKEN_OPERATIONS.map((operation) => [operation, serveToken]),
    ),
  };
  return {
    feed: { ...feed, "api.describe": serveDescription },
    auth: { ...feed, "auth.session.manage": serveSession },
  };
}
