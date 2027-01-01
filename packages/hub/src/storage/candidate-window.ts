// Scope: which source items a list looks at, before it loads one of them.
import { sql } from "drizzle-orm/sql";
import { plainNumber, plainText } from "./plain-item.ts";
import type { SourceItemRef } from "./source-model.ts";
import {
  groupCandidates,
  isOpen,
  refsIn,
  workFromRefs,
  type WorkGroups,
} from "./work-groups.ts";
import { workIdOf } from "./work-id.ts";
import type { WorkListRead } from "./work-items.ts";
import { type WorkRepository, within } from "./work-repositories.ts";

// Pulls may have an issue link from a dispatcher, without a source edge.
export const mayLinkIssues = (repositories: readonly WorkRepository[]) => {
  const visiblePeer = sql`peer.source_kind='issue' AND ${within(repositories, "peer")}`;
  return sql`(i.source_kind='pull' OR EXISTS (
    SELECT 1 FROM item_edge e JOIN source_item peer ON peer.p=e.peer_p AND peer.item=e.peer
      WHERE e.p=i.p AND e.item=i.item AND e.relation<>'blocked-by' AND ${visiblePeer}
    UNION ALL
    SELECT 1 FROM item_edge e JOIN source_item peer ON peer.p=e.p AND peer.item=e.item
      WHERE e.peer_p=i.p AND e.peer=i.item AND e.relation<>'blocked-by' AND ${visiblePeer}
  ))`;
};

export interface CandidateRow {
  readonly title: string | null;
  readonly issue_key: string | null;
  readonly epic_id: string | null;
  readonly pr_number: bigint | null;
  readonly priority: bigint | null;
  readonly closed_ms: bigint | null;
}

/** What the list chooses and sorts by. A value that can't be read counts as
 * none here, as it does in the item's row, so that a page ends where the next
 * begins. */
export function candidateFacts(row: CandidateRow) {
  const title = plainText(row.title);
  const issueKey = plainText(row.issue_key);
  const epicId = plainText(row.epic_id);
  const prNumber = plainNumber(row.pr_number, 1);
  return {
    priority: plainNumber(row.priority),
    prNumber,
    closedAtMs: plainNumber(row.closed_ms),
    /** Nobody can tell whether a search fits what is lost. */
    isLost:
      title !== row.title ||
      issueKey !== row.issue_key ||
      epicId !== row.epic_id ||
      (prNumber === null && row.pr_number !== null),
    searched: {
      ...(title === null ? {} : { title }),
      ...(issueKey === null ? {} : { issueKey }),
      ...(epicId === null ? {} : { epicId }),
      ...(prNumber === null ? {} : { prNumber }),
    },
  };
}

export function candidateWindow(
  running: readonly SourceItemRef[],
  closedSinceMs: number | undefined,
  selection: WorkListRead | undefined,
  groups: WorkGroups | undefined,
) {
  if (selection?.refs)
    return { source: workFromRefs(selection.refs), allowed: sql`1` };
  const scope = selection?.groups;
  const groupRefs = groupCandidates(scope, groups);
  const open = selection?.endedOnly
    ? sql`0`
    : groupRefs
      ? sql`${isOpen} AND ${refsIn(groupRefs.values())}`
      : isOpen;
  const includeEnded = !scope || scope.selected === "active";
  const source =
    groupRefs && closedSinceMs === undefined
      ? workFromRefs(
          new Map([
            ...groupRefs,
            ...(includeEnded ? running : []).map(
              (ref) => [workIdOf(ref) ?? "", ref] as const,
            ),
          ]).values(),
        )
      : sql`source_item AS i`;
  const ended = includeEnded
    ? sql`NOT ${isOpen} AND (i.closed_ms>=${closedSinceMs ?? null} OR ${refsIn(running)})`
    : sql`0`;
  return { source, allowed: sql`((${open}) OR (${ended}))` };
}
