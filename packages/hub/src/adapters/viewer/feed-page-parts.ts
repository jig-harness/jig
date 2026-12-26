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
import type { PageCursor } from "./feed-cursors.ts";
import type { FeedQuery as Query } from "./feed-read-slices.ts";
import {
  boundRepoIcons,
  iconHeadroom,
  MAX_REPO_ICONS_BYTES,
} from "./icon-budget.ts";
import { inboxStampOf } from "./inbox-items.ts";
import type { createSeenInbox } from "./seen-inbox.ts";
import type { PartCursor } from "./snapshot-parts.ts";
import { type BoundRepository, storedRow, type workRows } from "./work-rows.ts";

const watchesInbox = (views: readonly string[]) => views.includes("inbox");

export function resolvePageInbox(
  seenInbox: ReturnType<typeof createSeenInbox>,
  query: Query,
  found: {
    readonly inboxStamp?: string;
    readonly inbox?: readonly ViewerInboxItem[];
    readonly part?: PartCursor | undefined;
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
  // The first page of all the parts carried the Inbox.
  if (found.part?.root)
    return { inboxStamp: found.part.root.inboxStamp, inbox: [] };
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

/** The page after this one: in the same part, or the first of the next. */
export function nextPage(
  {
    owner,
    watermark,
    roster,
  }: Pick<PageCursor, "owner" | "watermark" | "roster">,
  last: SnapshotRow | undefined,
  moreInPart: boolean,
  part: PartCursor | undefined,
  total: number,
): PageCursor | undefined {
  const ended = !moreInPart && Boolean(part?.remaining);
  if (!last || !(moreInPart || ended)) return undefined;
  const { sort, workId } = last;
  return {
    owner,
    watermark,
    roster,
    sort,
    workId,
    ...(part && !ended ? { part } : {}),
    ...(part && ended
      ? {
          part: { ...part, earlier: part.earlier + total },
          ended,
          // An older Hub finds no kept page here, rather than the list's end.
          watermark: 0,
        }
      : {}),
  };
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
  trackerStamp?: string,
): SnapshotKey => ({
  principalId: access.principalId,
  grantRevision: access.grantRevision,
  scopeDigest: access.scopeDigest,
  audience: access.audience,
  queryDigest: JSON.stringify({
    ...query,
    ...(workRounds ? { workRounds } : {}),
    trackerStamp,
  }),
});

const wantsIcons = (
  access: ViewerAccess,
  views: Query["views"],
  allowIcons: boolean,
) =>
  allowIcons &&
  access.audience === "browser" &&
  (views.includes("work") ||
    views.includes("merge") ||
    views.includes("inbox"));

/** The icons of the repositories that a viewer's query shows. */
export function iconReader(
  repositories: readonly BoundRepository[],
  visible: ReturnType<typeof workRows>["visible"],
  repoIcons:
    | ((
        repositories: readonly BoundRepository[],
      ) => Readonly<Record<string, string>>)
    | undefined,
) {
  return function iconsOf(
    access: ViewerAccess,
    query: Query,
    allowIcons: boolean,
  ): Readonly<Record<string, string>> | undefined {
    if (!wantsIcons(access, query.views, allowIcons) || !repoIcons)
      return undefined;
    const { repoId } = query;
    const allowed = new Set(
      visible(access, repoId === null ? undefined : [repoId]),
    );
    const shown = repositories.filter(({ repositoryId }) =>
      allowed.has(repositoryId),
    );
    const allowedRepos = new Set(shown.map(({ repoId }) => repoId));
    const raw = repoIcons(shown);
    const scoped: Record<string, string> = {};
    for (const [repoId, uri] of Object.entries(raw)) {
      if (allowedRepos.has(repoId)) scoped[repoId] = uri;
    }
    const bounded = boundRepoIcons(scoped, MAX_REPO_ICONS_BYTES);
    return Object.keys(bounded).length > 0 ? bounded : undefined;
  };
}
