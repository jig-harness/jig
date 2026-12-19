import type { ViewerCapability } from "@jig/protocol/contract";
import {
  type BearerViewerAccess,
  type LiveViewerGrant,
  refuse,
  succeed,
  type ViewerAudience,
  type ViewerResult,
  type ViewerTokenDirectory,
  type ViewerTokenRecord,
} from "./ports.ts";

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

export const uniqueSorted = <T extends string>(values: readonly T[]): T[] =>
  [...new Set(values)].sort();

export const intersect = <T extends string>(
  left: readonly T[],
  right: readonly T[],
): T[] => uniqueSorted(left.filter((value) => right.includes(value)));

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
        token.rotation.grantRevision !== grant.grantRevision))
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

/** Service viewer credentials have only read capabilities. */
const serviceCapability = (capability: ViewerCapability): boolean =>
  capability === "work.read" ||
  capability === "health.read" ||
  capability === "fleet.read";

export function createViewerAuthority(
  instanceId: string,
  directory: ViewerTokenDirectory,
  nowMs: () => number,
) {
  async function resolveHash(
    tokenHash: string,
    audience: ViewerAudience,
  ): Promise<ViewerResult<BearerViewerAccess>> {
    const found = await directory.find(tokenHash);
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
    const repositories = intersect(token.repositories, grant.repositories);
    const held = intersect(token.capabilities, grant.capabilities);
    const capabilities =
      grant.principalKind === "service" ? held.filter(serviceCapability) : held;
    const fleetScope =
      capabilities.includes("health.read") ||
      capabilities.includes("fleet.read")
        ? grant.fleetScope
        : "none";
    const teamIds = uniqueSorted(found.value.teamIds);
    const visibleHostIds =
      fleetScope === "none" ? [] : uniqueSorted(found.value.visibleHostIds);
    const scopeDigest = await sha256(
      JSON.stringify({
        capabilities,
        fleetScope,
        repositories,
        teamIds,
        visibleHostIds,
      }),
    );
    return succeed({
      instanceId,
      audience,
      tokenHash,
      scopeDigest,
      repositories,
      capabilities,
      fleetScope,
      teamIds,
      visibleHostIds,
      principalId: grant.principalId,
      principalKind: grant.principalKind,
      tokenId: token.tokenId,
      grantRevision: grant.grantRevision,
      grantExpiresAtMs: Math.min(
        grant.expiresAtMs,
        token.expiresAtMs,
        token.rotation?.graceEndsAtMs ?? Number.POSITIVE_INFINITY,
      ),
    });
  }

  return {
    async authorize(
      header: string | null,
      audience: ViewerAudience,
    ): Promise<ViewerResult<BearerViewerAccess>> {
      const credential = tokenCredential(header);
      if (credential === undefined)
        return refuse(
          "unauthorized",
          "A scoped viewer bearer token is required.",
        );
      return resolveHash(await sha256(credential), audience);
    },
    async recheck(
      access: BearerViewerAccess,
    ): Promise<ViewerResult<BearerViewerAccess>> {
      const current = await resolveHash(access.tokenHash, access.audience);
      if (!current.ok) return current;
      if (
        current.value.tokenId !== access.tokenId ||
        current.value.principalId !== access.principalId ||
        current.value.grantRevision !== access.grantRevision ||
        current.value.scopeDigest !== access.scopeDigest
      )
        return refuse(
          "grant-changed",
          "The viewer grant changed while serving the request.",
        );
      return current;
    },
    subscribe: (access: BearerViewerAccess, changed: () => void) =>
      directory.subscribe(access.principalId, access.tokenId, changed),
  };
}

export type ViewerAuthority = ReturnType<typeof createViewerAuthority>;
