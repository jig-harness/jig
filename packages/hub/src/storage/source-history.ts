// Scope: the events inside a confirmed history: the reviews, requests and
// requirement changes of a pull, the workflow and scope changes of an issue.
// Each is kept once per revision, and silence about one never drops it.
import type { ApprovalEvidence, DeliveryHistory } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { first, HubStorageError, type Queries } from "./connection.ts";
import { eventsOf, keepFact } from "./measurement/facts.ts";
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

/** Each event kept for a target, at its highest revision. Their names begin with
 * the target's, so this seeks them past the events of every other target. */
export function keptEvents(
  tx: Queries,
  { partition, target }: SourceTarget,
  source: string,
) {
  const rows = tx.all<{ details: string }>(
    sql`SELECT details FROM observation
      WHERE ${eventsOf(partition, source, target)} AND binding=${target}
      ORDER BY revision,event_id`,
  );
  return new Map(
    rows.map(({ details }): [string, HistoryEvent] => {
      const stored = parseStoredJson(details);
      const event =
        typeof stored === "object" && stored !== null && "event" in stored
          ? stored.event
          : undefined;
      if (!isKeptEvent(event))
        throw new HubStorageError("invalid-database", "invalid stored event");
      return [event.eventId, event];
    }),
  );
}

/** The events of a target whose evidence has been trimmed. */
const trimmedEvents = (
  tx: Queries,
  { partition, target }: SourceTarget,
  source: string,
): string[] =>
  tx
    .all<{ id: string }>(
      sql`SELECT DISTINCT json_extract(event_id,'$[1]') AS id FROM trimmed_evidence
        WHERE ${eventsOf(partition, source, target)}`,
    )
    .map(({ id }) => id);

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

function keepEvent(
  tx: Queries,
  { partition, target, input }: RecordedObservation,
  source: string,
  event: HistoryEvent,
  coverage: string,
) {
  return keepFact(
    tx,
    {
      partition,
      source,
      eventId: canonicalJson([target, event.eventId]),
      revision: event.revision,
      binding: target,
      occurredAtMs: event.occurredAtMs,
      observedAtMs: input.observation.observedAtMs,
      coverage,
      externalActorId: "actorId" in event ? event.actorId : null,
      details: { version: 1, event: { ...event } },
    },
    { partial: Object.values(event).includes(null) },
  );
}

/** A complete history confirms an event that only a partial one had named. */
function confirmWhole(
  tx: Queries,
  { partition, target }: SourceTarget,
  source: string,
  coverage: string,
  { eventId, revision }: HistoryEvent,
) {
  if (coverage !== "complete") return;
  tx.run(sql`UPDATE observation SET coverage='complete' WHERE p=${partition} AND source=${source}
    AND event_id=${canonicalJson([target, eventId])} AND revision=${revision}
    AND coverage<>'complete' AND json_extract(details,'$.disputedBy') IS NULL`);
}

/** Keep the range that a trusted read says a pull landed as, at the time the
 * forge gives. Without one the merge stays unknown. */
export function foldLanded(
  tx: Queries,
  { partition, target, input }: RecordedObservation,
) {
  if (input.kind !== "forge" || input.trust !== "trusted") return;
  const { landed, observedAtMs } = input.observation;
  if (!landed) return;
  keepFact(tx, {
    partition,
    source: "forge-landed",
    eventId: canonicalJson([target, landed.eventId]),
    revision: landed.revision,
    binding: target,
    occurredAtMs: landed.occurredAtMs,
    observedAtMs,
    coverage: input.coverage,
    details: { version: 1, landed: { ...landed } },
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
  const known = [
    ...kept.keys(),
    ...trimmedEvents(tx, { partition, target }, source),
  ];
  let disputed =
    history.coverage === "complete" &&
    known.some((eventId) => !reported.has(eventId));
  for (const event of history.events) {
    const prior = kept.get(event.eventId);
    if (prior && contradicts(prior, event)) {
      disputed = true;
      continue;
    }
    if (prior?.revision === event.revision) {
      confirmWhole(tx, { partition, target }, source, history.coverage, event);
      continue;
    }
    const outcome = keepEvent(
      tx,
      { partition, target, input },
      source,
      event,
      history.coverage,
    );
    if (outcome === "stored") kept.set(event.eventId, event);
    else if (outcome !== "repeat" && outcome !== "purged") disputed = true;
  }
  return disputed;
}
