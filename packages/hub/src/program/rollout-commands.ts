// Scope: local administration-socket command handlers for rolling package
// upgrades, viewer exchange version withdrawal, and planned writer handover.
import type {
  SignedReleaseManifestV2,
  SignedRevocation,
  SignedTransition,
} from "@jig/protocol/rolling-upgrade";
import type { rolloutAdministration } from "../rollout/admin.ts";
import {
  type Input,
  integer,
  InvalidCommand,
  RefusedCommand,
  text,
} from "./administration-input.ts";

export type RolloutAdminOps = ReturnType<typeof rolloutAdministration>;

function requireRollout(ops: {
  readonly rollout?: RolloutAdminOps;
}): RolloutAdminOps {
  if (!ops.rollout) {
    throw new RefusedCommand(
      "unavailable",
      "rolling upgrade administration is not enabled on this Hub",
    );
  }
  return ops.rollout;
}

function stringList(input: Input, name: string): readonly string[] {
  const value = input[name];
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  )
    throw new InvalidCommand(`invalid ${name}`);
  return value;
}

function nonNegInteger(input: Input, field: string, maximum: number): number {
  const value = input[field];
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > maximum
  )
    throw new InvalidCommand(`invalid ${field}`);
  return value;
}

const MAX_TIME = Number.MAX_SAFE_INTEGER;

function objectField<T>(input: Input, name: string): T {
  const value = input[name];
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new InvalidCommand(`missing ${name}`);
  return value as T;
}

export const ROLLOUT_ADMISSION_COMMANDS = [
  "rollout-approve",
  "rollout-reserve",
  "rollout-resume",
  "rollout-outage-reopen",
] as const;

export const rolloutCommands: Readonly<
  Record<
    string,
    (
      operations: { readonly rollout?: RolloutAdminOps },
      input: Input,
    ) => unknown
  >
> = {
  "rollout-status": (operations, input) =>
    requireRollout(operations).rolloutStatus(
      typeof input.installationId === "string"
        ? input.installationId
        : undefined,
    ),
  "rollout-inventory": (operations) =>
    requireRollout(operations).rolloutInventory(),
  "rollout-audit": (operations, input) =>
    requireRollout(operations).rolloutAudit(
      input.limit === undefined ? undefined : integer(input, "limit", 1000),
    ),
  "rollout-viewer-sessions": (operations, input) =>
    requireRollout(operations).viewerSessions(
      typeof input.packageDigest === "string" ? input.packageDigest : undefined,
    ),
  "rollout-register-manifest": (operations, input) =>
    requireRollout(operations).registerManifest({
      signed: objectField<SignedReleaseManifestV2>(input, "artifact"),
      actor: text(input, "actor"),
    }),
  "rollout-register-transition": (operations, input) =>
    requireRollout(operations).registerTransition({
      signed: objectField<SignedTransition>(input, "artifact"),
      actor: text(input, "actor"),
    }),
  "rollout-approve": (operations, input) =>
    requireRollout(operations).approveRollout({
      transitionId: text(input, "transitionId"),
      preauthorized: input.preauthorized === true,
      scopes: stringList(input, "scopes"),
      installations: stringList(input, "installations"),
      maxUnavailable: nonNegInteger(input, "maxUnavailable", 10000),
      ...(input.windowStartMs !== undefined
        ? { windowStartMs: integer(input, "windowStartMs", MAX_TIME) }
        : {}),
      ...(input.windowEndMs !== undefined
        ? { windowEndMs: integer(input, "windowEndMs", MAX_TIME) }
        : {}),
      announcedPause: input.announcedPause === true,
      expiresAtMs: integer(input, "expiresAtMs", MAX_TIME),
      actor: text(input, "actor"),
    }),
  "rollout-pause": (operations, input) =>
    requireRollout(operations).pauseRollout({
      reason: text(input, "reason"),
      actor: text(input, "actor"),
      halt: input.halt === true,
    }),
  "rollout-resume": (operations, input) =>
    requireRollout(operations).resumeRollout({
      actor: text(input, "actor"),
    }),
  "rollout-reserve": (operations, input) =>
    requireRollout(operations).reserveBatch({
      expectedRolloutGeneration: nonNegInteger(
        input,
        "expectedRolloutGeneration",
        MAX_TIME,
      ),
      transitionId: text(input, "transitionId"),
      fromStep: text(input, "fromStep"),
      toStep: text(input, "toStep"),
      hostIds: stringList(input, "hostIds"),
      actor: text(input, "actor"),
    }),
  "rollout-revoke": (operations, input) =>
    requireRollout(operations).applyRevocation({
      signed: objectField<SignedRevocation>(input, "artifact"),
      actor: text(input, "actor"),
    }),
  "rollout-fence-host": (operations, input) =>
    requireRollout(operations).fenceOfflineHost({
      reservationId: text(input, "reservationId"),
      hostId: text(input, "hostId"),
      reason: text(input, "reason"),
      actor: text(input, "actor"),
    }),
  "rollout-reconcile-host": (operations, input) =>
    requireRollout(operations).reconcileFencedHost({
      hostId: text(input, "hostId"),
      activeManifestDigest: text(input, "activeManifestDigest"),
      verifiedStep: text(input, "verifiedStep"),
      actor: text(input, "actor"),
      ...(typeof input.viaTransitionId === "string"
        ? { viaTransitionId: input.viaTransitionId }
        : {}),
    }),
  "rollout-admit-viewer-exchange": (operations, input) =>
    requireRollout(operations).admitViewerExchange({
      version: integer(input, "version", 1000),
      actor: text(input, "actor"),
    }),
  "rollout-withdraw-viewer-exchange": (operations, input) =>
    requireRollout(operations).withdrawViewerExchange({
      version: integer(input, "version", 1000),
      successorVersion: integer(input, "successorVersion", 1000),
      actor: text(input, "actor"),
    }),
  "rollout-handover-prepare": (operations, input) =>
    requireRollout(operations).prepareHandover({
      targetManifestDigest: text(input, "targetManifestDigest"),
      ...(typeof input.transitionId === "string"
        ? { transitionId: input.transitionId }
        : {}),
      ...(typeof input.fromStep === "string"
        ? { fromStep: input.fromStep }
        : {}),
      ...(typeof input.toStep === "string" ? { toStep: input.toStep } : {}),
      ...(typeof input.backupDigest === "string"
        ? { backupDigest: input.backupDigest }
        : {}),
      actor: text(input, "actor"),
    }),
  "rollout-outage-schedule": (operations, input) =>
    requireRollout(operations).scheduleOutage({
      transitionId: text(input, "transitionId"),
      scopes: stringList(input, "scopes"),
      windowStartMs: integer(input, "windowStartMs", MAX_TIME),
      windowEndMs: integer(input, "windowEndMs", MAX_TIME),
      ...(typeof input.backupDigest === "string"
        ? { backupDigest: input.backupDigest }
        : {}),
      actor: text(input, "actor"),
    }),
  "rollout-outage-reopen": (operations, input) =>
    requireRollout(operations).reopenOutage({
      backupDigest: text(input, "backupDigest"),
      excludedWritersVerified: input.excludedWritersVerified === true,
      targetVerified: input.targetVerified === true,
      actor: text(input, "actor"),
    }),
};
