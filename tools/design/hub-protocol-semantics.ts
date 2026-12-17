import { checkApprovalEvidence } from "./hub-approval-evidence.ts";
import { checkViewerApprovals } from "./hub-viewer-approvals.ts";
import { checkReviewPage } from "./hub-review-evidence.ts";
import { checkDeliveryEvidence } from "./hub-protocol-delivery.ts";
import { createHash } from "node:crypto";
import { isRecord } from "../../lib/record.ts";

import { formatAddress, parseAddress } from "../../plugin/shared/address.ts";
import {
  checkParkedDecision,
  DECISION_BYTE_LIMIT,
} from "../../plugin/shared/decisions/park.ts";

export interface SemanticViolation {
  readonly rule: string;
  readonly message: string;
}

function checkTokenWindows(
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  const usage = payload.usage;
  if (!isRecord(usage) || !Array.isArray(usage.tokenBreakdown)) return;
  usage.tokenBreakdown.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const { startedAtMs, endedAtMs } = entry;
    if (
      typeof startedAtMs === "number" &&
      typeof endedAtMs === "number" &&
      endedAtMs < startedAtMs
    ) {
      out.push({
        rule: "token-breakdown-window",
        message: `payload.usage.tokenBreakdown[${index}] has endedAtMs (${endedAtMs}) < startedAtMs (${startedAtMs})`,
      });
    }
  });
}

function checkLeaseRenewAggregate(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (kind !== "lease.renew") return;
  const leases = Array.isArray(payload.leases) ? payload.leases.length : 0;
  const ownerLeases = Array.isArray(payload.ownerLeases)
    ? payload.ownerLeases.length
    : 0;
  const total = leases + ownerLeases;
  if (total < 1 || total > 200) {
    out.push({
      rule: "lease-renew-aggregate-limit",
      message: `lease.renew aggregate count (${total}) must be in 1..200`,
    });
  }
}

function checkReplyRetryConsistency(
  data: Record<string, unknown>,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (!isRecord(data.meta)) return;
  const metaRetry = data.meta.retryMs;
  const payloadRetry = payload.retryMs;
  if (
    typeof metaRetry === "number" &&
    typeof payloadRetry === "number" &&
    metaRetry !== payloadRetry
  ) {
    out.push({
      rule: "retry-ms-mismatch",
      message: `${String(data.kind)} meta.retryMs (${metaRetry}) disagrees with payload.retryMs (${payloadRetry})`,
    });
  }
}

function checkDutyTargetKind(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (kind !== "duty.offered" || !isRecord(payload.target)) return;
  const targetKind = payload.target.dutyKind;
  if (typeof targetKind === "string" && payload.dutyKind !== targetKind) {
    out.push({
      rule: "duty-kind-mismatch",
      message: `duty.offered target.dutyKind (${targetKind}) disagrees with payload.dutyKind (${String(payload.dutyKind)})`,
    });
  }
}

function checkInventoryModeBAttestation(
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (payload.consistencyMode !== "consistent-snapshot") return;
  const att = payload.providerSnapshotAttestation;
  if (!isRecord(att) || att.totalPages !== payload.pageSeq) {
    out.push({
      rule: "inventory-mode-b-attestation-required",
      message:
        "Mode B consistent-snapshot complete: true requires providerSnapshotAttestation with totalPages === pageSeq",
    });
  }
}

function checkInventoryCompletePages(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (kind !== "intake.inventory.submit" || payload.complete !== true) return;
  if (
    typeof payload.totalPages !== "number" ||
    payload.totalPages !== payload.pageSeq
  ) {
    out.push({
      rule: "inventory-complete-total-pages",
      message: `intake.inventory.submit complete: true requires totalPages === pageSeq (${String(payload.pageSeq)})`,
    });
    return;
  }
  checkInventoryModeBAttestation(payload, out);
}

function computeJournalEntryDigest(entry: Record<string, unknown>): string {
  const canonical = JSON.stringify({
    entryKind: entry.entryKind,
    invocationId: entry.invocationId,
    prevDigest: entry.prevDigest,
    recordedAtMs: entry.recordedAtMs,
    reservationId: entry.reservationId,
    seq: entry.seq,
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

function verifyChainLinks(
  chain: readonly unknown[],
  baseSeq: number,
  baseDigest: string,
): Map<number, Record<string, unknown>> | undefined {
  const bySeq = new Map<number, Record<string, unknown>>();
  let expectedSeq = baseSeq + 1;
  let prevDigest = baseDigest;
  for (const raw of chain) {
    if (!isRecord(raw)) return undefined;
    if (raw.seq !== expectedSeq || raw.prevDigest !== prevDigest)
      return undefined;
    if (raw.entryDigest !== computeJournalEntryDigest(raw)) return undefined;
    bySeq.set(expectedSeq, raw);
    prevDigest = String(raw.entryDigest);
    expectedSeq++;
  }
  return bySeq;
}

function matchesBurnAnchor(
  bySeq: ReadonlyMap<number, Record<string, unknown>>,
  baseSeq: number,
  baseDigest: string,
  anchoredSeq: number,
  anchoredDigest: string,
): boolean {
  if (anchoredSeq === baseSeq) return anchoredDigest === baseDigest;
  const atAnchor = bySeq.get(anchoredSeq);
  return atAnchor !== undefined && atAnchor.entryDigest === anchoredDigest;
}

interface ParsedBurnProof {
  readonly baseAnchorSeq: number;
  readonly baseAnchorDigest: string;
  readonly anchoredTipSeq: number;
  readonly anchoredTipDigest: string;
  readonly checkpointTipDigest: string;
  readonly chainProof: readonly unknown[];
}

function parseBurnProofFields(
  ev: Record<string, unknown>,
): ParsedBurnProof | undefined {
  const {
    baseAnchorSeq,
    baseAnchorDigest,
    anchoredTipSeq,
    anchoredTipDigest,
    checkpointTipDigest,
    chainProof,
  } = ev;
  if (
    typeof baseAnchorSeq !== "number" ||
    typeof baseAnchorDigest !== "string" ||
    typeof anchoredTipSeq !== "number" ||
    typeof anchoredTipDigest !== "string" ||
    typeof checkpointTipDigest !== "string" ||
    !Array.isArray(chainProof) ||
    chainProof.length === 0
  ) {
    return undefined;
  }
  return {
    baseAnchorSeq,
    baseAnchorDigest,
    anchoredTipSeq,
    anchoredTipDigest,
    checkpointTipDigest,
    chainProof,
  };
}

function isValidBurnEntry(
  entry: Record<string, unknown> | undefined,
  payload: Record<string, unknown>,
  ev: Record<string, unknown>,
): boolean {
  return (
    entry !== undefined &&
    entry.entryKind === "burned-unused" &&
    entry.reservationId === payload.reservationId &&
    entry.invocationId === payload.invocationId &&
    entry.prevDigest === ev.journalPrevDigest
  );
}

function isBurnBoundsValid(
  parsed: ParsedBurnProof,
  journalSeq: number,
  checkpointSeq: number,
): boolean {
  return (
    parsed.baseAnchorSeq < journalSeq &&
    parsed.baseAnchorSeq <= parsed.anchoredTipSeq &&
    parsed.anchoredTipSeq <= checkpointSeq
  );
}

function checkBurnChainProof(
  payload: Record<string, unknown>,
  ev: Record<string, unknown>,
  journalSeq: number,
  checkpointSeq: number,
  out: SemanticViolation[],
): void {
  const parsed = parseBurnProofFields(ev);
  if (parsed === undefined) return;
  const bySeq = verifyChainLinks(
    parsed.chainProof,
    parsed.baseAnchorSeq,
    parsed.baseAnchorDigest,
  );
  const ok =
    bySeq !== undefined &&
    isBurnBoundsValid(parsed, journalSeq, checkpointSeq) &&
    isValidBurnEntry(bySeq.get(journalSeq), payload, ev) &&
    bySeq.get(checkpointSeq)?.entryDigest === parsed.checkpointTipDigest &&
    matchesBurnAnchor(
      bySeq,
      parsed.baseAnchorSeq,
      parsed.baseAnchorDigest,
      parsed.anchoredTipSeq,
      parsed.anchoredTipDigest,
    );
  if (!ok) {
    out.push({
      rule: "burn-chain-proof-invalid",
      message:
        "local-burn-attestation chainProof must cryptographically link baseAnchorSeq through invocation-bound burned-unused journalSeq and anchoredTipSeq to checkpointSeq",
    });
  }
}

function checkBurnCheckpointOrder(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (kind !== "effect.reconcile" || payload.resolution !== "confirmed-absent")
    return;
  const ev = payload.absenceEvidence;
  if (!isRecord(ev) || ev.kind !== "local-burn-attestation") return;
  const { checkpointSeq, journalSeq } = ev;
  if (typeof checkpointSeq !== "number" || typeof journalSeq !== "number")
    return;
  if (checkpointSeq < journalSeq) {
    out.push({
      rule: "burn-checkpoint-below-journal-seq",
      message: `local-burn-attestation checkpointSeq (${checkpointSeq}) must be >= journalSeq (${journalSeq})`,
    });
    return;
  }
  checkBurnChainProof(payload, ev, journalSeq, checkpointSeq, out);
}

function checkViewerRow(
  row: unknown,
  serverTime: number,
  out: SemanticViolation[],
): void {
  if (!isRecord(row)) return;
  if (isRecord(row.issueRef) && row.issueRef.issueKey !== row.issueKey) {
    out.push({
      rule: "viewer-issue-binding",
      message: "Primary issue key disagrees with scoped issue reference",
    });
  }
  const target = row.mergeTarget;
  if (!isRecord(target)) return;
  if (
    target.repoId !== row.repoId ||
    target.prNumber !== row.prNumber ||
    target.evidenceRevision !== row.evidenceRevision ||
    row.checking !== false ||
    row.mergeReadiness !== "ready" ||
    typeof row.readinessExpiresAtMs !== "number" ||
    row.readinessExpiresAtMs <= serverTime
  ) {
    out.push({
      rule: "viewer-merge-target",
      message: "Merge target requires matching ready evidence and expiry",
    });
  }
}

function matchesReceiver(
  receiver: unknown,
  repo: unknown,
  destination: Record<string, unknown>,
): boolean {
  if (typeof receiver !== "string" || typeof repo !== "string") return false;
  const parsed = parseAddress(receiver);
  if (!parsed.ok || parsed.value.repo !== repo) return false;
  const { station } = parsed.value;
  if (station === "pickup") {
    const issue = destination.issueRef;
    return (
      destination.kind === "issue" &&
      isRecord(issue) &&
      typeof issue.issueKey === "string" &&
      receiver === formatAddress({ station, repo, key: issue.issueKey })
    );
  }
  return (
    (station === "drive" || station === "followup") &&
    destination.kind === "pull" &&
    destination.repoId === repo &&
    receiver ===
      formatAddress({ station, repo, key: String(destination.prNumber) })
  );
}

function checkViewerDecision(item: unknown, out: SemanticViolation[]): void {
  if (!isRecord(item) || !isRecord(item.decision)) return;
  const { destination, framing, occurrenceId, questionDigest } = item.decision;
  if (
    item.category !== "needs-decision" ||
    item.occurrenceId !== occurrenceId ||
    item.questionDigest !== questionDigest ||
    !isRecord(destination) ||
    !matchesReceiver(item.decision.receiver, item.repoId, destination) ||
    !isRecord(framing) ||
    typeof framing.class !== "string" ||
    Buffer.byteLength(JSON.stringify(framing)) > DECISION_BYTE_LIMIT ||
    checkParkedDecision(framing, framing.class).length > 0
  ) {
    out.push({
      rule: "viewer-decision-binding",
      message:
        "Decision requires matching occurrence, digest, receiver, destination and valid framing",
    });
  }
}

function checkViewerEvidence(
  meta: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  const serverTime = Math.max(
    typeof payload.serverTimeMs === "number" ? payload.serverTimeMs : 0,
    isRecord(meta) && typeof meta.serverTimeMs === "number"
      ? meta.serverTimeMs
      : 0,
  );
  checkViewerApprovals(payload, serverTime, out);
  for (const rows of [payload.rows, payload.items, payload.updates]) {
    if (Array.isArray(rows)) {
      for (const row of rows) checkViewerRow(row, serverTime, out);
    }
  }
  checkViewerRow(payload.row, serverTime, out);
  for (const items of [payload.inbox, payload.inboxUpdates]) {
    if (Array.isArray(items)) {
      for (const item of items) checkViewerDecision(item, out);
    }
  }
}

function checkNestedFrames(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  const list =
    kind === "host.batch"
      ? payload.events
      : kind === "host.resync"
        ? payload.activeOffers
        : undefined;
  if (!Array.isArray(list)) return;
  for (const item of list) {
    out.push(...checkSharedRuntimeSemantics(item));
  }
}

export function checkSharedRuntimeSemantics(
  data: unknown,
): readonly SemanticViolation[] {
  const violations: SemanticViolation[] = [];
  checkReviewPage(data, violations);
  if (!isRecord(data) || !isRecord(data.payload)) return violations;
  checkApprovalEvidence(data.kind, data.payload, violations);
  checkDeliveryEvidence(data.kind, data.payload, violations);
  checkViewerEvidence(data.meta, data.payload, violations);
  checkTokenWindows(data.payload, violations);
  checkLeaseRenewAggregate(data.kind, data.payload, violations);
  checkReplyRetryConsistency(data, data.payload, violations);
  checkDutyTargetKind(data.kind, data.payload, violations);
  checkInventoryCompletePages(data.kind, data.payload, violations);
  checkBurnCheckpointOrder(data.kind, data.payload, violations);
  checkNestedFrames(data.kind, data.payload, violations);
  return violations;
}
