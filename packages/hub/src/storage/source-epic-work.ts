// Scope: cache the GitHub census with its source item and queue a fresh
// read when direct evidence about the epic or one of its children changes.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, safeInteger } from "./connection.ts";
import { canonicalJson } from "./records.ts";
import { decidingRevision, newestConfirmation } from "./source-events.ts";
import {
  EPIC_CHILD_FACET,
  EPIC_COMPLETE_FACET,
  EPIC_RETRY_FACET,
  EPIC_SUMMARY_FACET,
  ISSUE_TYPE_FACET,
  ISSUE_TYPE_NONE_FACET,
  ISSUE_TYPE_UNREAD_FACET,
  issueItem,
  PRIORITY_GAP_FACET,
} from "./source-facts.ts";
import { addInvalidation } from "./source-fence.ts";
import type {
  SourceItemView,
  SourceTarget,
  TrustedReadCommit,
} from "./source-model.ts";
import { replaceFacet } from "./source-projection.ts";

/** Keep what the read said of the native type and priority of an issue. */
function keepNativeFields(
  tx: Queries,
  item: Parameters<typeof replaceFacet>[1],
  { issueType, issueTypeUnread, priorityGap }: TrustedReadCommit,
): void {
  // The native type is what makes an issue an epic where no label does. One
  // the read could not see is kept as unread, never as none.
  if (issueType !== undefined || issueTypeUnread) {
    replaceFacet(tx, item, ISSUE_TYPE_FACET, issueType ? [issueType] : []);
    replaceFacet(
      tx,
      item,
      ISSUE_TYPE_UNREAD_FACET,
      issueTypeUnread ? ["unread"] : [],
    );
    replaceFacet(
      tx,
      item,
      ISSUE_TYPE_NONE_FACET,
      issueType === null ? ["none"] : [],
    );
  }
  if (priorityGap !== undefined)
    replaceFacet(
      tx,
      item,
      PRIORITY_GAP_FACET,
      priorityGap === null ? [] : [priorityGap],
    );
}

export function keepEpicWork(tx: Queries, input: TrustedReadCommit): void {
  const {
    captured: { partition, target },
    epicWork,
  } = input;
  if (input.reads[0]?.kind !== "tracker") return;
  const item = { partition, item: target };
  keepNativeFields(tx, item, input);
  replaceFacet(
    tx,
    item,
    EPIC_COMPLETE_FACET,
    epicWork?.complete
      ? (epicWork.children?.map(({ namespace }) => namespace) ?? [])
      : [],
  );
  if (!epicWork) return;
  const retryAt = epicWork.retryAtMs;
  replaceFacet(
    tx,
    item,
    EPIC_RETRY_FACET,
    retryAt === undefined
      ? []
      : [String(safeInteger(retryAt, "epic work retry"))],
  );
  replaceFacet(
    tx,
    item,
    EPIC_SUMMARY_FACET,
    epicWork.summary === "0:0" ? [] : [epicWork.summary],
  );
  if (epicWork.children)
    replaceFacet(
      tx,
      item,
      EPIC_CHILD_FACET,
      epicWork.children.map(({ namespace, issueId }) =>
        issueItem(namespace, issueId),
      ),
    );
}

/** Children may only become known after the read starts. Check their evidence
 * against the position captured before opening any page, including edits that
 * have the same timestamp as the read. */
export function overtakenEpicWork(
  tx: Queries,
  input: TrustedReadCommit,
): boolean {
  const {
    captured: { partition, trackerRevision },
    epicWork,
  } = input;
  if (!epicWork?.complete || !epicWork.children?.length) return false;
  if (trackerRevision === undefined) return true;
  const children = JSON.stringify(
    epicWork.children.map(({ namespace, issueId }) =>
      issueItem(namespace, issueId),
    ),
  );
  return (
    first(
      tx,
      sql`SELECT 1 FROM json_each(${children}) AS child
        WHERE EXISTS (SELECT 1 FROM invalidation AS d
           WHERE d.p=${partition} AND d.target=child.value
             AND json_extract(d.delta,'$.kind')='delivery'
             AND json_extract(d.delta,'$.evidenceRevision')>${trackerRevision})
          OR EXISTS (SELECT 1 FROM event_record AS e
           WHERE e.p=${partition} AND e.family='trusted-confirmation' AND e.entity=child.value
             AND json_extract(e.body,'$.evidenceRevision')>${trackerRevision})
        LIMIT 1`,
    ) !== undefined
  );
}

function withdraw(tx: Queries, partition: string, item: string) {
  replaceFacet(tx, { partition, item }, EPIC_COMPLETE_FACET, []);
}

/** Bump the parent's fence too, so a census in flight cannot restore an
 * answer from before the child's change. The normal source loop reads it. */
function invalidateEpicWork(
  tx: Queries,
  { partition, target }: SourceTarget,
  ...knownParents: readonly (string | undefined)[]
): void {
  const parents = new Set(
    tx
      .all<{ item: string }>(
        sql`SELECT f.item FROM item_facet f JOIN source_item i ON i.p=f.p AND i.item=f.item
        WHERE f.p=${partition} AND f.facet=${EPIC_CHILD_FACET} AND f.value_text=${target}
          AND i.source_state='open'`,
      )
      .map(({ item }) => item),
  );
  for (const parent of knownParents) if (parent) parents.add(parent);
  parents.delete(target);
  const delta = canonicalJson({
    version: 1,
    kind: "epic-child-changed",
    entity: target,
  });
  for (const parent of parents) {
    withdraw(tx, partition, parent);
    addInvalidation(tx, partition, parent, delta);
  }
}

/** Withdraw the old answer at receipt and give the delivery invalidation
 * its position, so it can also fence reads of children the Hub just found. */
export function epicWorkDelivery(tx: Queries, item: SourceTarget) {
  if (!item.partition.startsWith("tracker:")) return {};
  withdraw(tx, item.partition, item.target);
  invalidateEpicWork(tx, item);
  return { evidenceRevision: decidingRevision(tx, item.partition) };
}

/** Polls can find an edited, moved or reopened child without a delivery.
 * Only do this on changes, since reading an epic must not keep it due. */
export function epicWorkChildRead(
  tx: Queries,
  input: TrustedReadCommit,
  beforeRead: () => SourceItemView | undefined,
): void {
  const read = input.reads[0];
  if (read?.kind !== "tracker" || read.verifiedRepositoryId === undefined)
    return;
  const observation = read.observation;
  // A GitHub issue is namespaced by its repository, including when its
  // own child summary is unreadable. Linear namespaces name teams.
  if (observation.namespace !== read.verifiedRepositoryId) return;
  const prior = newestConfirmation(tx, input.captured);
  const before = beforeRead();
  const previous = parentTarget(
    before?.parentIssueRef,
    observation.namespace,
    before?.parentId,
  );
  const next = parentTarget(
    observation.parentIssueRef,
    observation.namespace,
    observation.parentIssueId,
  );
  const parentStated =
    observation.parentIssueRef !== undefined ||
    observation.parentIssueId !== undefined;
  const changed =
    prior?.body.sourceUpdatedAtMs !== input.sourceUpdatedAtMs ||
    before?.state !== observation.state ||
    (observation.issueLabels !== undefined &&
      new Set(observation.issueLabels).symmetricDifference(
        new Set(before?.labels),
      ).size > 0) ||
    (parentStated && previous !== next);
  if (changed) invalidateEpicWork(tx, input.captured, previous, next);
}

function parentTarget(
  ref: { readonly namespace: string; readonly issueId: string } | undefined,
  namespace: string | undefined,
  local: string | null | undefined,
) {
  if (ref) return issueItem(ref.namespace, ref.issueId);
  return namespace && local ? issueItem(namespace, local) : undefined;
}
