// Scope: parts shared by the pages of a viewer snapshot: its kept Inbox,
// repository icons, row fields and the key of a snapshot for one query.
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type {
  RecoveredHubStorage,
  SnapshotKey,
  SnapshotRow,
} from "../../storage/index.ts";
import {
  type SnapshotRoundRow,
  snapshotRoundsStillVisible,
} from "../../viewer/work-rounds.ts";
import type { FeedQuery as Query } from "./feed-read-slices.ts";
import { boundRepoIcons, iconHeadroom } from "./icon-budget.ts";
import { inboxStampOf } from "./inbox-items.ts";
import type { createSeenInbox } from "./seen-inbox.ts";
import { type BoundRepository, storedRow } from "./work-rows.ts";

const watchesInbox = (views: readonly string[]) => views.includes("inbox");

export function resolvePageInbox(
  seenInbox: ReturnType<typeof createSeenInbox>,
  query: Query,
  found: {
    readonly inboxStamp?: string;
    readonly inbox?: readonly ViewerInboxItem[];
  },
  includeIcons: boolean,
):
  | {
      readonly inboxStamp: string | undefined;
      readonly inbox: readonly ViewerInboxItem[];
    }
  | undefined {
  if (!watchesInbox(query.views))
    return { inboxStamp: found.inboxStamp, inbox: [] };
  if (found.inbox !== undefined) {
    const stamp = found.inboxStamp ?? inboxStampOf(found.inbox);
    seenInbox.remember(stamp, found.inbox);
    return { inboxStamp: stamp, inbox: includeIcons ? found.inbox : [] };
  }
  const remembered =
    found.inboxStamp === undefined
      ? undefined
      : seenInbox.items(found.inboxStamp);
  return remembered
    ? {
        inboxStamp: found.inboxStamp,
        inbox: includeIcons ? remembered : [],
      }
    : undefined;
}

export function pageIcons(
  availableIcons: Readonly<Record<string, string>> | undefined,
  base: object,
  includeIcons: boolean,
) {
  const delivered =
    includeIcons && availableIcons
      ? boundRepoIcons(availableIcons, iconHeadroom(base))
      : undefined;
  const shownIcons =
    delivered && Object.keys(delivered).length > 0 ? delivered : undefined;
  return {
    shownIcons,
    cursorIcons: includeIcons ? shownIcons : availableIcons,
  };
}

/** A stored row as this client may read it, with review rounds only when
 * it asked for them. */
function outputRow(
  { roundsVisibility: _visibility, ...row }: SnapshotRoundRow,
  includeRounds: boolean,
): ViewerRowUpdate {
  if (includeRounds || !("reviewRounds" in row)) return row;
  const { reviewRounds: _rounds, ...rest } = row;
  return rest;
}

export function snapshotPageRows(
  storage: Pick<RecoveredHubStorage, "rowRoundsVisibility">,
  repositories: readonly BoundRepository[],
  access: ViewerAccess,
  stored: readonly SnapshotRow[],
  includeRounds: boolean,
): ViewerRowUpdate[] | undefined {
  const rows = stored.map(({ body }) => storedRow(body));
  if (
    includeRounds &&
    !snapshotRoundsStillVisible(storage, repositories, access, rows)
  )
    return undefined;
  return rows.map((row) => outputRow(row, includeRounds));
}

export const snapshotKey = (
  access: ViewerAccess,
  query: Query,
  workRounds = false,
): SnapshotKey => ({
  principalId: access.principalId,
  grantRevision: access.grantRevision,
  scopeDigest: access.scopeDigest,
  audience: access.audience,
  queryDigest: JSON.stringify(workRounds ? { ...query, workRounds } : query),
});
