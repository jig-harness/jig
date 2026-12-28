// Scope: the approval events that a Hub keeps of a pull request.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import { keptEvents } from "./source-history.ts";
import type { SourceItemRef } from "./source-model.ts";

/** The approval events kept for a pull request, oldest first. They are not
 * `whole` once one that its current report names has been trimmed. */
export function approvalEventsOf(
  db: Queries,
  { partition, item }: SourceItemRef,
) {
  const kept = keptEvents(db, { partition, target: item }, "forge-history");
  const reported = db.all<{ event_id: string }>(
    sql`SELECT json_extract(e.value,'$.eventId') AS event_id
      FROM (SELECT details FROM observation WHERE p=${partition} AND source='forge'
        AND event_id=${`trusted:${item}`} ORDER BY revision DESC LIMIT 1) AS o,
      json_each(o.details,'$.observation.approvalEvidence.events') AS e`,
  );
  return {
    events: [...kept.values()]
      .filter((event) => !("eventKind" in event))
      .sort((a, b) => a.occurredAtMs - b.occurredAtMs),
    whole: reported.every(({ event_id }) => kept.has(event_id)),
  };
}
