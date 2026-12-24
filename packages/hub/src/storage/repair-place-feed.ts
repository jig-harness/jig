// Clock and host changes that can move a repair place between two Work reads.
import { sql } from "drizzle-orm/sql";
import { REPAIR_READ_BOUND_MS } from "../drives/round.ts";
import type { Queries } from "./connection.ts";
import { readEnrollments } from "./enrollment-records.ts";
import { TAKEOVER_FAMILY } from "./pull-takeover.ts";
import { PULL_READINESS, REPAIR_PLACE_WAIT } from "./round-waits.ts";
import type { SourceItemRef } from "./source-model.ts";
import { workIdOf } from "./work-id.ts";
import { type WorkRepository, within } from "./work-repositories.ts";

export function changedRepairPlaces(
  db: Queries,
  fromMs: number,
  toMs: number,
  repositoryIds: readonly WorkRepository[],
  hosts?: ReadonlySet<string>,
): readonly string[] {
  if (toMs <= fromMs || repositoryIds.length === 0) return [];
  const repos = hosts?.size
    ? readEnrollments(db)
        .filter(({ hostId }) => hosts.has(hostId))
        .flatMap(({ scope }) => scope.repositories)
    : [];
  const changedHost = repos.length
    ? sql`json_extract(t.body,'$.repo') IN (SELECT value FROM json_each(${JSON.stringify(repos)}))`
    : sql`0`;
  return db
    .all<SourceItemRef>(
      sql`SELECT i.p AS partition,i.item FROM partition_head AS h
        CROSS JOIN event_record AS t ON t.p=h.p AND t.family=${TAKEOVER_FAMILY}
        JOIN source_item AS i ON i.p=t.p AND i.item=t.entity AND i.source_state='open'
        WHERE h.p>='repo:' AND h.p<'repo;' AND ${within(repositoryIds)}
          AND t.revision=(SELECT max(n.revision) FROM event_record AS n
            WHERE n.p=t.p AND n.family=t.family AND n.entity=t.entity)
          AND (${changedHost} OR EXISTS (
            SELECT 1 FROM event_record AS e
            WHERE e.p=i.p AND e.entity=i.item
              AND e.family IN (${PULL_READINESS},${REPAIR_PLACE_WAIT})
              AND e.occurred_ms>${fromMs - REPAIR_READ_BOUND_MS}
              AND e.occurred_ms<=${toMs - REPAIR_READ_BOUND_MS}
              AND e.revision=(SELECT max(n.revision) FROM event_record AS n
                WHERE n.p=e.p AND n.family=e.family AND n.entity=e.entity)
          ))`,
    )
    .flatMap((ref) => workIdOf(ref) ?? []);
}
