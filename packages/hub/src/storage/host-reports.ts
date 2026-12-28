// Scope: finding a host's newest status report without reading all it ever sent.
import { sql } from "drizzle-orm/sql";
import { hostPartition } from "./records.ts";

/** The last report of each process of a host, as `o`. It steps from process to
 * process by key, because a host's reports of a month are thousands. A process
 * numbers its reports, so its last one has the greatest revision, also when the
 * hub's clock was set back in between. `without` leaves one report out, so the
 * reports are read as they stood before it was written. */
export const lastReports = (
  hostId: string,
  without?: { readonly eventId: string; readonly revision: number },
) => {
  const ofHost = without
    ? sql`p=${hostPartition(hostId)} AND source='host-status' AND NOT (event_id=${without.eventId} AND revision=${without.revision})`
    : sql`p=${hostPartition(hostId)} AND source='host-status'`;
  return sql`(WITH RECURSIVE process(id) AS (
      SELECT min(event_id) FROM observation WHERE ${ofHost}
      UNION ALL SELECT (SELECT min(event_id) FROM observation WHERE ${ofHost} AND event_id>process.id)
        FROM process WHERE process.id IS NOT NULL
    ) SELECT id FROM process WHERE id IS NOT NULL) AS b
    CROSS JOIN observation AS o ON o.p=${hostPartition(hostId)} AND o.source='host-status'
      AND o.event_id=b.id AND o.revision=(SELECT max(revision) FROM observation
        WHERE ${ofHost} AND event_id=b.id)`;
};
