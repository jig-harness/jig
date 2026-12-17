import { isRecord } from "../../lib/record.ts";
import { createHash } from "node:crypto";
import type { SemanticViolation } from "./hub-protocol-semantics.ts";

type Fields = Record<string, unknown>;

type SnapshotSlice = {
  digest: string;
  page: number;
  totalPages: number;
  evidence: Fields;
  content: string;
};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  // JSON.stringify returns undefined for values which JSON cannot represent.
  // Snapshot digest inputs treat an omitted optional fact as JSON null.
  return JSON.stringify(value) ?? "null";
}

function snapshotSlice(slice: unknown): SnapshotSlice | undefined {
  if (!isRecord(slice) || slice.coverage !== "partial") return;
  const snapshot = slice.historySnapshot;
  if (!isRecord(snapshot)) return;
  const { snapshotDigest, page, complete, totalPages } = snapshot;
  const valid = [
    typeof snapshotDigest === "string",
    typeof page === "number" && Number.isInteger(page) && page >= 0,
    typeof totalPages === "number" &&
      Number.isInteger(totalPages) &&
      totalPages >= 1 &&
      totalPages <= 1024,
    typeof complete === "boolean" &&
      complete === (Number(page) === Number(totalPages) - 1),
    Number(page) < Number(totalPages),
  ].every(Boolean);
  if (!valid) return;
  return {
    digest: String(snapshotDigest),
    page: Number(page),
    totalPages: Number(totalPages),
    evidence: slice,
    content: canonicalJson(slice),
  };
}

export function approvalHistorySnapshotDigest(
  source: Fields,
  evidence: Fields[],
): string | undefined {
  const first = evidence[0];
  if (!first) return;
  const events = evidence.flatMap((slice) => slice.events);
  if (!events.every(isRecord)) return;
  const eventIds = events.map((event) => event.eventId);
  if (new Set(eventIds).size !== eventIds.length) return;
  const shared = ["baseRef", "forgeDecision", "requirementsDigest"] as const;
  if (
    !evidence.every((slice) =>
      shared.every(
        (key) =>
          canonicalJson(slice[key] ?? null) ===
          canonicalJson(first[key] ?? null),
      ),
    )
  )
    return;
  const canonical = canonicalJson({
    source,
    baseRef: first.baseRef,
    forgeDecision: first.forgeDecision,
    requirementsDigest: first.requirementsDigest ?? null,
    events,
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

/**
 * Checks the retained slices for one approval-history snapshot. Callers must
 * not derive assembled-history conclusions unless this returns true.
 */
export function hasCompleteApprovalHistorySnapshot(
  source: Fields,
  slices: unknown[],
): boolean {
  if (slices.length > 1024) return false;
  const retained = slices.map(snapshotSlice);
  if (!retained.length || retained.some((slice) => slice === undefined))
    return false;
  const first = retained[0];
  if (!first) return false;
  const pages = new Map<number, string>();
  for (const slice of retained) {
    if (
      !slice ||
      slice.digest !== first.digest ||
      slice.totalPages !== first.totalPages
    )
      return false;
    const existing = pages.get(slice.page);
    if (existing !== undefined && existing !== slice.content) return false;
    pages.set(slice.page, slice.content);
  }
  if (pages.size !== first.totalPages) return false;
  const ordered = [...pages.keys()]
    .sort((a, b) => a - b)
    .map((page) => retained.find((slice) => slice?.page === page))
    .filter((slice): slice is SnapshotSlice => slice !== undefined);
  return (
    approvalHistorySnapshotDigest(
      source,
      ordered.map((slice) => slice.evidence),
    ) === first.digest
  );
}

// Request removal and review withdrawal keep the subject's identity.
// A renewal, like a reapproval, starts a new record.
function checkLifecycle(
  kind: "review" | "request",
  events: Fields[],
  complete: boolean,
  out: SemanticViolation[],
): void {
  const submitted = events.filter(
    (event) =>
      !["dismissed", "superseded", "request-removed"].includes(
        String(event.action),
      ),
  );
  const commit = kind === "review" ? "reviewedHeadSha" : "requestedHeadSha";
  const identity = events.map((e) =>
    JSON.stringify([e.reviewerId, e.reviewerKind, e[commit]]),
  );
  if (
    new Set(identity).size > 1 ||
    submitted.length > 1 ||
    (complete && !submitted.length)
  ) {
    out.push({
      rule: `approval-${kind}-identity`,
      message: "Each record has one submission, reviewer and commit",
    });
  }
  const submission = submitted[0];
  if (!submission) return;
  if (kind === "review") checkAuthor(submission, out);
  if (
    events.some(
      (event) => Number(event.occurredAtMs) < Number(submission.occurredAtMs),
    )
  ) {
    out.push({
      rule: `approval-${kind}-order`,
      message: "A withdrawal cannot precede submission",
    });
  }
}

function checkAuthor(submission: Fields, out: SemanticViolation[]): void {
  if (
    submission.actorId !== submission.reviewerId ||
    submission.actorKind !== submission.reviewerKind
  ) {
    out.push({
      rule: "approval-review-actor",
      message: "A submission must name the reviewer as author",
    });
  }
}

function checkHistory(
  evidence: unknown,
  observedAtMs: unknown,
  out: SemanticViolation[],
): void {
  if (!isRecord(evidence) || !Array.isArray(evidence.events)) return;
  const snapshot = evidence.historySnapshot;
  if (isRecord(snapshot)) {
    const page = snapshot.page;
    const totalPages = snapshot.totalPages;
    if (
      typeof page !== "number" ||
      typeof totalPages !== "number" ||
      !Number.isInteger(page) ||
      !Number.isInteger(totalPages) ||
      typeof snapshot.complete !== "boolean" ||
      evidence.coverage !== "partial" ||
      page < 0 ||
      totalPages < 1 ||
      page >= totalPages ||
      snapshot.complete !== (page === totalPages - 1)
    ) {
      out.push({
        rule: "approval-history-snapshot",
        message:
          "A paged history must remain partial and have one bounded final page",
      });
    }
  }
  const events = evidence.events.filter(isRecord);
  if (new Set(events.map((event) => event.eventId)).size !== events.length) {
    out.push({
      rule: "approval-event-identity",
      message: "A report may include each event once",
    });
  }
  const times = [
    evidence.decisionChangedAtMs,
    ...events.map((event) => event.occurredAtMs),
  ];
  if (times.some((time) => Number(time) > Number(observedAtMs))) {
    out.push({
      rule: "approval-event-time",
      message: "An event cannot occur after it was observed",
    });
  }
  checkApprovalLifecycles(events, evidence.coverage === "complete", out);
}

export function checkApprovalLifecycles(
  events: Fields[],
  complete: boolean,
  out: SemanticViolation[],
): void {
  for (const kind of ["review", "request"] as const) {
    const histories = new Map<string, Fields[]>();
    for (const event of events) {
      const id = event[`${kind}Id`];
      if (typeof id !== "string") continue;
      const history = histories.get(id) ?? [];
      history.push(event);
      histories.set(id, history);
    }
    for (const history of histories.values()) {
      checkLifecycle(kind, history, complete, out);
    }
  }
}

export function checkApprovalEvidence(
  kind: unknown,
  payload: Fields,
  out: SemanticViolation[],
): void {
  if (kind === "forge.observed" && Array.isArray(payload.observations)) {
    for (const observation of payload.observations) {
      if (isRecord(observation))
        checkHistory(
          observation.approvalEvidence,
          observation.observedAtMs,
          out,
        );
    }
  }
  if (isRecord(payload.row) && isRecord(payload.row.approval)) {
    checkHistory(
      payload.approvalHistory,
      payload.row.approval.observedAtMs,
      out,
    );
  }
}
