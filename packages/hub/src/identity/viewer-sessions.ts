// Scope: who a request on `feed` or `auth` speaks for: a person behind the
// trusted front, a browser session, or a scoped CLI or MCP token. Each one is
// bound to this Hub instance and to the viewer's current grant.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  createRecoveredViewerDirectory,
  ownGrant,
  viewerDecisionFailure,
  visibleHosts,
} from "../adapters/viewer/recovered-directory.ts";
import { within } from "../core/viewer/access.ts";
import {
  createViewerAuthority,
  effectiveScope,
  firstEnd,
  tokenProblem,
} from "../core/viewer/authority.ts";
import {
  type BearerViewerAccess,
  type LiveViewerGrant,
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerResult,
  type ViewerSession,
} from "../core/viewer/ports.ts";
import { groupAccess } from "../core/viewer/group-access.ts";
import { createViewerTokens } from "../core/viewer/tokens.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubAuth, ViewerPrincipal } from "../server/types.ts";
import type { StoredSession } from "../storage/index.ts";
import { type ViewerProfile, viewerSubject } from "../storage/viewers.ts";
import { heldPolls } from "../viewer/limit.ts";
import { derivedKey, type IdentityContext, secretHash } from "./context.ts";
import { accepted, viewerRefusal, viewerValue } from "./refusals.ts";
import { topicMark } from "./topic-mark.ts";
import { frontPrincipal } from "./viewer-names.ts";

const SESSION_LIFETIME = 12 * 3_600_000;

/** Requests that only end sessions, so they need no current grant. */
const SIGN_OUT = new Set(["/auth/logout", "/auth/logout-all"]);

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Admit a viewer's change only under the grant it was prepared with. A grant
 * that was revoked and given again has a higher revision. */
function accessCheck(
  { hub, now }: IdentityContext,
  directory: ReturnType<typeof createRecoveredViewerDirectory>,
) {
  return (access: ViewerAccess): ViewerResult<undefined> => {
    const token =
      "tokenId" in access ? hub.findToken(String(access.tokenId)) : undefined;
    const grant = directory.currentGrant(
      access.principalId,
      token ? token.sessionHash : access.sessionHash,
    );
    if (!grant.ok) return grant;
    if (!hub.admitsViewer(access.principalId, access.grantRevision))
      return refuse("grant-changed", "The viewer grant changed meanwhile.");
    if (grant.value.expiresAtMs <= now())
      return refuse("grant-stale", "The viewer grant is no longer current.");
    // A part ends without a new revision: a group's with its session, the
    // person's own at their end date.
    if (access.parts && !within(access, { visibleHostIds: [], ...grant.value }))
      return refuse("grant-changed", "A part of the access has ended.");
    if (
      access.sessionHash !== undefined &&
      !hub.findSession(access.sessionHash)
    )
      return refuse("unauthorized", "The browser session has ended.");
    if (!("tokenId" in access)) return succeed(undefined);
    return token
      ? (tokenProblem(token, grant.value, now()) ?? succeed(undefined))
      : refuse("unauthorized", "The viewer credential is unknown.");
  };
}

function principal({ access, csrfToken, ...rest }: ViewerSession) {
  const { instanceId, principalId, capabilities } = access;
  return {
    instanceId,
    id: principalId,
    capabilities,
    ...(csrfToken ? { csrfToken } : {}),
    session: { access, ...(csrfToken ? { csrfToken } : {}), ...rest },
  } satisfies ViewerPrincipal;
}

/** What the provider verified of a person, for the session it opens. */
export interface SignedInPerson {
  readonly groups: readonly string[];
  readonly profile: ViewerProfile;
}

export async function viewerSessions(context: IdentityContext) {
  const { hub, instance, now, random, frontSecret, oidc } = context;
  const { instanceId } = instance;
  const groups =
    oidc && groupAccess(oidc.groupGrants, oidc.served, () => hub.teams());
  const { personReachesTopic } = context;
  const directory = createRecoveredViewerDirectory(hub, {
    groups,
    now,
    personReachesTopic,
    topicMark: topicMark(context),
  });
  const authority = createViewerAuthority(instanceId, directory, now);
  const csrfKey = derivedKey(context, "viewer-csrf");
  const cursorKey = await crypto.subtle.importKey(
    "raw",
    derivedKey(context, "viewer-cursor"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

  function currentGrant(
    principalId: string,
    sessionHash?: string,
  ): LiveViewerGrant {
    const grant = viewerValue(directory.currentGrant(principalId, sessionHash));
    if (grant.expiresAtMs <= now()) throw new RequestRefusal("grant-stale");
    return grant;
  }

  /** The person whose session is ending, whatever they are still given. */
  function leavingGrant(principalId: string): LiveViewerGrant {
    const viewer = hub.findViewer(principalId);
    return viewer?.status === "active"
      ? ownGrant(viewer)
      : currentGrant(principalId);
  }

  async function browser(
    grant: LiveViewerGrant,
    authenticatedAtMs: number,
    session?: StoredSession,
  ) {
    const { principalId, principalKind, grantRevision } = grant;
    const visibleHostIds = visibleHosts(hub, grant);
    const access: ViewerAccess = {
      instanceId,
      audience: "browser",
      ...(grant.workIdentities ? { workIdentities: grant.workIdentities } : {}),
      ...(grant.forgeLogin ? { forgeLogin: grant.forgeLogin } : {}),
      ...(grant.forgeLogins ? { forgeLogins: grant.forgeLogins } : {}),
      principalId,
      principalKind,
      grantRevision,
      grantExpiresAtMs: Math.min(
        firstEnd(grant),
        session?.expiresAtMs ?? Number.POSITIVE_INFINITY,
      ),
      ...(session ? { sessionHash: session.sessionHash } : {}),
      ...(await effectiveScope(grant, grant, { visibleHostIds })),
    };
    // A session's token lasts as long as the session, so the page can always
    // sign out. Every request still gets only what the current grant allows.
    const csrfToken = createHmac("sha256", csrfKey)
      .update(
        JSON.stringify(
          session
            ? ["session", session.sessionHash]
            : ["front", principalId, grantRevision],
        ),
      )
      .digest("base64url");
    return principal({ access, csrfToken, authenticatedAtMs });
  }

  const auth: Required<Pick<HubAuth, "front" | "bearer" | "session">> = {
    async front({ secret, identity }) {
      if (!frontSecret || !timingSafeEqual(digest(secret), digest(frontSecret)))
        return undefined;
      const principalId =
        identity === null ? undefined : frontPrincipal(identity);
      if (!principalId) return undefined;
      return await browser(currentGrant(principalId), now());
    },

    async bearer({ token, path }, signal) {
      const access = viewerValue(
        await authority.authorize(
          `Bearer ${token}`,
          path === "/mcp" ? "mcp" : "cli",
          signal,
        ),
      );
      return principal({ access, authenticatedAtMs: now() });
    },

    async session({ token, path }) {
      if (!hub.serving()) throw new RequestRefusal("recovery-paused");
      const session = hub.findSession(secretHash(token));
      if (!session) return undefined;
      return await browser(
        SIGN_OUT.has(path)
          ? leavingGrant(session.principalId)
          : currentGrant(session.principalId, session.sessionHash),
        session.signedInAtMs,
        session,
      );
    },
  };

  /** The same viewer, by the same proof, under the grant as it is now. */
  async function accessNow(
    access: ViewerAccess,
    signal: AbortSignal,
  ): Promise<ViewerResult<ViewerAccess>> {
    if ("tokenHash" in access)
      return await authority.renew(access as BearerViewerAccess, signal);
    const grant = directory.currentGrant(
      access.principalId,
      access.sessionHash,
    );
    if (!grant.ok) return grant;
    if (access.sessionHash === undefined)
      return succeed((await browser(grant.value, now())).session.access);
    const session = hub.findSession(access.sessionHash);
    if (!session)
      return refuse("unauthorized", "The browser session has ended.");
    const { signedInAtMs } = session;
    return succeed(
      (await browser(grant.value, signedInAtMs, session)).session.access,
    );
  }

  return {
    auth,
    directory,
    /** What the running mapping gives the provider's groups. */
    groups,
    tokens: createViewerTokens(instanceId, directory, cursorKey, now),
    verifyAccess: accessCheck(context, directory),
    accessNow,
    /** The requests that this Hub holds open, of pages and of agents. */
    polls: heldPolls(now),
    /** The secret of this instance for the cursors of the feed and the list. */
    feedKey: derivedKey(context, "viewer-feed"),

    /** Open a browser session for a person whose sign-in was just verified.
     * The provider's groups are kept with it. The person's record has reached
     * every partition before this returns. */
    async openSession(principalId: string, person?: SignedInPerson) {
      const token = random(32).toString("base64url");
      const signedInAtMs = now();
      const expiresAtMs = signedInAtMs + SESSION_LIFETIME;
      const stored = await hub.admitSession(
        {
          principalId,
          signedInAtMs,
          expiresAtMs,
          sessionHash: secretHash(token),
          ...(person ? { groups: person.groups } : {}),
        },
        random(16).toString("hex"),
        person && {
          groupAccess: !!groups?.partsOf(person.groups).length,
          profile: person.profile,
        },
      );
      if (!stored.ok) throw viewerRefusal(viewerDecisionFailure(stored));
      if (person) {
        try {
          accepted(await hub.propagateGrant(viewerSubject(principalId)));
        } catch (error) {
          // Nobody gets the token, so its session does not stay open either.
          await hub.endSessions(principalId, secretHash(token));
          throw error;
        }
        directory.announce(principalId);
      }
      return { token, expiresAtMs };
    },
  };
}

export type ViewerSessions = Awaited<ReturnType<typeof viewerSessions>>;
