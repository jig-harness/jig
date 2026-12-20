// Scope: the events inside a confirmed history: the reviews, requests and
// requirement changes of a pull, the workflow and scope changes of an issue.
// Each is kept once per revision, and silence about one never drops it.
import type { ApprovalEvidence, DeliveryHistory } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, HubStorageError, type Queries } from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import type { SourceTarget } from "./source-model.ts";
import type { RecordedObservation, SourceObservation } from "./source.ts";

type HistoryEvent = (ApprovalEvidence | DeliveryHistory)["events"][number];
type Fields = Readonly<Record<string, unknown>>;

export function historyOf(input: SourceObservation) {
  switch (input.kind) {
    case "tracker":
      return input.observation.deliveryHistory;
    case "forge":
      return input.observation.approvalEvidence;
    case "ci":
      return undefined;
  }
}

function isKeptEvent(value: unknown): value is HistoryEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    "eventId" in value &&
    typeof value.eventId === "string" &&
    "revision" in value &&
    typeof value.revision === "number"
  );
}

function decodeKeptEvent(details: string): HistoryEvent {
  const stored = parseStoredJson(details);
  const event =
    typeof stored === "object" && stored !== null && "event" in stored
      ? stored.event
      : undefined;
  if (!isKeptEvent(event))
    throw new HubStorageError("invalid-database", "invalid stored event");
  return event;
}

/** Each event kept for a target, at its highest revision. */
export function keptEvents(
  tx: Queries,
  { partition, target }: SourceTarget,
  source: string,
) {
  const rows = tx.all<{ details: string }>(
    sql`SELECT details FROM observation
      WHERE p=${partition} AND binding=${target} AND source=${source} ORDER BY revision`,
  );
  return new Map(
    rows.map(({ details }): [string, HistoryEvent] => {
      const event = decodeKeptEvent(details);
      return [event.eventId, event];
    }),
  );
}

/** A correction to a review moves its time and nothing else. One to a delivery
 * event may restate it, but not what kind of event it is. */
function mayCorrect(event: HistoryEvent, name: string): boolean {
  return "eventKind" in event ? name !== "eventKind" : name === "occurredAtMs";
}

/** Whether two statements of one event cannot both hold. A null names
 * something the source can no longer report, which contradicts nothing. */
function contradicts(kept: HistoryEvent, event: HistoryEvent): boolean {
  if (event.revision < kept.revision) return true;
  const corrected = event.revision > kept.revision;
  const was: Fields = { ...kept };
  const is: Fields = { ...event };
  return Object.keys({ ...was, ...is })
    .filter((name) => name !== "revision")
    .filter((name) => !corrected || !mayCorrect(event, name))
    .filter((name) => was[name] !== null && is[name] !== null)
    .some(
      (name) =>
        canonicalJson(was[name] ?? null) !== canonicalJson(is[name] ?? null),
    );
}

/** Compare a report with what trusted reads kept using the same rules as
 * a correction from a trusted read. */
export function contradictsConfirmedHistory(
  tx: Queries,
  { partition, target }: SourceTarget,
  source: string,
  events: readonly HistoryEvent[],
): boolean {
  return events.some((event) => {
    const row = first<{ details: string }>(
      tx,
      sql`SELECT details FROM observation WHERE p=${partition}
        AND source=${source} AND event_id=${canonicalJson([target, event.eventId])}
        ORDER BY revision DESC LIMIT 1`,
    );
    return (
      row !== undefined && contradicts(decodeKeptEvent(row.details), event)
    );
  });
}

/** Keep the events of a confirmed history, and say whether it is disputed: it
 * contradicts an event kept before, or calls itself complete without one. The
 * kept event stays, so only a read that accounts for it settles the dispute. */
export function foldHistory(
  tx: Queries,
  { partition, target, input }: RecordedObservation,
): boolean {
  const history = input.trust === "trusted" ? historyOf(input) : undefined;
  if (!history) return false;
  const source = `${input.kind}-history`;
  const kept = keptEvents(tx, { partition, target }, source);
  const reported = new Set(history.events.map(({ eventId }) => eventId));
  let disputed =
    history.coverage === "complete" &&
    [...kept.keys()].some((eventId) => !reported.has(eventId));
  for (const event of history.events) {
    const prior = kept.get(event.eventId);
    if (prior && contradicts(prior, event)) {
      disputed = true;
      continue;
    }
    if (prior?.revision === event.revision) continue;
    kept.set(event.eventId, event);
    tx.run(sql`INSERT INTO observation
        (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,external_actor_id,details)
      VALUES (${partition},${source},${canonicalJson([target, event.eventId])},${event.revision},
        ${target},${event.occurredAtMs},${input.observation.observedAtMs},${history.coverage},
        ${"actorId" in event ? event.actorId : null},${canonicalJson({ version: 1, event: { ...event } })})`);
  }
  return disputed;
}
