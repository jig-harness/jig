import type { WorkIdentities } from "../core/viewer/ports.ts";
// Scope: what an administrator does about viewers on the server itself
// (OP-ID-09 and OP-ID-13): grant one its scope, issue it a token, and revoke a
// viewer or one token. A revocation is reported only once every partition has
// applied it.
import type { ViewerCapability } from "@jig/protocol/contract";
import type { FleetScope, TokenClass } from "../core/viewer/ports.ts";
import { shownTerms } from "../core/viewer/tokens.ts";
import { unnamedCapabilities } from "../core/viewer/token-rights.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { StoredViewer } from "../storage/index.ts";
import { viewerSubject } from "../storage/viewers.ts";
import type { IdentityContext } from "./context.ts";
import { accepted, viewerValue } from "./refusals.ts";
import { isOidcPrincipal, namedViewer, viewerName } from "./viewer-names.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

const ADMISSION_MS = 5_000;

const view = ({ version: _version, ...viewer }: StoredViewer) => ({
  viewer: viewerName(viewer.principalId),
  ...viewer,
});

export function viewerAdministration(
  {
    hub,
    now,
    random,
    oidc,
    onViewerRevoked,
    onViewerGrantNarrowed,
  }: IdentityContext,
  { directory, tokens }: ViewerSessions,
) {
  function known(name: string) {
    const viewer = namedViewer(name, oidc?.issuer);
    if (!viewer) throw new RequestRefusal("invalid-request");
    return viewer;
  }

  /** Wake held reads first, then carry the grant to every partition. */
  async function confirm(principalId: string) {
    directory.announce(principalId);
    accepted(await hub.propagateGrant(viewerSubject(principalId)));
  }

  return {
    /** Who began an export, when, with which token and of what. */
    exports: () => hub.exports(),
    viewers: () =>
      hub.viewers().map((viewer) => ({
        ...view(viewer),
        ...(isOidcPrincipal(viewer.principalId)
          ? hub.viewerProfile(viewer.principalId)
          : {}),
        tokens: hub.tokensOf(viewer.principalId, now()).map((token) => ({
          tokenId: token.tokenId,
          tokenClass: token.tokenClass,
          label: token.label,
          capabilities: token.capabilities,
          repositories: token.repositories,
          expiresAtMs: token.expiresAtMs,
          forAgent: shownTerms(token),
        })),
      })),

    /** Grant a viewer these terms and no others. For a person of the company's
     * provider they may be none: that only lifts a revocation, and leaves what
     * their groups give. */
    async allowViewer(request: {
      readonly viewer: string;
      readonly forgeLogin?: string;
      readonly workIdentities?: WorkIdentities;
      readonly forgeLogins?: Readonly<Record<string, string>>;
      readonly capabilities: readonly ViewerCapability[];
      readonly repositories: readonly string[];
      readonly fleetScope: Extract<FleetScope, "none" | "all">;
      readonly lifetimeMs: number;
      readonly actor: string;
    }) {
      const { viewer: name, lifetimeMs, actor, ...scope } = request;
      const named = known(name);
      if (!scope.capabilities.length && !isOidcPrincipal(named.principalId))
        throw new RequestRefusal("invalid-request");
      const { viewer } = accepted(
        await hub.grantViewer(
          { ...named, ...scope, expiresAtMs: now() + lifetimeMs },
          actor,
        ),
      );
      await confirm(named.principalId);
      // Without a repository of their own, a member of a mapped group may still
      // have devices for the repositories the group gives.
      if (viewer.signInEndsAtMs === undefined)
        await onViewerGrantNarrowed?.(named.principalId, scope.repositories);
      return view(viewer);
    },

    async revokeViewer({
      viewer: name,
      actor,
    }: Record<"viewer" | "actor", string>) {
      const { principalId } = known(name);
      const { changed, viewer } = accepted(
        await hub.revokeViewer(principalId, actor),
      );
      await confirm(principalId);
      onViewerRevoked?.(principalId);
      return { ...view(viewer), alreadyRevoked: !changed };
    },

    /** The one way a service gets a token, and a person's without a browser. */
    async issueToken(request: {
      readonly viewer: string;
      readonly tokenClass: TokenClass;
      readonly label: string;
      readonly lifetimeMs: number;
      /** Exactly these. Left out, all that may go into a token unnamed. */
      readonly capabilities?: readonly ViewerCapability[] | undefined;
      readonly repositories?: readonly string[] | undefined;
    }) {
      const { principalId } = known(request.viewer);
      const grant = viewerValue(directory.currentGrant(principalId));
      return viewerValue(
        await tokens.issue(
          { administratorFor: principalId },
          {
            idempotencyKey: random(16).toString("hex"),
            tokenClass: request.tokenClass,
            label: request.label,
            ttlMs: request.lifetimeMs,
            capabilities: [
              ...(request.capabilities ?? unnamedCapabilities(grant)),
            ],
            ...(request.repositories
              ? { repositories: [...request.repositories] }
              : {}),
          },
          AbortSignal.timeout(ADMISSION_MS),
        ),
      );
    },

    /** End one token, whatever the viewer's grant says now, those it replaced
     * and those that a refresh made from it. */
    async revokeToken({ tokenId }: { readonly tokenId: string }) {
      const token = hub.findToken(tokenId);
      if (!token) throw new RequestRefusal("not-found");
      const { principalId } = token;
      if (token.revokedAtMs !== null)
        return {
          tokenId,
          revokedAtMs: token.revokedAtMs,
          alreadyRevoked: true,
        };
      const revokedAtMs = now();
      accepted(await hub.revokeToken(principalId, tokenId, revokedAtMs));
      directory.announce(principalId);
      return { tokenId, revokedAtMs, alreadyRevoked: false };
    },
  };
}
