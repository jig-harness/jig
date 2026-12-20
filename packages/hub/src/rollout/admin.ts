// Scope: server-side administrative operations for rolling package upgrades,
// viewer exchange version withdrawal, advisory session lookup, planned writer
// handover preparation, scheduled incompatible outages, and audit reads.
import type {
  SignedReleaseManifestV2,
  SignedRevocation,
  SignedTransition,
  TrustedRoot,
} from "@jig/protocol/rolling-upgrade";
import type { IdentityContext } from "../identity/context.ts";
import { accepted } from "../identity/refusals.ts";
import { projectRolloutStatus } from "./status.ts";

export interface RolloutAdminContext
  extends Pick<IdentityContext, "hub" | "instance" | "now"> {
  /** Pinned Ed25519 trust roots verifying signed manifests, transitions, and revocations. */
  readonly trustRoots: readonly TrustedRoot[];
  readonly onViewerExchangeWithdrawn?: (version: number) => void;
}

export function rolloutAdministration(context: RolloutAdminContext) {
  const { hub, instance, now, trustRoots } = context;
  const manifestDigest = instance.manifestDigest.startsWith("sha256:")
    ? instance.manifestDigest
    : `sha256:${instance.manifestDigest}`;

  return {
    rolloutStatus: (installationId?: string) =>
      projectRolloutStatus(
        hub,
        {
          principalId: "administrator",
          fleetScope: "all",
          visibleHostIds: [],
          isAdmin: true,
        },
        {
          nowMs: now(),
          ...(installationId ? { installationId } : {}),
          currentManifestDigest: manifestDigest,
        },
      ),

    rolloutInventory: () => hub.rolloutInventory(),

    rolloutAudit: (limit?: number) => hub.rolloutAudit(limit),

    viewerSessions: (advisoryPackageDigest?: string) =>
      hub.listViewerSessionBindings(advisoryPackageDigest),

    async registerManifest(request: {
      readonly signed: SignedReleaseManifestV2;
      readonly actor: string;
    }) {
      return accepted(
        await hub.registerRolloutManifest(
          request.signed,
          trustRoots,
          request.actor,
        ),
      );
    },

    async registerTransition(request: {
      readonly signed: SignedTransition;
      readonly actor: string;
    }) {
      return accepted(
        await hub.registerRolloutTransition(
          request.signed,
          trustRoots,
          request.actor,
        ),
      );
    },

    async approveRollout(request: {
      readonly transitionId: string;
      readonly preauthorized: boolean;
      readonly scopes: readonly string[];
      readonly installations?: readonly string[];
      readonly maxUnavailable: number;
      readonly windowStartMs?: number;
      readonly windowEndMs?: number;
      readonly announcedPause?: boolean;
      readonly expiresAtMs: number;
      readonly actor: string;
    }) {
      return accepted(await hub.approveRollout(request));
    },

    async pauseRollout(request: {
      readonly reason: string;
      readonly actor: string;
      readonly halt?: boolean;
    }) {
      return accepted(
        await hub.pauseRollout(request.reason, request.actor, request.halt),
      );
    },

    async resumeRollout(request: { readonly actor: string }) {
      return accepted(await hub.resumeRollout(request.actor));
    },

    async reserveBatch(request: {
      readonly expectedRolloutGeneration: number;
      readonly transitionId: string;
      readonly fromStep: string;
      readonly toStep: string;
      readonly hostIds: readonly string[];
      readonly actor: string;
      readonly reservationMs?: number;
    }) {
      return accepted(await hub.reserveRolloutBatch(request));
    },

    async applyRevocation(request: {
      readonly signed: SignedRevocation;
      readonly actor: string;
    }) {
      return accepted(
        await hub.recordRolloutRevocation(
          request.signed,
          trustRoots,
          request.actor,
        ),
      );
    },

    async fenceOfflineHost(request: {
      readonly reservationId: string;
      readonly hostId: string;
      readonly actor: string;
      readonly reason: string;
    }) {
      return accepted(await hub.fenceOfflineSwitchHost(request));
    },

    async reconcileFencedHost(request: {
      readonly hostId: string;
      readonly activeManifestDigest: string;
      readonly verifiedStep: string;
      readonly actor: string;
      readonly viaTransitionId?: string;
    }) {
      return accepted(await hub.reconcileFencedHost(request));
    },

    async admitViewerExchange(request: {
      readonly version: number;
      readonly actor: string;
    }) {
      return accepted(
        await hub.admitViewerExchangeVersion(request.version, request.actor),
      );
    },

    async withdrawViewerExchange(request: {
      readonly version: number;
      readonly successorVersion: number;
      readonly actor: string;
    }) {
      const result = accepted(
        await hub.withdrawViewerExchangeVersion(
          request.version,
          request.successorVersion,
          request.actor,
        ),
      );
      context.onViewerExchangeWithdrawn?.(request.version);
      return result;
    },

    async prepareHandover(request: {
      readonly targetManifestDigest: string;
      readonly transitionId?: string;
      readonly fromStep?: string;
      readonly toStep?: string;
      readonly backupDigest?: string;
      readonly actor: string;
    }) {
      return accepted(
        await hub.preparePlannedHandover({
          sourceManifestDigest: manifestDigest,
          targetManifestDigest: request.targetManifestDigest,
          ...(request.transitionId
            ? { transitionId: request.transitionId }
            : {}),
          ...(request.fromStep ? { fromStep: request.fromStep } : {}),
          ...(request.toStep ? { toStep: request.toStep } : {}),
          ...(request.backupDigest
            ? { backupDigest: request.backupDigest }
            : {}),
          actor: request.actor,
        }),
      );
    },

    async scheduleOutage(request: {
      readonly transitionId: string;
      readonly scopes: readonly string[];
      readonly windowStartMs: number;
      readonly windowEndMs: number;
      readonly backupDigest?: string;
      readonly actor: string;
    }) {
      return accepted(await hub.scheduleIncompatibleOutage(request));
    },

    async reopenOutage(request: {
      readonly backupDigest: string;
      readonly excludedWritersVerified: boolean;
      readonly targetVerified: boolean;
      readonly actor: string;
    }) {
      return accepted(await hub.reopenIncompatibleOutage(request));
    },
  };
}
