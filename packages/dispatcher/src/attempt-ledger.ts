// Scope: deterministic attempt ledger enforcing at-most-once execution per
// attempt key, in-flight payer pinning across live policy changes, drain/
// reconciliation blocking on interrupted launches, structured run receipts,
// and redacted versioned canary evidence.
import { createHash } from "node:crypto";
import {
  type AntigravityRoutePolicy,
  type BillingRouteKind,
  evaluateAntigravityAdmission,
  type ExecutionOutcomeClass,
  hasRawOAuthSecret,
  type HostContext,
  type InterpretedExecution,
  type RecordedQuotaReset,
  type RecordedUsage,
  redactOAuthSecrets,
  redactSummaryText,
  type WorkloadAdmissionRequest,
} from "./antigravity-adapter.ts";

export interface PinnedPayer {
  readonly routeId: "antigravity";
  readonly billingRoute: BillingRouteKind;
  readonly opaqueSeatHandle: string;
  readonly seatGrantRevision: number;
  readonly profileDir: string;
  readonly model: string;
  readonly repo: string;
  readonly stage: string;
}

export interface RunReceipt {
  readonly receiptId: string;
  readonly workId: string;
  readonly attempt: number;
  readonly idempotencyKey: string;
  readonly chosenRoute: "antigravity";
  readonly effectiveBillingRoute: "personal-seat";
  readonly opaqueSeatHandle: string;
  readonly repo: string;
  readonly stage: string;
  readonly model: string;
  readonly outcome: ExecutionOutcomeClass;
  readonly summary: string;
  readonly structuredResultDigest: string | null;
  readonly usage: RecordedUsage | null;
  readonly quotaReset: RecordedQuotaReset | null;
  readonly recordedAtMs: number;
}

export interface AttemptEntry {
  readonly workId: string;
  readonly attempt: number;
  readonly idempotencyKey: string;
  readonly state: "in-flight" | "interrupted-uncertain" | "completed";
  readonly pinnedPayer: PinnedPayer;
  readonly uncertaintyReason: string | null;
  readonly receipt: RunReceipt | null;
}

export type ReserveResult =
  | { readonly ok: true; readonly entry: AttemptEntry }
  | {
      readonly ok: false;
      readonly code:
        | "duplicate-in-flight"
        | "duplicate-completed"
        | "uncertain-attempt-must-drain"
        | "admission-not-granted";
      readonly reason: string;
      readonly existingPayer?: PinnedPayer;
      readonly existingReceipt?: RunReceipt | null;
    };

export type PayerCheckResult =
  | { readonly ok: true; readonly pinnedPayer: PinnedPayer }
  | {
      readonly ok: false;
      readonly code: "not-found" | "payer-switch-forbidden";
      readonly reason: string;
    };

export interface AttemptLedger {
  reserve(
    request: WorkloadAdmissionRequest,
    policy: AntigravityRoutePolicy,
    host: HostContext,
  ): ReserveResult;
  get(
    workId: string,
    attempt: number,
    idempotencyKey: string,
  ): AttemptEntry | undefined;
  verifyInFlightPayer(
    workId: string,
    attempt: number,
    idempotencyKey: string,
    proposedRoute: string,
    proposedSeatHandle: string,
    proposedBillingRoute?: BillingRouteKind,
    proposedProfileDir?: string,
    proposedGrantRevision?: number,
  ): PayerCheckResult;
  markInterrupted(
    workId: string,
    attempt: number,
    idempotencyKey: string,
    reason: string,
  ): void;
  settle(
    workId: string,
    attempt: number,
    idempotencyKey: string,
    interpreted: InterpretedExecution,
    recordedAtMs: number,
  ): RunReceipt | null;
}

function keyOf(
  workId: string,
  attempt: number,
  idempotencyKey: string,
): string {
  return JSON.stringify([workId, attempt, idempotencyKey]);
}

function duplicateResult(existing: AttemptEntry): ReserveResult {
  return existing.state === "completed"
    ? {
        ok: false,
        code: "duplicate-completed",
        reason:
          "attempt or idempotency key already settled; returning recorded receipt without starting duplicate work or charging a second account",
        existingPayer: existing.pinnedPayer,
        existingReceipt: existing.receipt,
      }
    : {
        ok: false,
        code: "duplicate-in-flight",
        reason:
          "attempt or idempotency key is already in flight or uncertain; retry cannot start duplicate work or charge a second account",
        existingPayer: existing.pinnedPayer,
        existingReceipt: existing.receipt,
      };
}

function findBlockingEntry(
  entries: Iterable<AttemptEntry>,
  request: WorkloadAdmissionRequest,
): ReserveResult | null {
  for (const other of entries) {
    if (
      other.idempotencyKey === request.idempotencyKey ||
      (other.workId === request.workId && other.attempt === request.attempt)
    )
      return duplicateResult(other);
    if (other.workId === request.workId && other.state !== "completed")
      return {
        ok: false,
        code: "uncertain-attempt-must-drain",
        reason: `work ${request.workId} has ${other.state} attempt ${other.attempt}; drain or reconcile it before claiming another seat`,
        existingPayer: other.pinnedPayer,
      };
    if (
      other.workId === request.workId &&
      other.state === "completed" &&
      other.receipt?.outcome === "success"
    )
      return duplicateResult(other);
  }
  return null;
}

export function createAttemptLedger(): AttemptLedger {
  const entries = new Map<string, AttemptEntry>();

  return {
    reserve(request, policy, host) {
      const key = keyOf(
        request.workId,
        request.attempt,
        request.idempotencyKey,
      );
      const existing = entries.get(key);
      if (existing !== undefined) return duplicateResult(existing);
      const blocked = findBlockingEntry(entries.values(), request);
      if (blocked !== null) return blocked;
      const admission = evaluateAntigravityAdmission(request, policy, host);
      if (admission.decision !== "admit") {
        return {
          ok: false,
          code: "admission-not-granted",
          reason: admission.explanation,
        };
      }
      const entry: AttemptEntry = {
        workId: request.workId,
        attempt: request.attempt,
        idempotencyKey: request.idempotencyKey,
        state: "in-flight",
        pinnedPayer: {
          routeId: "antigravity",
          billingRoute: admission.billingRoute,
          opaqueSeatHandle: admission.opaqueSeatHandle,
          seatGrantRevision: admission.seatGrantRevision,
          profileDir: admission.launchSpec.profileDir,
          model: request.model,
          repo: request.repo,
          stage: request.stage,
        },
        uncertaintyReason: null,
        receipt: null,
      };
      entries.set(key, entry);
      return { ok: true, entry };
    },

    get: (workId, attempt, idempotencyKey) =>
      entries.get(keyOf(workId, attempt, idempotencyKey)),

    verifyInFlightPayer(
      workId,
      attempt,
      idempotencyKey,
      proposedRoute,
      proposedSeatHandle,
      proposedBillingRoute = "personal-seat",
      proposedProfileDir,
      proposedGrantRevision,
    ) {
      const entry = entries.get(keyOf(workId, attempt, idempotencyKey));
      if (entry === undefined)
        return { ok: false, code: "not-found", reason: "attempt not found" };
      if (entry.state !== "in-flight")
        return {
          ok: false,
          code: "payer-switch-forbidden",
          reason: `attempt is ${entry.state}, not in-flight, and cannot be launched or switched`,
        };
      const matches =
        proposedRoute === entry.pinnedPayer.routeId &&
        proposedSeatHandle === entry.pinnedPayer.opaqueSeatHandle &&
        proposedBillingRoute === entry.pinnedPayer.billingRoute &&
        (proposedProfileDir === undefined ||
          proposedProfileDir === entry.pinnedPayer.profileDir) &&
        (proposedGrantRevision === undefined ||
          proposedGrantRevision === entry.pinnedPayer.seatGrantRevision);
      if (!matches)
        return {
          ok: false,
          code: "payer-switch-forbidden",
          reason:
            "disabling or changing routing policy cannot switch payer, billing route, profile, or seat grant on an in-flight attempt",
        };
      return { ok: true, pinnedPayer: entry.pinnedPayer };
    },

    markInterrupted(workId, attempt, idempotencyKey, reason) {
      const key = keyOf(workId, attempt, idempotencyKey);
      const entry = entries.get(key);
      if (entry === undefined || entry.state === "completed") return;
      entries.set(key, {
        ...entry,
        state: "interrupted-uncertain",
        uncertaintyReason: redactSummaryText(reason),
      });
    },

    settle(workId, attempt, idempotencyKey, interpreted, recordedAtMs) {
      const key = keyOf(workId, attempt, idempotencyKey);
      const entry = entries.get(key);
      if (entry === undefined) return null;
      if (entry.state === "completed" && entry.receipt !== null)
        return entry.receipt;
      const receiptId = `rcpt-${createHash("sha256")
        .update(`${key}:${recordedAtMs}:${interpreted.outcome}`, "utf8")
        .digest("hex")
        .slice(0, 16)}`;
      const receipt: RunReceipt = {
        receiptId,
        workId,
        attempt,
        idempotencyKey,
        chosenRoute: "antigravity",
        effectiveBillingRoute: "personal-seat",
        opaqueSeatHandle: entry.pinnedPayer.opaqueSeatHandle,
        repo: entry.pinnedPayer.repo,
        stage: entry.pinnedPayer.stage,
        model: entry.pinnedPayer.model,
        outcome: interpreted.outcome,
        summary: redactSummaryText(interpreted.summary),
        structuredResultDigest: interpreted.structuredResultDigest,
        usage: interpreted.usage,
        quotaReset: interpreted.quotaReset,
        recordedAtMs,
      };
      entries.set(key, {
        ...entry,
        state: "completed",
        uncertaintyReason: null,
        receipt,
      });
      return receipt;
    },
  };
}

export interface CanaryEvidenceInput {
  readonly receipt: RunReceipt;
  readonly hubReleaseVersion: string;
  readonly harnessVersion: string;
  readonly cliVersion: string;
  readonly expectedResultSchema: string;
  readonly remainingUncertainty: readonly string[];
}

export interface CanaryEvidenceRecord {
  readonly schema: "jig-antigravity-canary/v1";
  readonly hubReleaseVersion: string;
  readonly harnessVersion: string;
  readonly cliVersion: string;
  readonly chosenRoute: "antigravity";
  readonly model: string;
  readonly approvedScope: { readonly repo: string; readonly stage: string };
  readonly expectedResultSchema: string;
  readonly resultStatus: ExecutionOutcomeClass;
  readonly structuredResultDigest: string | null;
  readonly effectiveBillingRoute: "personal-seat";
  readonly opaqueSeatHandle: string;
  readonly receiptId: string;
  readonly usage: RecordedUsage | null;
  readonly quotaReset: RecordedQuotaReset | null;
  readonly remainingUncertainty: readonly string[];
  readonly recordedAtMs: number;
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) collectStrings(child, out);
  }
}

/**
 * Format a versioned operator-approved canary evidence record, verifying no
 * raw OAuth tokens or private email identities leak outside the installation.
 */
export function formatCanaryEvidence(
  input: CanaryEvidenceInput,
):
  | { readonly ok: true; readonly value: CanaryEvidenceRecord }
  | { readonly ok: false; readonly reason: string } {
  const { receipt } = input;
  const record: CanaryEvidenceRecord = {
    schema: "jig-antigravity-canary/v1",
    hubReleaseVersion: input.hubReleaseVersion,
    harnessVersion: input.harnessVersion,
    cliVersion: input.cliVersion,
    chosenRoute: receipt.chosenRoute,
    model: receipt.model,
    approvedScope: { repo: receipt.repo, stage: receipt.stage },
    expectedResultSchema: input.expectedResultSchema,
    resultStatus: receipt.outcome,
    structuredResultDigest: receipt.structuredResultDigest,
    effectiveBillingRoute: receipt.effectiveBillingRoute,
    opaqueSeatHandle: receipt.opaqueSeatHandle,
    receiptId: receipt.receiptId,
    usage: receipt.usage,
    quotaReset: receipt.quotaReset,
    remainingUncertainty:
      input.remainingUncertainty.length === 0
        ? ["none"]
        : input.remainingUncertainty.map(redactOAuthSecrets),
    recordedAtMs: receipt.recordedAtMs,
  };
  const leaves: string[] = [];
  collectStrings(record, leaves);
  const serialized = JSON.stringify(record);
  if (hasRawOAuthSecret(serialized) || leaves.some(hasRawOAuthSecret))
    return {
      ok: false,
      reason: "canary evidence refused: raw OAuth token detected",
    };
  const emailPattern = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
  if (
    emailPattern.test(serialized) ||
    leaves.some((leaf) => emailPattern.test(leaf))
  )
    return {
      ok: false,
      reason:
        "canary evidence refused: private email identity must remain in the installation",
    };
  return { ok: true, value: record };
}
