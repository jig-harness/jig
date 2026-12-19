/**
 * Pure builders for durable Inbox decision metadata
 * (`InboxDecisionMetadata`): durable question identifiers, option versions,
 * target receivers, authenticated actor metadata, supporting evidence lines,
 * and separate send-submission vs station-receipt outcome tracking.
 *
 * Keeps existing permission and confirmation guarantees intact while letting
 * both snapshot readers and act/confirmation flows bind answers to exact
 * question occurrences and option sets.
 */
import { createHash } from "node:crypto";
import type { LineDecision, LineNeed } from "./dashboard-contract.ts";
import type {
  InboxActorMetadata,
  InboxDecisionMetadata,
  InboxReceiptStatus,
  InboxReceiver,
  InboxSubmissionStatus,
} from "./dashboard-relay-contract.ts";

/** The lower-case hex SHA-256 of `value`'s UTF-8 bytes. */
function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Context describing the need and host that owns a decision. */
export interface InboxDecisionContext {
  readonly repo: string;
  readonly target: string;
  readonly pr: number | null;
  readonly reason: string;
  readonly concluded?: string | null;
  readonly host?: string | null;
  readonly hostName?: string | null;
}

/**
 * Derive a durable, deterministic question identifier for one parked or
 * station-framed decision occurrence. Stable across snapshot refreshes for
 * the same occurrence; changes if the decision is re-framed or re-parked.
 */
export function durableQuestionId(input: {
  readonly repo: string;
  readonly target: string;
  readonly key: string;
  readonly digest?: string;
  readonly parkedAt?: string;
}): string {
  const canonical = JSON.stringify([
    input.repo.trim().toLowerCase(),
    input.target.trim(),
    input.key.trim(),
    input.digest ?? null,
    input.parkedAt ?? null,
  ]);
  return `q_${sha256(canonical).slice(0, 16)}`;
}

/**
 * Derive a deterministic option-version fingerprint over the decision's
 * framing digest and presented options (ids, names, changes, costs, order).
 */
export function optionVersionOf(decision: LineDecision): string {
  const payload = JSON.stringify({
    digest: decision.digest ?? null,
    options: (decision.options ?? []).map((o, idx) => ({
      id: o.id ?? null,
      number: o.number ?? idx + 1,
      name: o.name,
      changes: o.changes,
      costs: o.costs,
      recommended: o.recommended,
    })),
  });
  return `opt_${sha256(payload).slice(0, 16)}`;
}

function receiverOf(
  decision: LineDecision,
  ctx: InboxDecisionContext,
): InboxReceiver {
  const hostMeta = {
    ...(ctx.host === undefined ? {} : { host: ctx.host }),
    ...(ctx.hostName === undefined ? {} : { hostName: ctx.hostName }),
  };
  if (decision.answer !== undefined) {
    return {
      station: decision.answer.station,
      address: decision.answer.address,
      ...hostMeta,
    };
  }
  const suffix =
    ctx.pr !== null ? `#${ctx.pr}` : `#${ctx.target.replace(/^#/, "")}`;
  return {
    station: "park",
    address: `drive@${ctx.repo}${suffix}`,
    ...hostMeta,
  };
}

function extractEvidenceLines(
  decision: LineDecision,
  ctx: InboxDecisionContext,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (line: string | null | undefined) => {
    const trimmed = line?.trim() ?? "";
    if (trimmed === "" || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  // Extract explicit `## Evidence` or `## Context` sections from decision lines when present.
  let inEvidence = false;
  for (const raw of decision.lines) {
    const line = raw.trim();
    if (line.startsWith("## ")) {
      const heading = line.slice(3).trim().toLowerCase();
      inEvidence =
        heading === "evidence" || heading === "context" || heading === "why";
      continue;
    }
    if (inEvidence && line !== "") add(line);
  }
  if (out.length === 0) {
    add(ctx.concluded);
    add(ctx.reason);
  }
  return out;
}

function submissionStatusOf(
  decision: LineDecision,
  optionVersion: string,
): InboxSubmissionStatus {
  const latest = decision.answers?.at(-1);
  if (latest !== undefined) {
    const actor: InboxActorMetadata = {
      viewerLogin: null,
      forgeLogin: latest.author,
    };
    return {
      state: "submitted",
      at: latest.at,
      optionId: null,
      optionName: latest.choice?.option ?? null,
      optionVersion: latest.stale?.digest ?? optionVersion,
      actor,
      reference: latest.url,
      detail: latest.note ?? null,
    };
  }
  if (decision.acted !== undefined) {
    const actor: InboxActorMetadata = {
      viewerLogin: null,
      forgeLogin: decision.acted.author,
    };
    return {
      state: "submitted",
      at: null,
      optionId: null,
      optionName: decision.acted.option,
      optionVersion,
      actor,
      reference: decision.acted.answer ?? null,
      detail: decision.acted.detail,
    };
  }
  return {
    state: "not-sent",
    at: null,
    optionId: null,
    optionName: null,
    optionVersion,
    actor: null,
    reference: null,
    detail: null,
  };
}

function receiptStatusOf(decision: LineDecision): InboxReceiptStatus {
  if (decision.acted !== undefined) {
    const actor: InboxActorMetadata = {
      viewerLogin: null,
      forgeLogin: decision.acted.author,
    };
    const outcome = decision.acted.outcome;
    const state =
      outcome === "done"
        ? "acted"
        : outcome === "held"
          ? "held"
          : outcome === "refused"
            ? "refused"
            : "received";
    return {
      state,
      at: null,
      outcome,
      actor,
      detail: decision.acted.detail,
    };
  }
  if (decision.answerState === "stale") {
    return {
      state: "expired",
      at: null,
      outcome: "expired",
      actor: null,
      detail: "answer targeted an earlier decision framing",
    };
  }
  return {
    state: "awaiting-receipt",
    at: null,
    outcome: null,
    actor: null,
    detail: decision.unread ?? null,
  };
}

function stampedReceiver(
  receiver: InboxReceiver,
  ctx: InboxDecisionContext,
): InboxReceiver {
  return {
    ...receiver,
    ...(receiver.host == null && ctx.host != null ? { host: ctx.host } : {}),
    ...(receiver.hostName == null && ctx.hostName != null
      ? { hostName: ctx.hostName }
      : {}),
  };
}

/** Build durable `InboxDecisionMetadata` for one decision on a need. */
export function buildInboxMetadata(
  decision: LineDecision,
  ctx: InboxDecisionContext,
): InboxDecisionMetadata {
  const questionId =
    decision.inbox?.questionId ??
    durableQuestionId({
      repo: ctx.repo,
      target: ctx.target,
      key: decision.key,
      ...(decision.digest === undefined ? {} : { digest: decision.digest }),
      ...(decision.parkedAt === undefined
        ? {}
        : { parkedAt: decision.parkedAt }),
    });
  const optionVersion =
    decision.inbox?.optionVersion ?? optionVersionOf(decision);
  const receiver = stampedReceiver(
    decision.inbox?.receiver ?? receiverOf(decision, ctx),
    ctx,
  );
  const submission =
    decision.inbox?.submission ?? submissionStatusOf(decision, optionVersion);
  const receipt = decision.inbox?.receipt ?? receiptStatusOf(decision);
  const actor =
    decision.inbox?.actor ?? submission.actor ?? receipt.actor ?? null;
  const evidence =
    decision.inbox?.evidence ?? extractEvidenceLines(decision, ctx);
  return {
    questionId,
    optionVersion,
    receiver,
    actor,
    evidence,
    submission,
    receipt,
  };
}

/** Enrich all decisions of a `LineNeed` with durable `inbox` metadata (preserving any existing `inbox`). */
export function withNeedInboxMetadata(need: LineNeed): LineNeed {
  if (need.decisions.length === 0) return need;
  const ctx: InboxDecisionContext = {
    repo: need.repo,
    target: need.target,
    pr: need.pr,
    reason: need.reason,
    ...(need.concluded === undefined ? {} : { concluded: need.concluded }),
    ...(need.host === undefined ? {} : { host: need.host }),
    ...(need.hostName === undefined ? {} : { hostName: need.hostName }),
  };
  return {
    ...need,
    decisions: need.decisions.map((decision) => ({
      ...decision,
      inbox: buildInboxMetadata(decision, ctx),
    })),
  };
}
