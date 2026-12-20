// Scope: `work.show` over the recovered storage. The viewer's repositories are
// settled before anything is read, so a hidden item gives the answer of an
// absent one.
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
  >;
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
