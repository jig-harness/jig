import {
  isApprovalReviewEvent,
  isApprovalRequestEvent,
  type ApprovalEvidence,
  type ForgeObservation,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  first,
  type Queries,
  HubStorageError,
  storedInteger,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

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

export function validHistory(history: ApprovalEvidence, observed: number) {
  if (!validSnapshot(history, observed)) return false;
  const seen = new Set<string>();
  for (const event of history.events) {
    if (seen.has(event.eventId) || event.occurredAtMs > observed) return false;
    seen.add(event.eventId);
  }
  return validLifecycle(history.events, history.coverage === "complete");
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
  const groups = new Map<string, Occurrence[]>();
  for (const event of evidence.events) {
    const binding = lifecycleBinding(observation.prNumber, event);
    const events = groups.get(binding) ?? [];
    events.push(event);
    groups.set(binding, events);
  }
  for (const [binding, events] of groups) {
    if (!retainedOrderValid(tx, partition, binding, events)) return false;
    for (const event of events) {
      if (!recordApproval(tx, partition, binding, observation.prNumber, event))
        return false;
    }
  }
  return true;
}

function lifecycleBinding(pr: number, event: Occurrence) {
  if ("reviewId" in event) return canonicalJson([pr, "review", event.reviewId]);
  if ("requestId" in event)
    return canonicalJson([pr, "request", event.requestId]);
  return canonicalJson([pr, "requirements", event.eventId]);
}

interface StoredOccurrence {
  body: string;
  revision: bigint;
  occurred_ms: bigint;
}

function readOccurrence(row: StoredOccurrence) {
  const fields = parseStoredJson(row.body);
  if (!fields || typeof fields !== "object")
    throw new HubStorageError("invalid-database", "invalid approval fields");
  const event = {
    ...fields,
    revision: storedInteger(row.revision, "approval revision", 1),
    occurredAtMs: storedInteger(row.occurred_ms, "approval time"),
  };
  if (!isApprovalReviewEvent(event) && !isApprovalRequestEvent(event))
    throw new HubStorageError("invalid-database", "invalid retained approval");
  return event;
}

// Merge corrections by event identity before checking the timeline so a
// report can repair both timestamps together, in either delivery order.
function retainedOrderValid(
  tx: Queries,
  partition: string,
  binding: string,
  events: Occurrence[],
) {
  if (events[0]?.action === "requirements-changed") return true;
  const current = new Map(events.map((event) => [event.eventId, event]));
  const prior = tx.all<StoredOccurrence>(sql`
  SELECT body,revision,occurred_ms FROM event_record AS e
  WHERE p=${partition} AND binding=${binding} AND family='connector-approval'
    AND revision=(SELECT MAX(revision) FROM event_record
    WHERE p=e.p AND family=e.family AND entity=e.entity)`);
  for (const row of prior) {
    const event = readOccurrence(row);
    if ((current.get(event.eventId)?.revision ?? 0) < event.revision)
      current.set(event.eventId, event);
  }
  return validLifecycle(current.values());
}

function validLifecycle(events: Iterable<Occurrence>, complete = false) {
  const lifecycle = new Map<string, Lifecycle>();
  for (const event of events) {
    if (!recordOccurrence(lifecycle, event)) return false;
  }
  for (const record of lifecycle.values()) {
    if (
      record.submitted === undefined
        ? complete
        : record.submitted > (record.withdrawn ?? Infinity)
    )
      return false;
  }
  return true;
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
    const revision = storedInteger(prior.revision, "approval revision", 1);
    if (revision > event.revision) return true;
    if (revision === event.revision) {
      if (
        storedInteger(prior.occurred_ms, "approval time") !== event.occurredAtMs
      )
        return false;
      return true;
    }
  }
  tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
      VALUES (${partition},'connector-approval',${entity},${event.revision},${binding},${event.occurredAtMs},${body})`);
  return true;
}
