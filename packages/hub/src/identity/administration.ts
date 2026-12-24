// Scope: what an administrator does on the server itself (OP-ID-03 and
// OP-ID-09): approve a join, look at hosts, change a grant, revoke a host, and
// inspect or remove a control request's reason text.
// The answers hold no secret. A revocation is reported only once every
// partition has applied it.
import type { HostScope } from "@jig/protocol/contract";
import { RequestRefusal } from "../server/refusal.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import { generatedHostName } from "../storage/host-names.ts";
import type { IdentityContext } from "./context.ts";
import { accepted } from "./refusals.ts";

export class ReasonEvidenceError extends Error {
  override name = "ReasonEvidenceError";
  readonly code: "payload-missing" | "payload-digest-mismatch";

  constructor(code: "payload-missing" | "payload-digest-mismatch") {
    super(
      code === "payload-missing"
        ? "The stored reason text is missing"
        : "The stored reason text does not match its digest",
    );
    this.code = code;
  }
}

export interface JoinApprovalRequest {
  readonly userCode: string;
  readonly keyFingerprint: string;
  readonly encryptionKeyFingerprint: string;
  readonly scope?: HostScope;
  readonly ownerEligible: boolean;
  readonly rejoinHostId?: string;
  readonly actor: string;
}

const hostView = (enrollment: StoredEnrollment) => ({
  hostId: enrollment.hostId,
  label: enrollment.label,
  role: enrollment.role,
  hostKind: enrollment.hostKind,
  totalSlots: enrollment.totalSlots,
  ownerEligible: enrollment.ownerEligible,
  scope: enrollment.scope,
  keyFingerprint: enrollment.keyFingerprint,
  status: enrollment.status,
  grantRevision: enrollment.grantRevision,
  grantExpiresAtMs: enrollment.grantExpiresAtMs,
});

export function administration(context: IdentityContext) {
  const { hub } = context;
  return {
    quarantine: () => hub.quarantine(),

    joins: () =>
      hub.openJoins().map((join) => ({
        userCode: join.userCode,
        label: join.label,
        role: join.role,
        hostKind: join.hostKind,
        totalSlots: join.totalSlots,
        requestedScope: join.requestedScope,
        keyFingerprint: join.keyFingerprint,
        encryptionKeyFingerprint: join.encryptionKeyFingerprint,
        status: join.status,
        expiresAtMs: join.expiresAtMs,
      })),

    hosts: () =>
      hub.enrollments().map((enrollment) =>
        hostView({
          ...enrollment,
          label: hub.hostRecord(enrollment.hostId)?.label ?? enrollment.label,
        }),
      ),

    async approve(request: JoinApprovalRequest) {
      const { join } = accepted(
        await hub.approveJoin({
          ...request,
          newHostId: context.random(16).toString("hex"),
          redeemChallenge: context.random(32).toString("base64url"),
          generateLabel: () => generatedHostName(context.random),
        }),
      );
      return {
        status: join.status,
        attempts: join.attempts,
        ...(join.approval
          ? {
              hostId: join.approval.hostId,
              ...(join.approval.label ? { label: join.approval.label } : {}),
              scope: join.approval.scope,
            }
          : {}),
      };
    },

    async changeGrant(request: {
      readonly hostId: string;
      readonly scope: HostScope;
      readonly ownerEligible: boolean;
      readonly actor: string;
    }) {
      const { enrollment } = accepted(await hub.changeHostGrant(request));
      accepted(await hub.propagateGrant(request.hostId));
      return hostView(enrollment);
    },

    async renameHost(hostId: string, label: string) {
      accepted(await hub.renameHost({ hostId, label, nowMs: context.now() }));
      return { hostId, label };
    },

    async revokeHost({ hostId, actor }: { hostId: string; actor: string }) {
      const { alreadyRevoked, revocation } = accepted(
        await hub.revokeHost({ hostId }, "administrator", actor),
      );
      accepted(await hub.propagateGrant(hostId));
      return {
        hostId,
        revokedAtMs: revocation.revokedAtMs,
        alreadyRevoked,
        releasedLeases: revocation.releasedLeases,
      };
    },

    async requestReason({ requestId }: { readonly requestId: string }) {
      const found = hub.findViewerRequest(requestId);
      if (!found.ok) throw new RequestRefusal("recovery-paused", 2_000);
      const request = found.value;
      if (!request) throw new RequestRefusal("not-found");
      const summary = {
        requestId: request.requestId,
        action: request.action,
        workId: request.workId,
        reasonDigest: request.reasonDigest,
      };
      if (request.reasonDigest === null)
        return { ...summary, state: "none" as const };
      const read = await hub.readRequestReason(requestId);
      if (!read.ok) {
        if (
          read.code === "payload-missing" ||
          read.code === "payload-digest-mismatch"
        )
          throw new ReasonEvidenceError(read.code);
        if (read.code === "unavailable" || read.code === "stale-fence")
          throw new RequestRefusal("recovery-paused", 2_000, read);
        throw new RequestRefusal("internal-defect", undefined, read);
      }
      if (!read.value) return { ...summary, state: "none" as const };
      if (read.value.state === "recorded")
        return {
          ...summary,
          state: "recorded" as const,
          text: read.value.text,
        };
      const audit = hub.readRequestReasonRemoval(requestId);
      return {
        ...summary,
        state: "removed" as const,
        ...(audit
          ? { removedBy: audit.actor, removedAtMs: audit.removedAtMs }
          : {}),
      };
    },

    async removeRequestReason({
      requestId,
      actor,
    }: {
      readonly requestId: string;
      readonly actor: string;
    }) {
      const found = hub.findViewerRequest(requestId);
      if (!found.ok) throw new RequestRefusal("recovery-paused", 2_000);
      const request = found.value;
      if (!request) throw new RequestRefusal("not-found");
      const summary = {
        requestId: request.requestId,
        action: request.action,
        workId: request.workId,
        reasonDigest: request.reasonDigest,
      };
      if (request.reasonDigest === null)
        return { ...summary, state: "none" as const, alreadyRemoved: false };
      const { audit } = accepted(
        await hub.prepareRequestReasonRemoval(requestId, actor),
      );
      const purged = accepted(await hub.purgeRequestReason(requestId));
      return {
        ...summary,
        state: "removed" as const,
        alreadyRemoved: !purged.changed,
        removedBy: audit.actor,
        removedAtMs: audit.removedAtMs,
      };
    },
  };
}
