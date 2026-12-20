// Scope: translate a drive decision into the ordinary offer storage call.
import type { WorkOfferedEvent } from "@jig/protocol/contract";
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";
import type { WorkOffer } from "../storage/work.ts";
import {
  type DriveDecision,
  type DriveFacts,
  type DriveTask,
  nextDriveRound,
} from "./round.ts";

type Offered = WorkOfferedEvent["payload"];
type PullTarget = Extract<Offered["target"], { targetKind: "pr-branch" }>;
type Placement = Pick<
  WorkOffer,
  "offerId" | "target" | "hostId" | "boot" | "grantRevision" | "inputs"
> & {
  readonly lifetimeMs: number;
  readonly sourceInstanceId: string;
  readonly repositoryId: string;
};
type Terms = Omit<Placement, "sourceInstanceId" | "repositoryId"> &
  Pick<WorkOffer, "workId" | "evidenceRevision" | "targets"> & {
    readonly repo: string;
    readonly actionKind: DriveTask;
    readonly offered: PullTarget;
  };

export interface DriveOfferStore {
  /**
   * Use the ordinary work offer write. In that same decision require the PR's
   * head, evidence, and round history to match, then pin the worker snapshot.
   * The ordinary offer and claim gates own branch and work exclusivity.
   */
  offerWork(
    terms: Terms,
    guard: {
      readonly headSha: string;
      readonly expectedPriorRounds: number;
      readonly snapshot: WorkerSnapshotFile;
    },
  ): Promise<boolean>;
}

export async function offerDriveRound(
  facts: DriveFacts,
  placement: Placement,
  store: DriveOfferStore,
): Promise<
  Exclude<DriveDecision, { round: number }> | { kind: "offered" | "refused" }
> {
  const decision = nextDriveRound(facts);
  if (!("round" in decision)) return decision;
  const { snapshot } = facts;
  const { pr } = snapshot;
  if (!pr) return { kind: "refused" };
  const { sourceInstanceId, repositoryId, ...terms } = placement;
  const { workId, repo, evidenceRevision } = snapshot;
  const threads = snapshot.threads?.filter((thread) => !thread.resolved);
  const pinned = {
    ...snapshot,
    ...(decision.kind === "review.respond" && threads && { threads }),
    ...(decision.kind === "ci.repair" && {
      failedChecks: decision.failedChecks,
    }),
  };
  const stored = await store.offerWork(
    {
      ...terms,
      workId,
      repo,
      evidenceRevision,
      actionKind: decision.kind,
      offered: {
        targetKind: "pr-branch",
        prNumber: pr.prNumber,
        branch: pr.branch,
        headSha: pr.headSha,
        baseSha: pr.baseSha,
        ...(decision.kind === "ci.repair" && {
          failedCheckCount: decision.failedChecks.length,
        }),
      },
      targets: [
        {
          kind: "branch",
          sourceInstanceId,
          repositoryId,
          ref: `refs/heads/${pr.branch}`,
        },
      ],
    },
    {
      headSha: decision.headSha,
      expectedPriorRounds: decision.round - 1,
      snapshot: pinned,
    },
  );
  return { kind: stored ? "offered" : "refused" };
}
