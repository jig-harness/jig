// Scope: the items that a read of the work list chooses its page from: the
// fields known before an item is loaded, the search over them, and the window of
// open, running and lately closed items.
import { sql } from "drizzle-orm/sql";
import type { SourceItemRef } from "./source-model.ts";
import {
  groupCandidates,
  isOpen,
  refsIn,
  workFromRefs,
  type WorkGroupSelection,
  type WorkGroups,
} from "./work-groups.ts";
import { workIdOf } from "./work-id.ts";
import { type WorkRepository, within } from "./work-repositories.ts";

export interface WorkCandidate {
  readonly workId: string;
  readonly updatedAtMs: number;
  readonly priority: number | null;
  readonly prNumber: number | null;
  readonly closedAtMs: number | null;
  /** Its place in the queue, when the read asks for it. */
  readonly pickupPosition?: number | null;
}

export interface WorkListRead {
  readonly linkedRepositories: readonly WorkRepository[];
  readonly rejectOverflow?: boolean;
  readonly groups?: WorkGroupSelection;
  readonly updatedTimes?: boolean;
  readonly pickupPositions?: boolean;
  /** A query restricted to terminal workflow states cannot match source-open rows. */
  readonly endedOnly?: boolean;
  /** Read only these items, open or closed, by their keys. */
  readonly refs?: readonly SourceItemRef[];
  /** Select the page from fields whose viewer projection is already known. */
  readonly select?: (candidates: readonly WorkCandidate[]) => {
    readonly page: readonly WorkCandidate[];
    readonly remaining: number;
  };
}

/** Facts available before loading an item's history, links and work state. */
interface SearchableItem {
  readonly partition: string;
  readonly repositoryId: string;
  readonly title?: string;
  readonly issueKey?: string;
  readonly prNumber?: number;
  readonly epicId?: string;
}

export interface CandidateFilter {
  readonly linkedIssueRepositories: readonly WorkRepository[] | undefined;
  matches(item: SearchableItem, mayHaveLinkedIssues: boolean): boolean;
}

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
