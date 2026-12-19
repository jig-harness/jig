import type {
  ApprovalEvidence,
  ForgeObservation,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, safeInteger } from "./connection.ts";
import { canonicalJson } from "./records.ts";

type Occurrence = ApprovalEvidence["events"][number];

interface Lifecycle {
  identity: string;
  submitted?: number;
  withdrawn?: number;
}

function recordOccurrence(records: Map<string, Lifecycle>, event: Occurrence) {
  if (event.action === "requirements-changed") return true;
  const review = "reviewId" in event;
  const key = review
    ? `review:${event.reviewId}`
    : `request:${event.requestId}`;
  const identity = canonicalJson([
    event.reviewerId,
    event.reviewerKind,
    review ? event.reviewedHeadSha : event.requestedHeadSha,
  ]);
  const record = records.get(key) ?? { identity };
  if (record.identity !== identity) return false;
  if (!updateLifecycle(record, event)) return false;
  records.set(key, record);
  return true;
}

function updateLifecycle(
  record: Lifecycle,
  event: Exclude<Occurrence, { action: "requirements-changed" }>,
) {
  const review = "reviewId" in event;
  if (
    event.action === "dismissed" ||
    event.action === "superseded" ||
    event.action === "request-removed"
  ) {
    record.withdrawn = Math.min(
      record.withdrawn ?? Infinity,
      event.occurredAtMs,
    );
  } else {
    if (
      record.submitted !== undefined ||
      (review &&
        (event.actorId !== event.reviewerId ||
          event.actorKind !== event.reviewerKind))
    )
      return false;
    record.submitted = event.occurredAtMs;
  }
  return true;
}

function validHistory(history: ApprovalEvidence, observed: number) {
  if (!validSnapshot(history, observed)) return false;
  const seen = new Set<string>();
  const records = new Map<string, Lifecycle>();
  for (const event of history.events) {
    if (seen.has(event.eventId) || event.occurredAtMs > observed) return false;
    seen.add(event.eventId);
    if (!recordOccurrence(records, event)) return false;
  }
  for (const record of records.values()) {
    if (
      record.submitted === undefined
        ? history.coverage === "complete"
        : record.submitted > (record.withdrawn ?? Infinity)
    )
      return false;
  }
  return true;
}

function validSnapshot(history: ApprovalEvidence, observed: number): boolean {
  const page = history.historySnapshot;
  if (
    page &&
    (history.coverage !== "partial" ||
      page.page >= page.totalPages ||
      page.complete !== (page.page === page.totalPages - 1))
  )
    return false;
  if ((history.decisionChangedAtMs ?? 0) > observed) return false;
  return true;
}

function identity({ revision, occurredAtMs, ...fields }: Occurrence) {
  return canonicalJson(fields);
}

// Called inside the observation transaction. A refusal rolls back the batch.
// Keep connector corrections apart from trusted decisions. Indexed lookups
// bound the work per event even when the pull has years of observations.
export function recordConnectorApprovals(
  tx: Queries,
  partition: string,
  observation: ForgeObservation,
): boolean {
  const evidence = observation.approvalEvidence;
  if (!evidence) return true;
  if (!validHistory(evidence, observation.observedAtMs)) return false;
  const binding = canonicalJson(["pull", observation.prNumber]);
  return evidence.events.every((event) =>
    recordApproval(tx, partition, binding, observation.prNumber, event),
  );
}
function recordApproval(
  tx: Queries,
  partition: string,
  binding: string,
  prNumber: number,
  event: Occurrence,
) {
  const entity = canonicalJson([prNumber, event.eventId]);
  const body = identity(event);
  const prior = first<{
    revision: bigint;
    body: string;
    occurred_ms: bigint;
  }>(
    tx,
    sql`
        SELECT revision,body,occurred_ms FROM event_record
        WHERE p=${partition} AND family='connector-approval' AND entity=${entity}
        ORDER BY revision DESC LIMIT 1`,
  );
  if (prior) {
    if (prior.body !== body) return false;
    const revision = safeInteger(prior.revision, "approval revision", 1);
    if (revision > event.revision) return true;
    if (revision === event.revision) {
      if (
        safeInteger(prior.occurred_ms, "approval time") !== event.occurredAtMs
      )
        return false;
      return true;
    }
  }
  tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
      VALUES (${partition},'connector-approval',${entity},${event.revision},${binding},${event.occurredAtMs},${body})`);
  return true;
}
