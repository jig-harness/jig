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
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { PushCandidateEvent } from "./events.ts";
import { type StoredPushSubscription, subscriptionLapsed } from "./store.ts";
import { type InTopics, keepsDevice } from "./topic-notices.ts";

/** Whom this device's notices are for, while their access stands. Whether they
 * read a repository is another matter: see `keepsDevice`. */
export function deviceViewerOf(
  grantOf: GrantReader,
  { viewer, sessionHash }: StoredPushSubscription,
  nowMs: number,
): LiveViewerGrant | undefined {
  const grant = grantOf(viewer, sessionHash ?? undefined);
  return grant &&
    grant.expiresAtMs > nowMs &&
    grant.capabilities.includes("work.read")
    ? grant
    : undefined;
}

/** The same, for notices about the work of a repository. */
export function pushViewerOf(
  ...asked: Parameters<typeof deviceViewerOf>
): LiveViewerGrant | undefined {
  const grant = deviceViewerOf(...asked);
  return grant && repositoriesWith(grant, "work.read").length > 0
    ? grant
    : undefined;
}

type ViewerEligibility =
  | { readonly kind: "ok"; readonly viewer: LiveViewerGrant }
  | { readonly kind: "defer" }
  | { readonly kind: "invalid" };

/** Whether the person behind a device has it still, and may be told now. The
 * device goes when this says that their access or its reason ended. */
export function checkViewerEligibility(
  {
    storage,
    grantOf,
  }: {
    readonly storage: Pick<
      RecoveredHubStorage,
      "findSession" | "admitsViewer" | "belongsToTopic"
    >;
    readonly grantOf: GrantReader;
  },
  sub: StoredPushSubscription,
  frontTermMs: number,
  nowMs: number,
  person: InTopics,
): ViewerEligibility {
  if (subscriptionLapsed(sub, frontTermMs, nowMs)) return { kind: "invalid" };
  const viewer = deviceViewerOf(grantOf, sub, nowMs);
  if (!viewer) return { kind: "invalid" };
  if (sub.sessionHash !== null && !storage.findSession(sub.sessionHash)) {
    return { kind: "invalid" };
  }
  const keeps = keepsDevice(viewer, storage, person);
  if (keeps === undefined) return { kind: "defer" };
  if (!keeps) return { kind: "invalid" };
  // If directory grant is active and valid but work snapshot revision lags
  // behind (`grantViewer` before `propagateGrant`), defer instead of deleting.
  if (!storage.admitsViewer(sub.viewer, viewer.grantRevision)) {
    return { kind: "defer" };
  }
  return { kind: "ok", viewer };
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
