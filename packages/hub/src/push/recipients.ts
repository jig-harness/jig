// Scope: whom a device's notices are for, and which of them that person may
// see: with the group part of the session that subscribed the device.
import {
  type GrantReader,
  visibleHosts,
} from "../adapters/viewer/recovered-directory.ts";
import {
  holdsOn,
  readsFleet,
  repositoriesWith,
} from "../core/viewer/access.ts";
import type { LiveViewerGrant } from "../core/viewer/ports.ts";
import type { PushCandidateEvent } from "./events.ts";
import type { StoredPushSubscription } from "./store.ts";

/** Whom this device's notices are for, while they may read any work. */
export function pushViewerOf(
  grantOf: GrantReader,
  { viewer, sessionHash }: StoredPushSubscription,
  nowMs: number,
): LiveViewerGrant | undefined {
  const grant = grantOf(viewer, sessionHash ?? undefined);
  return grant &&
    grant.expiresAtMs > nowMs &&
    grant.capabilities.includes("work.read") &&
    repositoriesWith(grant, "work.read").length > 0
    ? grant
    : undefined;
}

export function canSeeEvent(
  storage: Parameters<typeof visibleHosts>[0],
  viewer: LiveViewerGrant,
  {
    repoId,
    requiresHostId,
  }: Pick<PushCandidateEvent, "repoId" | "requiresHostId">,
): boolean {
  if (!holdsOn(viewer, "work.read", repoId)) return false;
  if (requiresHostId === undefined) return true;
  // A part shows its hosts only beside its own repositories.
  return viewer.parts
    ? viewer.parts.some(
        (part) =>
          readsFleet(part) &&
          part.repositories.includes(repoId) &&
          part.visibleHostIds.includes(requiresHostId),
      )
    : visibleHosts(storage, viewer).includes(requiresHostId);
}
