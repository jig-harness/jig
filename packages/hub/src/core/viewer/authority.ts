import type { ViewerCapability } from "@jig/protocol/contract";
import { holds, joined, within } from "./access.ts";
import {
  type BearerViewerAccess,
  type GrantPart,
  type LiveViewerGrant,
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerAudience,
  type ViewerResult,
  type ViewerTokenDirectory,
  type ViewerTokenRecord,
} from "./ports.ts";
import { uniqueSorted } from "./sorted.ts";
import { serviceMayHold, tokenMayHold } from "./token-rights.ts";

const TOKEN = /^[A-Za-z0-9_-]{1,4096}$/;
const encoder = new TextEncoder();

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export async function sha256(value: string): Promise<string> {
  return `sha256:${hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))))}`;
}

function tokenCredential(authorization: string | null): string | undefined {
  const raw = /^Bearer ([A-Za-z0-9_-]{1,4096})$/i.exec(
    authorization ?? "",
  )?.[1];
  return raw && TOKEN.test(raw) ? raw : undefined;
}

export const intersect = <T extends string>(
  left: readonly T[],
  right: readonly T[],
): T[] => uniqueSorted(left.filter((value) => right.includes(value)));

/** Whether the grant is still the one something was asked under at
 * `askedRevision`: since then at most its end date moved. */
export const unchangedSince = (
  {
    grantRevision,
    unchangedSince: since = grantRevision,
  }: Pick<LiveViewerGrant, "grantRevision" | "unchangedSince">,
  askedRevision: number,
) => since <= askedRevision && askedRevision <= grantRevision;

export function tokenProblem(
  token: ViewerTokenRecord,
  grant: LiveViewerGrant,
  now: number,
) {
  if (
    token.revokedAtMs !== null ||
    token.expiresAtMs <= now ||
    (token.rotation !== undefined &&
      (token.rotation.graceEndsAtMs <= now ||
        !unchangedSince(grant, token.rotation.grantRevision)))
  )
    return refuse(
      "token-revoked",
      "The viewer token has expired or been revoked.",
    );
  if (grant.expiresAtMs <= now || grant.grantRevision < token.grantRevision)
    return refuse("grant-stale", "The viewer grant is no longer current.");
  if (
    grant.principalId !== token.principalId ||
    (grant.principalKind === "service") !==
      (token.tokenClass === "service-read")
  )
    return refuse(
      "unauthorized",
      "The credential does not identify this viewer.",
    );
  return undefined;
}

const readsHosts = (capabilities: readonly ViewerCapability[]) =>
  capabilities.includes("health.read") || capabilities.includes("fleet.read");

/** Each part cut to the scope asked for. A part's hosts come only with its own
 * capabilities. */
function heldParts(
  parts: readonly GrantPart[],
  asked: Pick<LiveViewerGrant, "repositories" | "capabilities">,
) {
  return parts.flatMap(({ expiresAtMs: _end, teamIds, ...part }) => {
    const capabilities = intersect(asked.capabilities, part.capabilities);
    if (!capabilities.length) return [];
    const hosts = readsHosts(capabilities) && part.fleetScope !== "none";
    return [
      {
        ...part,
        capabilities,
        repositories: intersect(asked.repositories, part.repositories),
        fleetScope: hosts ? part.fleetScope : ("none" as const),
        visibleHostIds: hosts ? uniqueSorted(part.visibleHostIds) : [],
        ...(hosts && teamIds ? { teamIds } : {}),
      },
    ];
  });
}

/** When the first part of what a request stands on ends. What is served on it
 * is asked for again then, under what is left. */
export const firstEnd = ({ parts, expiresAtMs }: LiveViewerGrant): number =>
  parts ? Math.min(...parts.map((part) => part.expiresAtMs)) : expiresAtMs;

/** What the viewer may see and do now: the scope asked for, within the grant. */
export async function effectiveScope(
  grant: LiveViewerGrant,
  asked: Pick<LiveViewerGrant, "repositories" | "capabilities">,
  { visibleHostIds: hostIds }: Pick<ViewerAccess, "visibleHostIds">,
): Promise<
  Pick<
    ViewerAccess,
    | "scopeDigest"
    | "repositories"
    | "capabilities"
    | "fleetScope"
    | "teamIds"
    | "visibleHostIds"
    | "parts"
  >
> {
  if (grant.parts) {
    const parts = heldParts(grant.parts, asked);
    const scope = {
      ...joined(parts),
      teamIds: uniqueSorted(parts.flatMap(({ teamIds = [] }) => teamIds)),
      parts,
    };
    // The same access through another session is the same scope.
    const shown = {
      ...scope,
      parts: parts.map(({ sessionHash: _session, ...part }) => part),
    };
    return { ...scope, scopeDigest: await sha256(JSON.stringify(shown)) };
  }
  const repositories = intersect(asked.repositories, grant.repositories);
  const held = intersect(asked.capabilities, grant.capabilities);
  const capabilities =
    grant.principalKind === "service" ? held.filter(serviceMayHold) : held;
  const fleetScope = readsHosts(capabilities) ? grant.fleetScope : "none";
  // Only a provider's group puts anybody in a team.
  const teamIds: string[] = [];
  const visibleHostIds = fleetScope === "none" ? [] : uniqueSorted(hostIds);
  const scope = {
    capabilities,
    fleetScope,
    repositories,
    teamIds,
    visibleHostIds,
  };
  return { ...scope, scopeDigest: await sha256(JSON.stringify(scope)) };
}

type AccessCheck = {
  access: BearerViewerAccess;
  change: "unchanged" | "narrowed";
};

function sameCredential(
  previous: BearerViewerAccess,
  current: BearerViewerAccess,
): boolean {
  return (
    current.tokenId === previous.tokenId &&
    current.principalId === previous.principalId &&
    current.principalKind === previous.principalKind
  );
}

function subset(
  current: readonly string[],
  previous: readonly string[],
): boolean {
  return current.every((value) => previous.includes(value));
}

function scopeNarrowed(
  previous: BearerViewerAccess,
  current: BearerViewerAccess,
): boolean {
  const fleetNarrows =
    current.fleetScope === previous.fleetScope ||
    current.fleetScope === "none" ||
    previous.fleetScope === "all";
  return (
    current.grantRevision > previous.grantRevision &&
    current.scopeDigest !== previous.scopeDigest &&
    holds(current, "work.read") &&
    fleetNarrows &&
    subset(current.capabilities, previous.capabilities) &&
    subset(current.repositories, previous.repositories) &&
    subset(current.teamIds, previous.teamIds) &&
    subset(current.visibleHostIds, previous.visibleHostIds) &&
    (!(current.parts ?? previous.parts) || within(current, previous))
  );
}

export function createViewerAuthority(
  instanceId: string,
  directory: ViewerTokenDirectory,
  nowMs: () => number,
) {
  async function resolveHash(
    tokenHash: string,
    audience: ViewerAudience,
    signal: AbortSignal,
  ): Promise<ViewerResult<BearerViewerAccess>> {
    const found = await directory.find(tokenHash, signal);
    if (!found.ok) return found;
    const { token, grant } = found.value;
    if (token.secretHash !== tokenHash)
      return refuse(
        "unauthorized",
        "The credential does not identify this viewer.",
      );
    const now = nowMs();
    const problem = tokenProblem(token, grant, now);
    if (problem !== undefined) return problem;
    if (
      token.tokenClass !== "service-read" &&
      token.tokenClass !== `human-${audience}`
    )
      return refuse(
        "outside-scope",
        "The viewer token is scoped to a different audience.",
      );
    // Again at each use, for a token that was made before this was decided.
    const asked = {
      repositories: token.repositories,
      capabilities: token.capabilities.filter((one) =>
        tokenMayHold(grant.principalKind, one),
      ),
    };
    const scope = await effectiveScope(grant, asked, found.value);
    return succeed({
      instanceId,
      audience,
      tokenHash,
      ...scope,
      principalId: grant.principalId,
      principalKind: grant.principalKind,
      ...(grant.forgeLogin ? { forgeLogin: grant.forgeLogin } : {}),
      ...(grant.forgeLogins ? { forgeLogins: grant.forgeLogins } : {}),
      ...(grant.workIdentities ? { workIdentities: grant.workIdentities } : {}),
      tokenId: token.tokenId,
      forAgent: token.forAgent !== undefined,
      grantRevision: grant.grantRevision,
      grantExpiresAtMs: Math.min(
        firstEnd(grant),
        token.expiresAtMs,
        token.rotation?.graceEndsAtMs ?? Number.POSITIVE_INFINITY,
      ),
    });
  }

  return {
    async authorize(
      header: string | null,
      audience: ViewerAudience,
      signal: AbortSignal,
    ): Promise<ViewerResult<BearerViewerAccess>> {
      const credential = tokenCredential(header);
      if (credential === undefined)
        return refuse(
          "unauthorized",
          "A scoped viewer bearer token is required.",
        );
      return resolveHash(await sha256(credential), audience, signal);
    },
    /** The same credential under the grant as it is now. */
    renew: ({ tokenHash, audience }: BearerViewerAccess, signal: AbortSignal) =>
      resolveHash(tokenHash, audience, signal),
    async recheck(
      previous: BearerViewerAccess,
      signal: AbortSignal,
    ): Promise<ViewerResult<AccessCheck>> {
      const current = await resolveHash(
        previous.tokenHash,
        previous.audience,
        signal,
      );
      if (!current.ok) return current;
      const access = current.value;
      if (!sameCredential(previous, access))
        return refuse(
          "unauthorized",
          "The viewer credential changed while serving the request.",
        );
      if (
        access.grantRevision === previous.grantRevision &&
        access.scopeDigest === previous.scopeDigest
      )
        return succeed({ access, change: "unchanged" });
      if (scopeNarrowed(previous, access))
        return succeed({ access, change: "narrowed" });
      return refuse(
        "grant-changed",
        "The viewer grant changed while serving the request.",
      );
    },
    subscribe: (access: BearerViewerAccess, changed: () => void) =>
      directory.subscribe(access.principalId, access.tokenId, changed),
  };
}

export type ViewerAuthority = ReturnType<typeof createViewerAuthority>;
