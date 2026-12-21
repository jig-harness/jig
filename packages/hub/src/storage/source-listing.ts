// Scope: which issues of one repository need a read after its source listed the
// open ones: those the Hub never read, those that changed since it did, and
// those it still holds as open although the source no longer lists them.
import { sql } from "drizzle-orm/sql";
import {
  first,
  identifier,
  readHead,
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
  /** All its labels, or null when the source did not list them all. */
  readonly labels: readonly string[] | null;
  readonly priority?: number | null;
}

export interface IssueListing {
  readonly partition: string;
  readonly namespace: string;
  readonly issues: readonly ListedIssue[];
  /** The listing holds every open issue, so a missing one is not open. */
  readonly complete: boolean;
  readonly nowMs: number;
  /** The partition's position before the source was asked. What the Hub wrote
   * later is as new as the listing, so only a later update time counts. */
  readonly since: number;
  /** When set, issues whose stored repository binding differs are re-read. */
  readonly expectedRepositoryId?: string | null;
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
    /** Where a partition stands now, for the `since` of a listing. */
    listingStart: (partition: string) =>
      readHead(db, checkSourcePartition(partition))?.sequence ?? 0,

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
      const since = safeInteger(listing.since, "listing start");
      /** State and labels can change within the same source timestamp. */
      const changedFacts = (
        target: string,
        { labels, priority }: ListedIssue,
      ): boolean => {
        const item = items.sourceItem(p, target);
        if (!item || item.evidenceRevision > since) return false;
        if (
          item.state === "closed" ||
          item.closedAtMs !== null ||
          item.workflow === "done" ||
          item.workflow === "cancelled"
        )
          return true;
        if (
          listing.expectedRepositoryId !== undefined &&
          (item.repositoryId !== listing.expectedRepositoryId ||
            latestGap(db, { partition: p, target })?.open)
        )
          return true;
        if (priority !== undefined && priority !== item.priority) return true;
        const { issueLabels } = item.families;
        return (
          !!issueLabels &&
          issueLabels.coverage !== "unknown" &&
          (labels === null ||
            new Set(labels).symmetricDifference(new Set(item.labels)).size > 0)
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
            changedFacts(target, issue)
            ? [target]
            : [];
        });
        const left = listing.complete
          ? db
              .all<{ item: string }>(
                sql`SELECT item FROM source_item WHERE p=${p} AND source_kind='issue'
                  AND closed_ms IS NULL AND source_state IS NOT 'closed'
                  AND workflow IS NOT 'done' AND workflow IS NOT 'cancelled'
                  AND evidence_rev<=${since}
                  AND json_extract(item,'$[0]')=${namespace}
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
