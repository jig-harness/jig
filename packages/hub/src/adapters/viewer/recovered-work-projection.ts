// Scope: `work.show` and `work.list` over the recovered storage. The viewer's
// repositories are settled before anything is read, so a hidden item gives the
// answer of an absent one and is in no page and no count.
import {
  refuse,
  succeed,
  type ViewerProjection,
} from "../../core/viewer/ports.ts";
import type {
  RecoveredHubStorage,
  SourceItemView,
} from "../../storage/index.ts";
import { type BoundRepository, workRows } from "./work-rows.ts";

type WorkReads = Pick<ViewerProjection, "work.list" | "work.show">;
type Reply<N extends keyof WorkReads> = Extract<
  Awaited<ReturnType<WorkReads[N]>>,
  { ok: true }
>["value"];
type ApprovalHistory = Reply<"work.show">["approvalHistory"];

export interface RecoveredWorkProjectionOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    "workItem" | "openWorkItems" | "approvalEvents" | "linkedItems"
  >;
  readonly repositories: readonly BoundRepository[];
  readonly now: () => number;
}

const PAGE = 50;
/** The contract's limit. A complete history never has more. */
const MAX_EVENTS = 64;

export function createRecoveredWorkProjection({
  storage,
  repositories,
  now,
}: RecoveredWorkProjectionOptions) {
  const { names, nameOf, visible, rowOf } = workRows({ storage, repositories });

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

  const reads: WorkReads = {
    "work.show"({ workId }, { access }) {
      const work = storage.workItem(workId, visible(access));
      const history = work && approvalHistory(work.item);
      const row =
        work &&
        rowOf(
          work,
          access,
          now(),
          // The contract has no field for the coverage of an issue's history.
          history ? "" : `History coverage: ${work.item.historyCoverage}.`,
        );
      if (!row)
        return refuse("not-found", "No such work is visible to the viewer.");
      const { attempt } = work;
      return succeed({
        row,
        ...(history ? { approvalHistory: history } : {}),
        activeAttempt: attempt?.terminal === null ? attempt.number : null,
      });
    },

    /** One page of the newest open work. There is no next page yet, and a
     * filter or order this list does not have is refused, never ignored. */
    "work.list"({ limit = PAGE, pageCursor, sort, filter }, { access }) {
      if (pageCursor !== undefined)
        return refuse("cursor-invalid", "This list has one page.");
      const { repoIds, ...others } = filter ?? {};
      if (sort || Object.keys(others).length)
        return refuse("invalid-request", "This list has no such filter.");
      const found = storage.openWorkItems(visible(access, repoIds), limit);
      const nowMs = now();
      return succeed({
        items: found.items
          .map((work) => rowOf(work, access, nowMs))
          .filter((row) => row !== undefined),
        page: {
          limit,
          nextCursor: null,
          hasMore: found.total > limit,
          watermarkRevision: found.revision,
          totalEstimate: found.total,
        },
      });
    },
  };

  return {
    ...reads,
    /** The repository some work belongs to, or undefined when none is bound. */
    repositoryOf(workId: string): string | undefined {
      const work = storage.workItem(workId, [...names.keys()]);
      return work && nameOf(work.item);
    },
  };
}
