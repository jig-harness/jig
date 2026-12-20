// Scope: which issues of one repository need a read after its source listed the
// open ones: those the Hub never read, those that changed since it did, and
// those it still holds as open although the source no longer lists them.
import { sql } from "drizzle-orm/sql";
import {
  first,
  identifier,
  type Queries,
  readQuery,
  safeInteger,
  storedIdentifier,
  storedInteger,
} from "./connection.ts";
import { issueItem } from "./source-facts.ts";
import { sourceItemOperations } from "./source-items.ts";
import type { CapturedTarget } from "./source-model.ts";
import { latestGap, latestWatermark } from "./source-reads.ts";
import { checkSourcePartition } from "./source.ts";

export interface ListedIssue {
  readonly itemId: string;
  /** When the source last changed the issue. */
  readonly updatedAtMs: number;
  /** All its labels, when the source listed them all. */
  readonly labels?: readonly string[];
}

export interface IssueListing {
  readonly partition: string;
  readonly namespace: string;
  readonly issues: readonly ListedIssue[];
  /** The listing holds every open issue, so a missing one is not open. */
  readonly complete: boolean;
  readonly nowMs: number;
}

/** The update time of the newest trusted answer about a target. */
function confirmedUpdate(db: Queries, p: string, target: string) {
  const row = first<{ at: bigint | null }>(
    db,
    sql`SELECT MAX(json_extract(body,'$.sourceUpdatedAtMs')) AS at FROM event_record
      WHERE p=${p} AND family='trusted-confirmation' AND entity=${target}`,
  );
  return row?.at == null
    ? undefined
    : storedInteger(row.at, "source update time");
}

export function sourceListingOperations(db: Queries) {
  const items = sourceItemOperations(db);
  return {
    /** The targets to read, as the source ordered them, then those it left
     * out, each with its newest evidence now. One whose last read failed stays
     * out until its hold ends. */
    issuesToRead(listing: IssueListing): readonly CapturedTarget[] {
      const p = checkSourcePartition(listing.partition);
      const namespace = identifier(listing.namespace);
      const now = safeInteger(listing.nowMs, "nowMs");
      const listed = new Map(
        listing.issues.map((issue) => {
          safeInteger(issue.updatedAtMs, "source update time");
          return [issueItem(namespace, identifier(issue.itemId)), issue];
        }),
      );
      /** A source may state its update times in whole seconds, so a second
       * change within one shows in the labels only. */
      const relabelled = (target: string, labels: readonly string[]) => {
        const item = items.sourceItem(p, target);
        const { issueLabels } = item?.families ?? {};
        return (
          !!item &&
          !!issueLabels &&
          issueLabels.coverage !== "unknown" &&
          new Set(labels).symmetricDifference(new Set(item.labels)).size > 0
        );
      };
      const held = (target: string) => {
        const gap = latestGap(db, { partition: p, target });
        return !!gap?.open && (gap.holdUntilAtMs ?? 0) > now;
      };
      return readQuery(() => {
        const changed = [...listed].flatMap(([target, issue]) => {
          const known = confirmedUpdate(db, p, target);
          return known === undefined ||
            known < issue.updatedAtMs ||
            (issue.labels && relabelled(target, issue.labels))
            ? [target]
            : [];
        });
        const left = listing.complete
          ? db
              .all<{ item: string }>(
                sql`SELECT item FROM source_item WHERE p=${p} AND source_kind='issue'
                  AND source_state='open' AND json_extract(item,'$[0]')=${namespace}
                  ORDER BY item`,
              )
              .map(({ item }) => storedIdentifier(item))
              .filter((item) => !listed.has(item))
          : [];
        return [...changed, ...left]
          .filter((target) => !held(target))
          .map((target) => ({
            partition: p,
            target,
            watermark: latestWatermark(db, { partition: p, target }),
          }));
      });
    },
  };
}
