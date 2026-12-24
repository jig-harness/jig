// Scope: tracker assignee ids that an older release left behind when it changed
// an issue's assignee without knowing the column.
import type { TrackerObservation } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  type Decision,
  first,
  type Mutate,
  type Queries,
  unchanged,
} from "./connection.ts";
import { observationEntity, observed } from "./source.ts";
import { decidingRevision } from "./source-events.ts";
import { trackerFactFamilies } from "./source-facts.ts";
import { forgetFamily, mergeFamily } from "./source-projection.ts";
import { type ItemRow, readRow, writeRow } from "./source-row.ts";

/** How many items one decision repairs, so that its log entry stays small. */
const BATCH = 100;

const decided = (family: string, part: string) =>
  sql`json_extract(CASE WHEN json_valid(i.family_revision) THEN i.family_revision END,
    ${`$.${family}.${part}`})`;
const nameRevision = decided("assignee", "revision");
const nameTrust = decided("assignee", "trust");
const idTrust = decided("assigneeId", "trust");

/** This release decides the id with every assignee name it accepts, and an
 * answer with only an id moves the id ahead. An older id needs repair only if
 * the deciding answer disagrees or is unavailable. GitHub names people by
 * login and keeps no id, and a NULL id reads from its observation. */
const stale = sql`i.p>='tracker:' AND i.p<'tracker;' AND i.p<>'tracker:github.com'
  AND i.source_kind='issue' AND i.assignee_id IS NOT NULL
  AND CASE WHEN ${nameTrust}=${idTrust}
    THEN ${nameRevision}>${decided("assigneeId", "revision")}
    ELSE ${nameTrust}='trusted' OR (${nameTrust} IS NOT NULL AND ${idTrust} IS NULL) END
  AND NOT EXISTS (
    SELECT 1 FROM observation AS o WHERE o.p=i.p AND o.source='tracker'
      AND o.binding=i.item AND o.event_id=${nameTrust}||':'||i.item
      AND o.revision=${nameRevision}
      AND i.assignee_id=CASE WHEN json_valid(o.details)
        THEN json_extract(o.details,'$.observation.assigneeId') END
  )`;

/** The id that the answer behind the current name gives. Retention may have
 * removed that answer once a later one left the assignee out. Whose id it was
 * is then unknown, so none is kept until an answer states the assignee. */
function settleId(tx: Queries, row: ItemRow) {
  const name = row.families.assignee;
  if (!name) return;
  const { revision, trust } = name;
  const kept = first<{ details: string }>(
    tx,
    sql`SELECT details FROM observation WHERE p=${row.partition} AND source='tracker'
      AND event_id=${observationEntity(trust, row.item)} AND revision=${revision}`,
  );
  const answer = kept && observed(kept.details);
  const id =
    answer &&
    trackerFactFamilies(answer as unknown as TrackerObservation, name).find(
      ({ family }) => family === "assigneeId",
    );
  if (id) mergeFamily(row, id, name);
  else forgetFamily(row, "assigneeId", ["assignee_id"]);
}

function settleBatch(tx: Queries, partition: string): Decision {
  const items = tx.all<{ item: string }>(
    sql`SELECT i.item FROM source_item AS i WHERE i.p=${partition} AND ${stale}
      ORDER BY i.item LIMIT ${BATCH}`,
  );
  for (const { item } of items) {
    const row = readRow(tx, partition, item);
    if (!row) continue;
    settleId(tx, row);
    writeRow(tx, row, decidingRevision(tx, partition));
  }
  return items.length ? changed : unchanged;
}

/** Settle every stale id before the listeners open. Each batch is a decision of
 * its own in the recovery log, so an older backup repeats the repair before the
 * decisions that rest on it. Without a stale id nothing is decided. */
export async function repairTrackerAssignees(
  db: Queries,
  mutate: Mutate<Promise<Decision>>,
): Promise<Decision> {
  const partitions = db.all<{ p: string }>(
    sql`SELECT DISTINCT i.p FROM source_item AS i WHERE ${stale} ORDER BY i.p`,
  );
  for (const { p } of partitions) {
    let settled: Decision;
    do {
      settled = await mutate(p, [], (tx) => settleBatch(tx, p));
      if (!settled.ok) return settled;
    } while (settled.changed);
  }
  return unchanged;
}
