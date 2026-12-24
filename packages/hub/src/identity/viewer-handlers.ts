// Scope: the operations a viewer's own session serves: hello, its tokens, and
// the browser session itself (OP-VIEW-01, OP-ID-13 and OP-EXT-10).
import { cli } from "@jig/protocol/bindings/cli";
import type { ViewerHelloRequest } from "@jig/protocol/contract";
import { viewerDecisionFailure } from "../adapters/viewer/recovered-directory.ts";
import {
  type ViewerAccess,
  type ViewerSession,
  WORK_ACCOUNTS_MAX,
  workAccountsOf,
} from "../core/viewer/ports.ts";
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
import { reply } from "./joins.ts";
import { viewerRefusal, viewerValue } from "./refusals.ts";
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

export function viewerHandlers(
  context: IdentityContext,
  { tokens }: ViewerSessions,
): Required<Pick<HubHandlers, "feed" | "auth">> {
  const { hub, instance, now, githubPickupLabel } = context;

  const serveHello: HubHandler = (request) => {
    const { access, csrfToken } = sessionOf(request);
    const message = request.message as ViewerHelloRequest;
    const { scopeDigest, grantRevision, grantExpiresAtMs } = access;
    return reply(context, message, "viewer.hello", {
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
        ? { repositories: access.repositories }
        : {}),
      ...(githubPickupLabel &&
      access.audience === "browser" &&
      access.principalKind === "human" &&
      access.capabilities.includes("work.operate")
        ? { githubPickupLabel }
        : {}),
      // Only a reader of the whole fleet's day may ask for its items.
      ...(access.fleetScope === "all" &&
      (access.capabilities.includes("health.read") ||
        access.capabilities.includes("fleet.read"))
        ? { workFilters: ["endedOn" as const] }
        : {}),
    });
  };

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
    const { sessionHash } = access;
    if (!sessionHash) throw new RequestRefusal("unauthorized");
    const ended = await hub.endSessions(access.principalId, sessionHash, all);
    if (!ended.ok) throw viewerRefusal(viewerDecisionFailure(ended));
    context.onSessionsEnded?.(access.principalId, sessionHash, all);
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
    ...Object.fromEntries(
      TOKEN_OPERATIONS.map((operation) => [operation, serveToken]),
    ),
  };
  return { feed, auth: { ...feed, "auth.session.manage": serveSession } };
}
