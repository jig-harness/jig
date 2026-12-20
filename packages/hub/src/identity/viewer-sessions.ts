// Scope: who a request on `feed` or `auth` speaks for: a person behind the
// trusted front, a browser session, or a scoped CLI or MCP token. Each one is
// bound to this Hub instance and to the viewer's current grant.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  createRecoveredViewerDirectory,
  viewerDecisionFailure,
  visibleHosts,
} from "../adapters/viewer/recovered-directory.ts";
import {
  createViewerAuthority,
  effectiveScope,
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
import { createViewerTokens } from "../core/viewer/tokens.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubAuth, ViewerPrincipal } from "../server/types.ts";
import type { StoredSession } from "../storage/index.ts";
import { derivedKey, type IdentityContext, secretHash } from "./context.ts";
import { viewerRefusal, viewerValue } from "./refusals.ts";
import { frontPrincipal } from "./viewer-names.ts";

const SESSION_LIFETIME = 12 * 3_600_000;

/** Requests that only end sessions, so they need no current grant. */
const SIGN_OUT = new Set(["/auth/logout", "/auth/logout-all"]);

const digest = (value: string) => createHash("sha256").update(value).digest();

export function viewerBindingId(
  access: Pick<ViewerAccess, "principalId" | "sessionHash"> & {
    readonly tokenId?: string;
  },
): string {
  if (access.sessionHash !== undefined) return `session:${access.sessionHash}`;
  if (access.tokenId !== undefined) return `token:${access.tokenId}`;
  return `front:${access.principalId}`;
}

/** Admit a viewer's change only under the grant it was prepared with. A grant
 * that was revoked and given again has a higher revision. Also verifies that
 * any negotiated exchange version bound to this session has not been withdrawn. */
function accessCheck(
  { hub, now }: IdentityContext,
  directory: ReturnType<typeof createRecoveredViewerDirectory>,
) {
  return (access: ViewerAccess): ViewerResult<undefined> => {
    const grant = directory.currentGrant(access.principalId);
    if (!grant.ok) return grant;
    if (!hub.admitsViewer(access.principalId, access.grantRevision))
      return refuse("grant-changed", "The viewer grant changed meanwhile.");
    if (
      access.sessionHash !== undefined &&
      !hub.findSession(access.sessionHash)
    )
      return refuse("unauthorized", "The browser session has ended.");
    const tokenId = "tokenId" in access ? String(access.tokenId) : undefined;
    const bindingId =
      access.sessionBindingId ??
      viewerBindingId({
        principalId: access.principalId,
        ...(access.sessionHash !== undefined
          ? { sessionHash: access.sessionHash }
          : {}),
        ...(tokenId !== undefined ? { tokenId } : {}),
      });
    const binding = hub.checkViewerExchangeBinding({
      bindingId,
      principalId: access.principalId,
      grantRevision: access.grantRevision,
    });
    if (!binding.ok) return refuse(binding.code, binding.reason);
    if (tokenId === undefined) return succeed(undefined);
    const token = hub.findToken(tokenId);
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

export async function viewerSessions(context: IdentityContext) {
  const { hub, instance, now, random, frontSecret } = context;
  const { instanceId } = instance;
  const directory = createRecoveredViewerDirectory(hub);
  const authority = createViewerAuthority(instanceId, directory, now);
  const csrfKey = derivedKey(context, "viewer-csrf");
  const cursorKey = await crypto.subtle.importKey(
    "raw",
    derivedKey(context, "viewer-cursor"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

  function currentGrant(principalId: string, path?: string): LiveViewerGrant {
    const grant = viewerValue(directory.currentGrant(principalId));
    if (grant.expiresAtMs <= now() && !SIGN_OUT.has(path ?? ""))
      throw new RequestRefusal("grant-stale");
    return grant;
  }

  function withBinding(access: ViewerAccess): ViewerAccess {
    const tokenId = "tokenId" in access ? String(access.tokenId) : undefined;
    const sessionBindingId = viewerBindingId({
      principalId: access.principalId,
      ...(access.sessionHash !== undefined
        ? { sessionHash: access.sessionHash }
        : {}),
      ...(tokenId !== undefined ? { tokenId } : {}),
    });
    const stored = hub.findViewerExchangeBinding(sessionBindingId);
    const exchangeVersion =
      stored && stored.invalidatedAtMs === null
        ? stored.exchangeVersion
        : (hub.admittedViewerExchangeVersions()[0] ?? 1);
    return {
      ...access,
      sessionBindingId,
      exchangeVersion,
    };
  }

  async function browser(
    grant: LiveViewerGrant,
    authenticatedAtMs: number,
    session?: StoredSession,
  ) {
    const { principalId, principalKind, grantRevision } = grant;
    const visibleHostIds = visibleHosts(hub, grant);
    const access: ViewerAccess = withBinding({
      instanceId,
      audience: "browser",
      ...(grant.forgeLogin ? { forgeLogin: grant.forgeLogin } : {}),
      principalId,
      principalKind,
      grantRevision,
      grantExpiresAtMs: Math.min(
        grant.expiresAtMs,
        session?.expiresAtMs ?? grant.expiresAtMs,
      ),
      ...(session ? { sessionHash: session.sessionHash } : {}),
      ...(await effectiveScope(grant, grant, { teamIds: [], visibleHostIds })),
    });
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
      const access = withBinding(
        viewerValue(
          await authority.authorize(
            `Bearer ${token}`,
            path === "/mcp" ? "mcp" : "cli",
            signal,
          ),
        ),
      );
      return principal({ access, authenticatedAtMs: now() });
    },

    async session({ token, path }) {
      if (!hub.serving()) throw new RequestRefusal("recovery-paused");
      const session = hub.findSession(secretHash(token));
      if (!session) return undefined;
      return await browser(
        currentGrant(session.principalId, path),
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
    if ("tokenHash" in access) {
      const renewed = await authority.renew(
        access as BearerViewerAccess,
        signal,
      );
      return renewed.ok ? succeed(withBinding(renewed.value)) : renewed;
    }
    const grant = directory.currentGrant(access.principalId);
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
    tokens: createViewerTokens(instanceId, directory, cursorKey, now),
    verifyAccess: accessCheck(context, directory),
    accessNow,
    /** The secret of this instance for the cursors of the feed and the list. */
    feedKey: derivedKey(context, "viewer-feed"),

    /** Open a browser session for a person whose sign-in was just verified. */
    async openSession(principalId: string) {
      const token = random(32).toString("base64url");
      const signedInAtMs = now();
      const expiresAtMs = signedInAtMs + SESSION_LIFETIME;
      const stored = await hub.admitSession(
        {
          principalId,
          signedInAtMs,
          expiresAtMs,
          sessionHash: secretHash(token),
        },
        random(16).toString("hex"),
      );
      if (!stored.ok) throw viewerRefusal(viewerDecisionFailure(stored));
      return { token, expiresAtMs };
    },
  };
}

export type ViewerSessions = Awaited<ReturnType<typeof viewerSessions>>;
