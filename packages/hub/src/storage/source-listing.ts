// Scope: which issues of one repository need a read after its source listed the
// open ones: those the Hub never read, those that changed since it did, and
// those it still holds as open although the source no longer lists them.
import type { IssueDependencyRef } from "@jig/protocol/contract";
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
import { canonicalJson, trackerPartition } from "./records.ts";
import { issueItem } from "./source-facts.ts";
import { sourceItemOperations } from "./source-items.ts";
import type { CapturedTarget, SourceItemView } from "./source-model.ts";
import { latestGap, latestWatermark } from "./source-reads.ts";
import { checkSourcePartition } from "./source.ts";

export interface ListedIssue {
  readonly itemId: string;
  /** When the source last changed the issue. */
  readonly updatedAtMs: number;
  /** All its labels, null when the listing cut them short, or undefined when
   * the listing omitted them. */
  readonly labels?: readonly string[] | null;
  readonly priority?: number | null;
  readonly state?: string;
  /** Only a Jira listing carries these five. */
  readonly workflowState?: string;
  readonly issueKey?: string;
  readonly title?: string;
  readonly assignee?: string | null;
  readonly assigneeId?: string | null;
  /** An open GitHub epic's lightweight child counts, carried by the listing. */
  readonly epicSummary?: string;
  /** The native type, null when it has none. */
  readonly issueType?: string | null;
  /** The native type makes it an epic under the repository's policy. */
  readonly epicType?: boolean;
  readonly parentIssueId?: string | null;
  readonly parentIssueRef?: IssueDependencyRef;
  /** Null when the listing could not show the whole blocker set. */
  readonly blockedBy?: readonly IssueDependencyRef[] | null;
  /** The repository it belongs to by its listed labels, or null for none. An
   * issue that is stored for another one is read again. */
  readonly expectedRepositoryId?: string | null;
  /** A closed issue discovered by the change poll only matters if we knew it. */
  readonly closed?: boolean;
}

export interface IssueListing {
  readonly partition: string;
  readonly namespace: string;
  readonly issues: readonly ListedIssue[];
  /** The listing holds every open issue, so a missing one is not open. */
  readonly complete: boolean;
  /** The IDs of a complete listing whose pages were processed separately. */
  readonly presentIds?: readonly string[];
  readonly ignoreBudgetHold?: boolean;
  /** When the source credential last proved readable. Earlier `access-missing`
   * holds are ignored so issues blocked by an old refused token recover at once. */
  readonly accessRestoredAtMs?: number | undefined;
  readonly nowMs: number;
  /** The partition's position before the source was asked. What the Hub wrote
   * later is as new as the listing, so only a later update time counts. */
  readonly since: number;
  /** When set, issues whose stored repository binding differs are re-read. */
  readonly expectedRepositoryId?: string | null;
}

const INCOMPLETE_BLOCKER_RECHECK_MS = 3_600_000;

/** The newest source update and when the Hub last read the target. */
function confirmedRead(db: Queries, p: string, target: string) {
  const row = first<{ updated: bigint | null; observed: bigint | null }>(
    db,
    sql`SELECT MAX(json_extract(body,'$.sourceUpdatedAtMs')) AS updated,
      MAX(occurred_ms) AS observed FROM event_record
      WHERE p=${p} AND family='trusted-confirmation' AND entity=${target}`,
  );
  if (row?.updated == null || row.observed === null) return undefined;
  return {
    updated: storedInteger(row.updated, "source update time"),
    observed: storedInteger(row.observed, "source read time"),
  };
}

function labelsChanged(
  item: SourceItemView,
  labels: ListedIssue["labels"],
): boolean {
  if (labels === undefined) return false;
  const { issueLabels } = item.families;
  return (
    !!issueLabels &&
    issueLabels.coverage !== "unknown" &&
    (labels === null ||
      new Set(labels).symmetricDifference(new Set(item.labels)).size > 0)
  );
}

function parentChanged(
  item: SourceItemView,
  { parentIssueId, parentIssueRef }: ListedIssue,
): boolean {
  if (parentIssueRef === undefined)
    return (
      parentIssueId !== undefined &&
      (item.presence.parentIssueId === "absent" ||
        item.parentIssueRef !== undefined ||
        item.parentId !== parentIssueId)
    );
  const stored = item.parentIssueRef;
  return (
    stored?.trackerInstanceId !== parentIssueRef.trackerInstanceId ||
    stored.namespace !== parentIssueRef.namespace ||
    stored.issueId !== parentIssueRef.issueId
  );
}

function blockersChanged(
  db: Queries,
  item: SourceItemView,
  { blockedBy }: ListedIssue,
  recheckIncomplete: boolean,
): boolean {
  if (blockedBy === undefined) return false;
  if (blockedBy === null) return recheckIncomplete;
  if (item.presence.blockedBy === "absent") return true;
  const expected = new Set(
    blockedBy.map(({ trackerInstanceId, namespace, issueId }) =>
      canonicalJson([
        trackerPartition(trackerInstanceId),
        issueItem(namespace, issueId),
      ]),
    ),
  );
  const source = canonicalJson(["observation", item.partition, "blockedBy"]);
  const stored = db.all<{ peer_p: string; peer: string }>(
    sql`SELECT peer_p,peer FROM item_edge WHERE p=${item.partition}
      AND item=${item.item} AND relation='blocked-by' AND assertion_source=${source}`,
  );
  return (
    stored.length !== expected.size ||
    stored.some(
      ({ peer_p, peer }) => !expected.has(canonicalJson([peer_p, peer])),
    )
  );
}

/** A kept type that differs from the listed one, or was unread, is read
 * again. With none kept, only a type that makes the issue an epic is. */
function typeChanged(
  item: SourceItemView,
  { issueType, epicType }: Pick<ListedIssue, "issueType" | "epicType">,
): boolean {
  if (issueType === undefined) return false;
  if (item.issueTypeUnread) return true;
  return item.issueType === undefined
    ? epicType === true
    : item.issueType !== issueType;
}

function listedStateChanged(
  item: SourceItemView,
  {
    state,
    closed,
    epicSummary,
  }: Pick<ListedIssue, "state" | "closed" | "epicSummary">,
): boolean {
  if (state !== undefined && state !== item.state) return true;
  if (
    epicSummary !== undefined &&
    epicSummary !== item.epicWorkSummary &&
    (item.epicWorkSummary !== undefined || epicSummary !== "0:0")
  )
    return true;
  return (
    !closed &&
    (item.state === "closed" ||
      item.closedAtMs !== null ||
      item.workflow === "done" ||
      item.workflow === "cancelled")
  );
}

function detailsChanged(
  item: SourceItemView,
  { workflowState, issueKey, title, assignee, assigneeId }: ListedIssue,
): boolean {
  return [
    [workflowState, item.workflow],
    [issueKey, item.issueKey],
    [title, item.title],
    [assignee, item.assignee],
    [assigneeId, item.assigneeId],
  ].some(([listed, stored]) => listed !== undefined && listed !== stored);
}

export function sourceListingOperations(db: Queries) {
  const items = sourceItemOperations(db);
  return {
    /** Where a partition stands now, for the `since` of a listing. */
    listingStart: (partition: string) =>
      readHead(db, checkSourcePartition(partition))?.sequence ?? 0,

    /** Capture the team's fences before a page can supply facts. A delivery
     * during the request must still be read, even if its timestamp matches. */
    captureIssueListing(partition: string, namespace: string) {
      const p = checkSourcePartition(partition);
      return readQuery(() => ({
        since: readHead(db, p)?.sequence ?? 0,
        watermarks: new Map(
          db
            .all<{ target: string; latest: bigint }>(
              sql`SELECT target,latest FROM source_fence
              WHERE p=${p} AND
                CASE WHEN json_valid(target) THEN json_extract(target,'$[0]') END=${identifier(namespace)}`,
            )
            .map(({ target, latest }) => [
              target,
              storedInteger(latest, "listing watermark", 1),
            ]),
        ),
      }));
    },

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
      /** Listed facts can change within the same source timestamp. */
      const changedFacts = (
        target: string,
        issue: ListedIssue,
        observed: number,
      ): boolean => {
        const { labels, priority } = issue;
        const item = items.sourceItem(p, target);
        if (!item || item.evidenceRevision > since) return false;
        if (
          listedStateChanged(item, issue) ||
          typeChanged(item, issue) ||
          detailsChanged(item, issue) ||
          (!issue.closed && (item.epicWorkRetryAtMs ?? Infinity) <= now)
        )
          return true;
        const { expectedRepositoryId = listing.expectedRepositoryId } = issue;
        if (
          expectedRepositoryId !== undefined &&
          (item.repositoryId !== expectedRepositoryId ||
            latestGap(db, { partition: p, target })?.open)
        )
          return true;
        if (priority !== undefined && priority !== item.priority) return true;
        return (
          labelsChanged(item, labels) ||
          parentChanged(item, issue) ||
          blockersChanged(
            db,
            item,
            issue,
            now - observed >= INCOMPLETE_BLOCKER_RECHECK_MS,
          )
        );
      };
      const held = (target: string) => {
        const gap = latestGap(db, { partition: p, target });
        return (
          !!gap?.open &&
          (gap.holdUntilAtMs ?? 0) > now &&
          !(listing.ignoreBudgetHold && gap.reason === "budget-exhausted") &&
          !(
            listing.accessRestoredAtMs !== undefined &&
            gap.reason === "access-missing" &&
            gap.observedAtMs <= listing.accessRestoredAtMs
          )
        );
      };
      return readQuery(() => {
        const changed = [...listed].flatMap(([target, issue]) => {
          const known = confirmedRead(db, p, target);
          if (
            known === undefined &&
            issue.closed &&
            !items.sourceItem(p, target)
          )
            return [];
          return known === undefined ||
            known.updated < issue.updatedAtMs ||
            changedFacts(target, issue, known.observed)
            ? [target]
            : [];
        });
        const present = listing.presentIds
          ? new Set(
              listing.presentIds.map((id) =>
                issueItem(namespace, identifier(id)),
              ),
            )
          : listed;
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
              .filter((item) => !present.has(item))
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
