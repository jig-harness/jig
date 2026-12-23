// Scope: tracker assignee ids that an older release left behind when it changed
// an issue's assignee without knowing the column.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";

/** The trusted tracker observation at the item's current assignee revision.
 * The observation supplies an assignee id only as text; an empty assignee or a
 * read without ids leaves the column NULL. */
const matched = sql`o.p=i.p AND o.source='tracker'
  AND o.binding=i.item AND o.event_id='trusted:'||i.item
  AND o.revision=CASE WHEN json_valid(i.family_revision)
    THEN json_extract(i.family_revision,'$.assignee.revision') END
  AND CASE WHEN json_valid(o.details) THEN
    json_type(o.details,'$.observation.assigneeId') IS NOT NULL
      OR json_type(o.details,'$.observation.assignee') IS NOT NULL
    ELSE 0 END`;

const observedId = sql`(
  SELECT CASE WHEN json_valid(o.details) THEN
      CASE WHEN json_type(o.details,'$.observation.assigneeId')='text'
        THEN json_extract(o.details,'$.observation.assigneeId') END
    END
  FROM observation AS o WHERE ${matched}
)`;

const outdated = sql`i.p>='tracker:' AND i.p<'tracker;'
  AND i.source_kind='issue' AND i.assignee_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM observation AS o WHERE ${matched})
  AND i.assignee_id IS NOT ${observedId}`;

/** Whether any tracker item keeps a non-NULL assignee id that disagrees with
 * the trusted observation of its current assignee revision. */
export function trackerAssigneesOutdated(db: Queries): boolean {
  return (
    db.all<{ found: number }>(
      sql`SELECT 1 AS found FROM source_item AS i WHERE ${outdated} LIMIT 1`,
    ).length > 0
  );
}

/** Bring each stale non-NULL tracker assignee id up to date. Rows that agree,
 * rows with a NULL id and GitHub items stay unchanged, and a consistent
 * database runs no write. */
export function repairTrackerAssignees(db: Queries): boolean {
  if (!trackerAssigneesOutdated(db)) return false;
  db.run(sql`UPDATE source_item AS i SET assignee_id=${observedId}
    WHERE ${outdated}`);
  return true;
}
