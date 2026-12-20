import type {
  DeliveryHistory,
  TrackerObservation,
  WorkflowTransition,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import { canonicalJson } from "./records.ts";

function validEvents(
  history: DeliveryHistory,
  observation: TrackerObservation,
) {
  const ids = new Set<string>();

  for (const event of history.events) {
    if (ids.has(event.eventId) || event.occurredAtMs > observation.observedAtMs)
      return false;
    ids.add(event.eventId);
    if (event.eventKind === "scope") {
      const pulls = event.requiredPulls.map(canonicalJson);
      if (new Set(pulls).size !== pulls.length) return false;
    }
  }
  return (
    history.coverage !== "complete" ||
    validTransitions(history, observation.state)
  );
}
function validTransitions(history: DeliveryHistory, state: string) {
  const times = new Set<number>();
  let latest: WorkflowTransition | undefined;
  for (const event of history.events) {
    if (event.eventKind === "workflow") {
      if (times.has(event.occurredAtMs)) return false;
      times.add(event.occurredAtMs);
      if (!latest || latest.occurredAtMs < event.occurredAtMs) latest = event;
    }
  }
  return latest?.state === state;
}

// The enclosing source transaction keeps the original coverage claim and
// rolls back on conflict. A later omission never removes an earlier event.
export function recordConnectorTrackerHistory(
  tx: Queries,
  partition: string,
  observation: TrackerObservation,
): boolean {
  const history = observation.deliveryHistory;
  if (!history) return true;
  if (!observation.namespace || !validEvents(history, observation))
    return false;
  const binding = canonicalJson([observation.namespace, observation.itemId]);
  const namespace = observation.namespace;
  return history.events.every((event) => {
    const entity = canonicalJson([
      namespace,
      observation.itemId,
      event.eventId,
    ]);
    const body = canonicalJson(event);
    const previous = first<{ revision: bigint; body: string; kind: string }>(
      tx,
      sql`
      SELECT revision,body,json_extract(body,'$.eventKind') AS kind FROM event_record
      WHERE p=${partition} AND family='connector-history' AND entity=${entity}
      ORDER BY revision DESC LIMIT 1`,
    );
    if (previous) {
      if (previous.kind !== event.eventKind) return false;
      const revision = storedInteger(previous.revision, "delivery revision", 1);
      if (revision === event.revision && previous.body !== body) return false;
      if (revision >= event.revision) return true;
    }
    tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
      VALUES (${partition},'connector-history',${entity},${event.revision},${binding},${event.occurredAtMs},${body})`);
    return true;
  });
}
