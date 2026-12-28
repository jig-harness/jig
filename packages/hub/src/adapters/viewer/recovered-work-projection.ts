// Scope: `work.show` over the recovered storage. The viewer's repositories are
// settled before anything is read, so a hidden item gives the answer of an
// absent one.
import { fleetScopeOn, hostsOn } from "../../core/viewer/access.ts";
import {
  refuse,
  succeed,
  type ViewerAccess,
  type ViewerProjection,
} from "../../core/viewer/ports.ts";
import { safeDisplayLabel } from "../../storage/host-names.ts";
import type {
  RecoveredHubStorage,
  SourceItemView,
  WorkItem,
} from "../../storage/index.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";

type WorkReads = Pick<ViewerProjection, "work.show">;
type Reply<N extends keyof WorkReads> = Extract<
  Awaited<ReturnType<WorkReads[N]>>,
  { ok: true }
>["value"];
type ApprovalHistory = Reply<"work.show">["approvalHistory"];

export interface RecoveredWorkProjectionOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    "workItem" | "approvalEvents" | "linkedItems"
  > &
    Partial<Pick<RecoveredHubStorage, "hostRecord">>;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

/** The contract's limit. A complete history never has more. */
const MAX_EVENTS = 64;

export function createRecoveredWorkProjection({
  storage,
  repositories,
  now,
}: RecoveredWorkProjectionOptions) {
  // The page of one item leaves nothing out: its links are read strictly.
  const { nameOf, scope, rowOf } = workRows({
    storage: { listedLinks: storage.linkedItems },
    repositories,
  });

  function approvalHistory(item: SourceItemView): ApprovalHistory {
    const { approval } = item;
    if (!approval) return undefined;
    const { events, whole } = storage.approvalEvents(item);
    const { historyCoverage } = item;
    return {
      baseRef: approval.baseRef,
      forgeDecision: approval.decision,
      coverage:
        historyCoverage === "complete" && !whole ? "partial" : historyCoverage,
      events: events.slice(-MAX_EVENTS),
    } as ApprovalHistory;
  }

  function ranOnOf(
    { attempt }: WorkItem,
    repoId: string,
    access: ViewerAccess,
  ): Reply<"work.show">["ranOn"] {
    if (!attempt) return undefined;
    const host = storage.hostRecord?.(attempt.hostId);
    if (!host) return undefined;
    const place = attempt.executionPlace;
    const canSeePersonal =
      fleetScopeOn(access, repoId) === "all" ||
      hostsOn(access, repoId).includes(attempt.hostId);
    if (host.hostKind === "personal" && !canSeePersonal)
      return { name: null, ...(place ? { place } : {}) };
    const name = safeDisplayLabel(host.label);
    if (!name) return undefined;
    return { name, ...(place ? { place } : {}) };
  }

  const reads = {
    "work.show"(
      { workId }: Parameters<WorkReads["work.show"]>[0],
      { access }: Parameters<WorkReads["work.show"]>[1],
      atMs = now(),
    ) {
      const work = storage.workItem(workId, scope(access));
      const history = work && approvalHistory(work.item);
      const row =
        work &&
        rowOf(
          work,
          access,
          atMs,
          // The contract has no field for the coverage of an issue's history.
          history ? "" : `History coverage: ${work.item.historyCoverage}.`,
        );
      if (!row)
        return refuse("not-found", "No such work is visible to the viewer.");
      const { attempt } = work;
      const ranOn = ranOnOf(work, row.repoId, access);
      return succeed({
        row,
        ...(ranOn ? { ranOn } : {}),
        ...(history ? { approvalHistory: history } : {}),
        activeAttempt: attempt?.terminal === null ? attempt.number : null,
      });
    },
  } satisfies WorkReads;

  return {
    ...reads,
    /** The repository some work belongs to, or undefined when none is bound. */
    repositoryOf(workId: string): string | undefined {
      const work = storage.workItem(workId, scope());
      return work && nameOf(work.item);
    },
  };
}
