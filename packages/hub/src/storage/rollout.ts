// Scope: Hub rollout authority policy mutations persisted in the directory
// partition (and appended to the independent recovery log before SQLite commit):
// manifests, signed transitions, emergency revocations, approvals, pauses,
// probe-failure halts, and scheduled incompatible outages.
// Batch reservations, switch permissions, fencing, and handover checkpoints
// live in `./rollout-batches.ts`.
import {
  isManifestRevoked,
  isRecoveryTargetRevoked,
  isTransitionRevoked,
  type SignedReleaseManifestV2,
  type SignedRevocation,
  type SignedTransition,
  type TrustedRoot,
  verifyReleaseManifestV2,
  verifySignedRevocation,
  verifySignedTransition,
} from "@jig/protocol/rolling-upgrade";
import type { FailedProbeSummary } from "@jig/protocol/rolling-upgrade-viewer";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  type Queries,
  readQuery,
  refuse,
  unchanged,
} from "./connection.ts";
import { canonicalJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  DEFAULT_UNREACHABLE_MS,
  rolloutBatchOperations,
} from "./rollout-batches.ts";
import {
  activeRevocationBodies,
  appendRolloutAudit,
  ensureRolloutStateRow,
  readLatestPreparedHandover,
  readRolloutApprovals,
  readRolloutAudit,
  readRolloutInventory,
  readRolloutManifests,
  readRolloutReservations,
  readRolloutRevocations,
  readRolloutState,
  readRolloutTransition,
  readRolloutTransitions,
  readSwitchPermission,
} from "./rollout-reads.ts";
import type { ScheduledOutageRecord } from "./rollout-types.ts";

export { DEFAULT_UNREACHABLE_MS };

export function rolloutOperations(
  readDb: Queries,
  mutate: RecoveryMutation,
  clock: () => number,
) {
  return Object.assign(
    {
      rolloutState: () => readQuery(() => readRolloutState(readDb)),
      rolloutManifests: () => readQuery(() => readRolloutManifests(readDb)),
      rolloutTransitions: () => readQuery(() => readRolloutTransitions(readDb)),
      rolloutTransition: (transitionId: string) =>
        readQuery(() => readRolloutTransition(readDb, transitionId)),
      rolloutRevocations: () => readQuery(() => readRolloutRevocations(readDb)),
      activeRolloutRevocations: () =>
        readQuery(() => activeRevocationBodies(readDb, clock())),
      rolloutApprovals: () => readQuery(() => readRolloutApprovals(readDb)),
      rolloutReservations: () =>
        readQuery(() => readRolloutReservations(readDb)),
      rolloutInventory: () => readQuery(() => readRolloutInventory(readDb)),
      rolloutSwitchPermission: (permissionId: string) =>
        readQuery(() => readSwitchPermission(readDb, permissionId)),
      latestPreparedHandover: () =>
        readQuery(() => readLatestPreparedHandover(readDb)),
      rolloutAudit: (limit?: number) =>
        readQuery(() => readRolloutAudit(readDb, limit)),

      /** Verifies and records a signed ReleaseManifestV2 against pinned trust roots. */
      registerRolloutManifest(
        signed: SignedReleaseManifestV2,
        trustRoots: readonly TrustedRoot[],
        actor: string,
      ) {
        return mutate("directory", [], (tx) => {
          const verified = verifyReleaseManifestV2(signed, trustRoots);
          if (!verified.ok) return refuse(verified.code);
          const nowMs = clock();
          const revocations = activeRevocationBodies(tx, nowMs);
          if (
            isManifestRevoked(verified.value.manifestDigest, revocations, nowMs)
          )
            return refuse("revoked-artifact");
          const state = ensureRolloutStateRow(tx);
          const existing = first<{ manifest_digest: string }>(
            tx,
            sql`SELECT manifest_digest FROM rollout_manifest
            WHERE p='directory' AND manifest_digest=${verified.value.manifestDigest}`,
          );
          if (existing) {
            return {
              ...unchanged,
              manifestDigest: verified.value.manifestDigest,
              sequence: verified.value.manifest.sequence,
            };
          }
          const nextHighest = Math.max(
            state.highestSequence,
            verified.value.manifest.sequence,
          );
          tx.run(
            sql`INSERT INTO rollout_manifest(p,manifest_digest,sequence,manifest_id,signed_json,recorded_at_ms,recorded_by)
            VALUES ('directory',${verified.value.manifestDigest},${verified.value.manifest.sequence},
              ${verified.value.manifest.manifestId},${canonicalJson(signed)},${nowMs},${actor})`,
          );
          tx.run(
            sql`UPDATE rollout_state SET highest_sequence=${nextHighest} WHERE p='directory' AND singleton=1`,
          );
          appendRolloutAudit(tx, {
            action: "manifest.register",
            actor,
            scope: "fleet",
            evidence: {
              manifestDigest: verified.value.manifestDigest,
              sequence: verified.value.manifest.sequence,
              keyId: verified.value.keyId,
            },
            recordedAtMs: nowMs,
            result: "recorded",
          });
          return {
            ...changed,
            manifestDigest: verified.value.manifestDigest,
            sequence: verified.value.manifest.sequence,
          };
        });
      },

      /** Verifies and registers a signed transition, rejecting replay, forks,
       * expired artifacts, incomplete test evidence, or revoked targets. */
      registerRolloutTransition(
        signed: SignedTransition,
        trustRoots: readonly TrustedRoot[],
        actor: string,
      ) {
        return mutate("directory", [], (tx) => {
          const state = ensureRolloutStateRow(tx);
          const nowMs = clock();
          const existing = readRolloutTransitions(tx);
          const revocations = activeRevocationBodies(tx, nowMs);
          // Require sequence strictly greater than any recorded transition or revocation,
          // while allowing a release's transition to share the sequence number of its manifest.
          const transitionFloor = Math.max(
            0,
            ...existing.map((t) => t.sequence),
            ...revocations.map((r) => r.sequence),
          );
          const verified = verifySignedTransition(signed, trustRoots, nowMs, {
            minimumSequence: transitionFloor,
          });
          if (!verified.ok) return refuse(verified.code);
          const { transition, transitionDigest, keyId } = verified.value;
          if (
            isTransitionRevoked(transition.transitionId, revocations, nowMs) ||
            isManifestRevoked(
              transition.targetManifestDigest,
              revocations,
              nowMs,
            )
          ) {
            return refuse("revoked-artifact");
          }
          if (
            existing.some((t) => t.transitionId === transition.transitionId)
          ) {
            return refuse("sequence-replay");
          }
          if (
            transition.predecessorTransitionId &&
            !existing.some(
              (t) => t.transitionId === transition.predecessorTransitionId,
            )
          ) {
            return refuse("missing-predecessor");
          }
          for (const path of transition.permittedRecoveryPaths) {
            if (
              path.targetManifestDigest &&
              isRecoveryTargetRevoked(
                path.targetManifestDigest,
                revocations,
                nowMs,
              )
            ) {
              return refuse("revoked-artifact");
            }
          }
          const nextHighest = Math.max(
            state.highestSequence,
            transition.sequence,
          );
          tx.run(
            sql`INSERT INTO rollout_transition(
              p,transition_id,sequence,kind,source_manifest_digest,target_manifest_digest,
              expires_at_ms,signed_json,recorded_at_ms,recorded_by
            ) VALUES (
              'directory',${transition.transitionId},${transition.sequence},${transition.kind},
              ${transition.sourceManifestDigest},${transition.targetManifestDigest},
              ${transition.expiresAtMs},${canonicalJson(signed)},${nowMs},${actor}
            )`,
          );
          tx.run(
            sql`UPDATE rollout_state SET highest_sequence=${nextHighest}
            WHERE p='directory' AND singleton=1`,
          );
          appendRolloutAudit(tx, {
            action: "transition.register",
            actor,
            scope: "fleet",
            evidence: {
              transitionId: transition.transitionId,
              transitionDigest,
              sequence: transition.sequence,
              kind: transition.kind,
              keyId,
            },
            recordedAtMs: nowMs,
            result: "recorded",
          });
          return {
            ...changed,
            transitionId: transition.transitionId,
            transitionDigest,
            sequence: transition.sequence,
          };
        });
      },

      /** Records a signed emergency revocation overriding every pin and rollout
       * permission, halting affected rollouts and revoking affected approvals/permissions. */
      recordRolloutRevocation(
        signed: SignedRevocation,
        trustRoots: readonly TrustedRoot[],
        actor: string,
      ) {
        return mutate("directory", [], (tx) => {
          const verified = verifySignedRevocation(signed, trustRoots);
          if (!verified.ok) return refuse(verified.code);
          const { revocation, revocationDigest, keyId } = verified.value;
          const nowMs = clock();
          const state = ensureRolloutStateRow(tx);
          const existing = first<{ revocation_id: string }>(
            tx,
            sql`SELECT revocation_id FROM rollout_revocation
            WHERE p='directory' AND revocation_id=${revocation.revocationId}`,
          );
          if (existing) {
            return {
              ...unchanged,
              revocationId: revocation.revocationId,
              revocationDigest,
            };
          }
          const nextHighest = Math.max(
            state.highestSequence,
            revocation.sequence,
          );
          tx.run(
            sql`INSERT INTO rollout_revocation(p,revocation_id,sequence,effective_at_ms,signed_json,recorded_at_ms,recorded_by)
            VALUES ('directory',${revocation.revocationId},${revocation.sequence},
              ${revocation.effectiveAtMs},${canonicalJson(signed)},${nowMs},${actor})`,
          );
          const affectedTransitions = new Set(revocation.revokedTransitionIds);
          for (const trans of readRolloutTransitions(tx)) {
            if (
              revocation.revokedManifestDigests.includes(
                trans.targetManifestDigest,
              ) ||
              revocation.revokedManifestDigests.includes(
                trans.sourceManifestDigest,
              )
            ) {
              affectedTransitions.add(trans.transitionId);
            }
          }
          for (const tid of affectedTransitions) {
            tx.run(
              sql`UPDATE rollout_approval SET revoked_at_ms=${nowMs}
              WHERE p='directory' AND transition_id=${tid} AND revoked_at_ms IS NULL`,
            );
            tx.run(
              sql`UPDATE rollout_switch_permission SET status='aborted', settled_at_ms=${nowMs}
              WHERE p='directory' AND transition_id=${tid} AND status='issued'`,
            );
          }
          const haltsActive =
            state.activeTransitionId !== null &&
            affectedTransitions.has(state.activeTransitionId);
          tx.run(
            sql`UPDATE rollout_state SET
              highest_sequence=${nextHighest},
              state=${haltsActive ? "halted" : state.state},
              pause_reason=${haltsActive ? `emergency revocation ${revocation.revocationId}: ${revocation.reason}` : state.pauseReason},
              paused_by=${haltsActive ? actor : state.pausedBy},
              paused_at_ms=${haltsActive ? nowMs : state.pausedAtMs}
            WHERE p='directory' AND singleton=1`,
          );
          appendRolloutAudit(tx, {
            action: "revocation.apply",
            actor,
            scope: "fleet",
            evidence: {
              revocationId: revocation.revocationId,
              revocationDigest,
              sequence: revocation.sequence,
              revokedManifestDigests: revocation.revokedManifestDigests,
              revokedComponentDigests: revocation.revokedComponentDigests,
              revokedTransitionIds: revocation.revokedTransitionIds,
              keyId,
            },
            recordedAtMs: nowMs,
            result: haltsActive ? "halted-active-rollout" : "recorded",
          });
          return {
            ...changed,
            revocationId: revocation.revocationId,
            revocationDigest,
            haltsActive,
          };
        });
      },

      /** Records an operator approval or preauthorization for a registered transition. */
      approveRollout(input: {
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
        return mutate("directory", [], (tx) => {
          const nowMs = clock();
          const transition = readRolloutTransition(tx, input.transitionId);
          if (!transition) return refuse("not-found");
          const revocations = activeRevocationBodies(tx, nowMs);
          if (
            isTransitionRevoked(transition.transitionId, revocations, nowMs) ||
            isManifestRevoked(
              transition.targetManifestDigest,
              revocations,
              nowMs,
            )
          ) {
            return refuse("revoked-artifact");
          }
          if (nowMs >= transition.expiresAtMs || input.expiresAtMs <= nowMs) {
            return refuse("expired-transition");
          }
          ensureRolloutStateRow(tx);
          const approvalId = `appr-${nowMs}-${crypto.randomUUID().slice(0, 12)}`;
          const installations = input.installations ?? [];
          const announcedPause = input.announcedPause ? 1 : 0;
          tx.run(
            sql`INSERT INTO rollout_approval(
              p,approval_id,transition_id,preauthorized,scopes_json,installations_json,
              max_unavailable,window_start_ms,window_end_ms,announced_pause,
              expires_at_ms,approved_by,approved_at_ms,revoked_at_ms
            ) VALUES (
              'directory',${approvalId},${input.transitionId},${input.preauthorized ? 1 : 0},
              ${canonicalJson(input.scopes)},${canonicalJson(installations)},
              ${input.maxUnavailable},${input.windowStartMs ?? null},${input.windowEndMs ?? null},
              ${announcedPause},${input.expiresAtMs},${input.actor},${nowMs},NULL
            )`,
          );
          tx.run(
            sql`UPDATE rollout_state
            SET owner=${input.actor},
                active_transition_id=COALESCE(active_transition_id, ${input.transitionId})
            WHERE p='directory' AND singleton=1`,
          );
          appendRolloutAudit(tx, {
            action: input.preauthorized
              ? "rollout.preauthorize"
              : "rollout.approve",
            actor: input.actor,
            scope: input.scopes.join(",") || "fleet",
            evidence: {
              approvalId,
              transitionId: input.transitionId,
              maxUnavailable: input.maxUnavailable,
              expiresAtMs: input.expiresAtMs,
              announcedPause: Boolean(input.announcedPause),
            },
            recordedAtMs: nowMs,
            result: "approved",
          });
          return { ...changed, approvalId };
        });
      },

      /** Pauses or halts rollout promotion durably outside restorable state. */
      pauseRollout(reason: string, actor: string, halt = false) {
        return mutate("directory", [], (tx) => {
          ensureRolloutStateRow(tx);
          const nowMs = clock();
          const nextState = halt ? "halted" : "paused";
          tx.run(
            sql`UPDATE rollout_state
            SET state=${nextState}, pause_reason=${reason}, paused_by=${actor}, paused_at_ms=${nowMs}
            WHERE p='directory' AND singleton=1`,
          );
          appendRolloutAudit(tx, {
            action: halt ? "rollout.halt" : "rollout.pause",
            actor,
            scope: "fleet",
            evidence: { reason },
            recordedAtMs: nowMs,
            result: nextState,
          });
          return { ...changed, state: nextState };
        });
      },

      /** Resumes a paused rollout. */
      resumeRollout(actor: string) {
        return mutate("directory", [], (tx) => {
          const state = ensureRolloutStateRow(tx);
          const nowMs = clock();
          if (state.state === "outage-scheduled")
            return refuse("host-conflict");
          const nextState = state.activeTransitionId ? "active" : "idle";
          tx.run(
            sql`UPDATE rollout_state
            SET state=${nextState}, pause_reason=NULL, paused_by=NULL, paused_at_ms=NULL, failed_probe_json=NULL
            WHERE p='directory' AND singleton=1`,
          );
          appendRolloutAudit(tx, {
            action: "rollout.resume",
            actor,
            scope: "fleet",
            evidence: { previousState: state.state },
            recordedAtMs: nowMs,
            result: nextState,
          });
          return { ...changed, state: nextState };
        });
      },

      /** Halts rollout promotion immediately when a rehearsal/pilot probe misses
       * a disruption target or lacks bracketing evidence. */
      recordProbeFailure(probe: FailedProbeSummary, actor: string) {
        return mutate("directory", [], (tx) => {
          ensureRolloutStateRow(tx);
          const nowMs = clock();
          tx.run(
            sql`UPDATE rollout_state
            SET state='halted', pause_reason=${probe.reason}, paused_by=${actor},
                paused_at_ms=${nowMs}, failed_probe_json=${canonicalJson(probe)}
            WHERE p='directory' AND singleton=1`,
          );
          appendRolloutAudit(tx, {
            action: "rollout.probe-failed",
            actor,
            scope: "fleet",
            evidence: probe,
            recordedAtMs: nowMs,
            result: "halted",
          });
          return { ...changed, state: "halted" as const };
        });
      },

      /** Schedules an operator-approved outage for an incompatible transition covering
       * all dependent scopes, closing starts until drained, backed up, and reopened. */
      scheduleIncompatibleOutage(input: {
        readonly transitionId: string;
        readonly scopes: readonly string[];
        readonly windowStartMs: number;
        readonly windowEndMs: number;
        readonly backupDigest?: string;
        readonly actor: string;
      }) {
        return mutate("directory", [], (tx) => {
          const transition = readRolloutTransition(tx, input.transitionId);
          if (!transition) return refuse("not-found");
          if (transition.kind !== "paused-incompatible") {
            return refuse("invalid-request");
          }
          const nowMs = clock();
          ensureRolloutStateRow(tx);
          const outage: ScheduledOutageRecord = {
            transitionId: input.transitionId,
            scopes: [...input.scopes],
            windowStartMs: input.windowStartMs,
            windowEndMs: input.windowEndMs,
            ...(input.backupDigest ? { backupDigest: input.backupDigest } : {}),
            admissionsClosedAtMs: nowMs,
            excludedWritersVerified: false,
            scheduledBy: input.actor,
          };
          tx.run(
            sql`UPDATE rollout_state
            SET state='outage-scheduled', active_transition_id=${input.transitionId},
                pause_reason='scheduled incompatible outage', paused_by=${input.actor},
                paused_at_ms=${nowMs}, outage_json=${canonicalJson(outage)}, owner=${input.actor}
            WHERE p='directory' AND singleton=1`,
          );
          appendRolloutAudit(tx, {
            action: "outage.schedule",
            actor: input.actor,
            scope: input.scopes.join(",") || "fleet",
            evidence: outage as unknown as Readonly<Record<string, unknown>>,
            recordedAtMs: nowMs,
            result: "admissions-closed",
          });
          return { ...changed, outage };
        });
      },

      /** Explicitly reopens admissions after a scheduled incompatible outage only
       * once drain, writer exclusion, backup, target install, and readiness are verified. */
      reopenIncompatibleOutage(input: {
        readonly backupDigest: string;
        readonly excludedWritersVerified: boolean;
        readonly targetVerified: boolean;
        readonly actor: string;
      }) {
        return mutate("directory", [], (tx) => {
          const state = ensureRolloutStateRow(tx);
          if (state.state !== "outage-scheduled" || !state.outage) {
            return refuse("host-conflict");
          }
          if (
            !input.excludedWritersVerified ||
            !input.targetVerified ||
            !input.backupDigest
          ) {
            return refuse("authority-unverified");
          }
          const nowMs = clock();
          const downtimeMs = Math.max(
            0,
            nowMs - state.outage.admissionsClosedAtMs,
          );
          tx.run(
            sql`UPDATE rollout_state
            SET state='idle', current_step='target', target_step=NULL,
                pause_reason=NULL, paused_by=NULL, paused_at_ms=NULL, outage_json=NULL
            WHERE p='directory' AND singleton=1`,
          );
          appendRolloutAudit(tx, {
            action: "outage.reopen",
            actor: input.actor,
            scope: state.outage.scopes.join(",") || "fleet",
            evidence: {
              transitionId: state.outage.transitionId,
              backupDigest: input.backupDigest,
              downtimeMs,
              approvedWindowMs:
                state.outage.windowEndMs - state.outage.windowStartMs,
            },
            recordedAtMs: nowMs,
            result: "reopened",
          });
          return { ...changed, downtimeMs };
        });
      },
    },
    rolloutBatchOperations(readDb, mutate, clock),
  );
}
