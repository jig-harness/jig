import { sql } from "drizzle-orm/sql";
import { isForLists, isUnreadableRecord, type Queries } from "./connection.ts";
import { readable } from "./damaged-work.ts";
import { agentRunOf, managedPulls } from "./publication.ts";
import type { PublicationLinks } from "./publication-links.ts";
import {
  decodeItem,
  type FacetedRow,
  sourceItemFields,
  sourceItemOperations,
} from "./source-items.ts";
import {
  type AssertedEdge,
  collapseItemLinks,
  itemLinks,
} from "./source-links.ts";
import type { SourceItemRef, SourceItemView } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";
import type { LinkedItem, LinkedItems, PublishedLink } from "./work-items.ts";
import {
  type WorkRepository,
  within,
  workRepositoryContains,
} from "./work-repositories.ts";
import type { WorkReadRows } from "./work-read-rows.ts";

type Ref = SourceItemRef & { readonly workId: string };
const key = ({ partition, item }: SourceItemRef) =>
  JSON.stringify([partition, item]);

interface PeerRow {
  readonly work_id: string | null;
  readonly relation: string;
  readonly incoming: bigint;
  readonly partition: string;
  readonly peer_item: string;
  readonly assertion_source: string;
  readonly source_rev: string;
}

function linksForWork(
  workId: string,
  asserted: readonly AssertedEdge[],
  peers: ReadonlyMap<string, SourceItemView>,
  managed: PublicationLinks,
): LinkedItems {
  const links = [];
  let unseenBlocker = false;
  for (const link of collapseItemLinks(asserted)) {
    const peer = peers.get(key(link.peer));
    if (peer) links.push({ ...link, peer });
    else if (link.relation === "blocked-by" && link.direction !== "incoming")
      unseenBlocker = true;
  }
  const published = (managed.get(workId) ?? []).flatMap(
    ({ peer: ref, pullId: _pullId, ...publication }): PublishedLink[] => {
      const peer = peers.get(key(ref));
      return peer ? [{ ...publication, peer }] : [];
    },
  );
  return { links, unseenBlocker, published };
}

/** The peer of a link. In a list, a damaged one is a peer that nobody sees, and
 * its own row says so. No statement has failed, so there is nothing to undo. */
function peerIn(row: FacetedRow, lists: boolean): SourceItemView | undefined {
  try {
    return decodeItem(row);
  } catch (error) {
    if (lists && isUnreadableRecord(error)) return undefined;
    throw error;
  }
}

/** Read both ends of each asserted edge and the authorized facts of all peers.
 * A missing or unreadable blocker still suppresses the complete blocker list. */
export function* linkedWork(
  readRows: WorkReadRows,
  refs: readonly Ref[],
  managed: PublicationLinks,
  repositoryIds: readonly WorkRepository[],
  lists: boolean,
  includeBlockers = true,
): Generator<void, ReadonlyMap<string, LinkedItems>> {
  const relation = includeBlockers ? sql`1` : sql`e.relation<>'blocked-by'`;
  const rows = readRows<
    PeerRow & FacetedRow
  >(sql`WITH requested AS MATERIALIZED (
      SELECT json_extract(value,'$[0]') AS work_id,json_extract(value,'$[1]') AS p,
        json_extract(value,'$[2]') AS item FROM json_each(
          ${JSON.stringify(refs.map(({ workId, partition, item }) => [workId, partition, item]))})
    ), edges AS (
      SELECT r.work_id,e.relation,0 AS incoming,e.peer_p AS partition,e.peer AS peer_item,
        e.assertion_source,e.source_rev
      FROM requested AS r CROSS JOIN item_edge AS e WHERE e.p=r.p AND e.item=r.item AND ${relation}
      UNION ALL
      SELECT r.work_id,e.relation,1,e.p,e.item,e.assertion_source,e.source_rev
      FROM requested AS r CROSS JOIN item_edge AS e WHERE e.peer_p=r.p AND e.peer=r.item AND ${relation}
      UNION ALL
      SELECT NULL,'',0,json_extract(value,'$[0]'),json_extract(value,'$[1]'),'',''
      FROM json_each(${`[${[...new Set([...managed.values()].flatMap((links) => links.map(({ peer }) => key(peer))))].join(",")}]`})
    )
    SELECT edges.*,${sourceItemFields} FROM edges LEFT JOIN source_item AS i
      ON i.p=edges.partition AND i.item=edges.peer_item
      AND ${within(repositoryIds)}
    ORDER BY work_id,relation,incoming,partition,peer_item,assertion_source`);
  const peers = new Map<string, SourceItemView>();
  const asserted = new Map<string, AssertedEdge[]>();
  for (const { work_id, peer_item, ...row } of rows) {
    yield;
    const ref = { partition: row.partition, item: peer_item };
    const peerKey = key(ref);
    if (row.p !== null && !peers.has(peerKey)) {
      const peer = peerIn(row, lists);
      if (peer) peers.set(peerKey, peer);
    }
    if (work_id !== null) {
      const edges = asserted.get(work_id) ?? [];
      edges.push({ ...row, item: peer_item });
      asserted.set(work_id, edges);
    }
  }
  const byWork = new Map<string, LinkedItems>();
  for (const { workId } of refs) {
    yield;
    byWork.set(
      workId,
      linksForWork(workId, asserted.get(workId) ?? [], peers, managed),
    );
  }
  return byWork;
}

/** The links of one item to peers in these repositories. In a list a damaged
 * peer is left out. */
export function linkedItemsOf(
  db: Queries,
  { partition, item }: SourceItemRef,
  repositoryIds: readonly WorkRepository[],
): LinkedItems {
  const { sourceItem } = sourceItemOperations(db);
  const unlessDamaged = <T>(read: () => T) =>
    isForLists(db) ? readable(db, read, () => undefined) : read();
  const peerOf = (peer: SourceItemRef) =>
    unlessDamaged(() => sourceItem(peer.partition, peer.item));
  const links: LinkedItem[] = [];
  let unseenBlocker = false;
  for (const link of itemLinks(db, partition, item)) {
    const peer = peerOf(link.peer);
    if (
      peer &&
      workRepositoryContains(repositoryIds, peer.partition, peer.repositoryId)
    )
      links.push({ ...link, peer });
    else if (link.relation === "blocked-by" && link.direction !== "incoming")
      unseenBlocker = true;
  }
  const ref = { partition, item };
  const id = workIdOf(ref);
  const published = managedPulls(db, ref).flatMap(
    ({ workId, attempt, pullId, hostId, repoId }): PublishedLink[] => {
      const agentRun =
        attempt === undefined
          ? undefined
          : unlessDamaged(() => agentRunOf(db, workId, attempt));
      const other = sourceItemOf(id === pullId ? workId : pullId);
      const peer = other && peerOf(other);
      return peer &&
        workRepositoryContains(repositoryIds, peer.partition, peer.repositoryId)
        ? [
            {
              peer,
              repoId,
              ...(hostId === undefined ? {} : { hostId }),
              ...(agentRun ? { agentRun } : {}),
            },
          ]
        : [];
    },
  );
  return { links, unseenBlocker, published };
}
