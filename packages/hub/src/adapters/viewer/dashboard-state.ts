import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type {
  FeedChanges,
  FeedPosition,
  RecoveredHubStorage,
} from "../../storage/index.ts";
import type { ReadTurn } from "../../storage/viewer-read.ts";
import {
  trackerKeyStamp,
  type WorkRepository,
} from "../../storage/work-repositories.ts";
import { type CursorOwner, ownerOf } from "./cursor.ts";
import type { FeedQuery } from "./feed-read-slices.ts";
import { createInboxItems, type InboxSnapshot } from "./inbox-items.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";

type Storage = Parameters<Parameters<RecoveredHubStorage["readViewer"]>[1]>[0];
export type DashboardReader = ReturnType<typeof dashboardState>;

interface DashboardState {
  readonly position: FeedPosition;
  readonly deadline: number;
  readonly members: ReadonlySet<string>;
  readonly workGroupMembers: ReadonlySet<string>;
  readonly inbox: InboxSnapshot;
  readonly size: number;
  readonly changes: Map<string, FeedChanges | undefined>;
  readonly projectedRows: Map<string, ViewerRowUpdate | null>;
}

function precedingRead(
  storage: Storage,
  position: FeedPosition,
  previous?: DashboardState,
) {
  if (
    !previous ||
    previous.position.purgeStamp !== position.purgeStamp ||
    position.atMs >= previous.deadline
  )
    return {};
  const changed = storage.dashboardIssueReads(previous.position.serial);
  if (!changed) return {};
  const { inbox } = previous;
  const workGroupMembers = changed.sameWorkGroups
    ? previous.workGroupMembers
    : undefined;
  const subjects = inbox.reusableSubjects;
  if (subjects && !changed.items.some((id) => subjects.has(id)))
    return { inbox, workGroupMembers, deadline: previous.deadline };
  const managedPulls = inbox.managedPulls;
  return {
    workGroupMembers,
    managedPulls: managedPulls?.needsFreshSource ? undefined : managedPulls,
  };
}

/** The viewer read queue pins one SQLite position at a time. Readers of the
 * same grant and query can use its membership and Inbox until a decision or
 * a clock deadline changes them. The cache holds no cursor-specific answer. */
export function dashboardState(
  repositories: readonly BoundRepository[],
  pickupLabels: readonly string[],
  epoch: number,
) {
  const saved = new Map<string, DashboardState>();
  const maxEntries = 32;
  const maxRows = 4_000;
  let size = 0;

  function forget(key: string) {
    size -= saved.get(key)?.size ?? 0;
    saved.delete(key);
  }

  async function groupedMembers(
    storage: Storage,
    turn: ReadTurn,
    access: ViewerAccess,
    scoped: readonly WorkRepository[],
    visible: readonly WorkRepository[],
    query: FeedQuery,
  ) {
    await turn(true);
    const { names, nameOf } = workRows({ storage, repositories });
    const reading = storage.dashboardGroups(scoped, visible, {
      principalId: access.principalId,
      identities: access.workIdentities ?? [],
      forgeLogins: access,
      everyone: false,
      repositoryNames: names,
      repositoryNameOf: nameOf,
      pickupLabels,
    });
    let next = reading.next();
    while (!next.done) {
      await turn();
      next = reading.next();
    }
    const { active, pulls, queue, mergePulls } = next.value;
    return new Set([
      ...active.keys(),
      ...pulls.keys(),
      ...queue.keys(),
      ...(query.views.includes("merge") ? mergePulls : []),
    ]);
  }

  async function read(
    storage: Storage,
    turn: ReadTurn,
    access: ViewerAccess,
    scoped: readonly WorkRepository[],
    visible: readonly WorkRepository[],
    query: FeedQuery,
    position: FeedPosition,
    previous?: DashboardState,
  ): Promise<DashboardState> {
    const preceding = precedingRead(storage, position, previous);
    const inbox =
      preceding.inbox ??
      (await createInboxItems({ storage, repositories }).itemsInSlices(
        turn,
        access,
        scoped,
        position.atMs,
        true,
        preceding.managedPulls,
      ));
    const workGroupMembers =
      preceding.workGroupMembers ??
      (await groupedMembers(storage, turn, access, scoped, visible, query));
    const members = new Set([...workGroupMembers, ...(inbox.attention ?? [])]);
    let deadline =
      preceding.deadline ?? storage.dashboardDeadline(position.atMs);
    for (const work of inbox.candidates?.values() ?? [])
      deadline = Math.min(
        deadline,
        work?.repair?.reviewExpiresAtMs ?? Number.POSITIVE_INFINITY,
      );
    return {
      position,
      members,
      workGroupMembers,
      inbox,
      changes: new Map<string, FeedChanges | undefined>(),
      projectedRows: new Map<string, ViewerRowUpdate | null>(),
      deadline,
      size:
        members.size +
        workGroupMembers.size +
        (inbox.candidates?.size ?? 0) +
        inbox.items.length +
        (inbox.reusableSubjects?.size ?? 0) +
        (inbox.managedPulls?.members.length ?? 0) +
        (inbox.managedPulls?.inbox.length ?? 0),
    };
  }

  return async (
    storage: Storage,
    turn: ReadTurn,
    access: ViewerAccess,
    scoped: readonly WorkRepository[],
    visible: readonly WorkRepository[],
    query: FeedQuery,
    position: FeedPosition,
  ): Promise<DashboardState> => {
    const owner: CursorOwner = ownerOf(access, epoch);
    const key = JSON.stringify([owner, query, trackerKeyStamp(scoped)]);
    // What a read past damage finds is not kept, and it needs nothing kept.
    if (storage.damaged)
      return await read(
        storage,
        turn,
        access,
        scoped,
        visible,
        query,
        position,
      );
    const match = saved.get(key);
    if (
      match &&
      match.position.serial === position.serial &&
      match.position.purgeStamp === position.purgeStamp &&
      match.position.atMs <= position.atMs &&
      position.atMs < match.deadline
    ) {
      saved.delete(key);
      saved.set(key, match);
      return match;
    }
    forget(key);

    const current = await read(
      storage,
      turn,
      access,
      scoped,
      visible,
      query,
      position,
      match,
    );
    if (current.size <= maxRows) {
      saved.set(key, current);
      size += current.size;
      for (const eldest of saved.keys()) {
        if (saved.size <= maxEntries && size <= maxRows) break;
        forget(eldest);
      }
    }
    return current;
  };
}

/** The journal may be read once for viewers at the same starting position.
 * Their prior memberships and the replies built from them remain separate. */
export async function dashboardChangesSince(
  state: DashboardState,
  storage: Storage,
  turn: ReadTurn,
  since: FeedPosition,
  repositories: readonly WorkRepository[],
  workRounds: boolean | undefined,
) {
  const key = JSON.stringify([since.serial, since.atMs, workRounds === true]);
  if (state.changes.has(key)) return state.changes.get(key);
  const changes = await storage.feedChangesInSlices(
    turn,
    since,
    state.position.atMs,
    repositories,
    workRounds,
  );
  if ((changes?.work.size ?? 0) <= 256) {
    state.changes.clear();
    state.changes.set(key, changes);
  }
  return changes;
}
