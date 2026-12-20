// Scope: construct existing proposal-only worker orders for a claimed PR round.
import type {
  CiRepairOrder,
  ConflictResolveOrder,
  ReviewRespondOrder,
  WorkOfferedEvent,
} from "@jig/protocol/contract";
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";

type DriveOrder = ConflictResolveOrder | ReviewRespondOrder | CiRepairOrder;
type Offered = WorkOfferedEvent["payload"];
type ClaimedOrder = Pick<
  ConflictResolveOrder["payload"],
  "attempt" | "execution" | "snapshot" | "authorityGeneration"
>;

type RoundOffer = Pick<
  Offered,
  "actionKind" | "target" | "repo" | "workId" | "evidenceRevision"
>;
type PullTarget = Extract<Offered["target"], { targetKind: "pr-branch" }>;

function matchesClaim(
  offer: RoundOffer,
  target: PullTarget,
  claim: ClaimedOrder,
  frozen: WorkerSnapshotFile,
): boolean {
  const { pr } = frozen;
  return (
    pr !== undefined &&
    offer.workId === frozen.workId &&
    offer.repo === frozen.repo &&
    offer.evidenceRevision === frozen.evidenceRevision &&
    offer.evidenceRevision === claim.snapshot.evidenceRevision &&
    claim.snapshot.mode === "file-ref" &&
    claim.authorityGeneration === frozen.authorityGeneration &&
    pr.prNumber === target.prNumber &&
    pr.branch === target.branch &&
    pr.headSha === target.headSha &&
    pr.baseSha === target.baseSha
  );
}

export function driveOrder(
  id: string,
  offer: RoundOffer,
  claim: ClaimedOrder,
  frozen: WorkerSnapshotFile,
): DriveOrder | undefined {
  const { target, workId, repo } = offer;
  if (
    target.targetKind !== "pr-branch" ||
    !matchesClaim(offer, target, claim, frozen)
  )
    return;
  const { attempt, execution, snapshot, authorityGeneration } = claim;
  const { prNumber, branch, headSha, baseSha } = target;
  const shared = { id, v: 1 as const };
  const payload = {
    attempt,
    execution,
    snapshot,
    workId,
    repo,
    authorityGeneration,
    prNumber,
    headSha,
    publicationMode: "proposal-only" as const,
  };
  switch (offer.actionKind) {
    case "conflict.resolve":
      return {
        ...shared,
        kind: offer.actionKind,
        payload: { ...payload, branch, baseSha },
      };
    case "review.respond": {
      const threads = frozen.threads?.filter(({ resolved }) => !resolved);
      if (
        !threads?.length ||
        threads.length > 50 ||
        frozen.reviewPage ||
        frozen.summaryFindings?.length
      )
        return;
      return {
        ...shared,
        kind: offer.actionKind,
        payload: {
          ...payload,
          threads: threads.map(({ threadId, threadRevision }) => ({
            threadId,
            threadRevision,
          })),
        },
      };
    }
    case "ci.repair": {
      const checks = frozen.failedChecks;
      if (!checks?.length || checks.length !== target.failedCheckCount) return;
      return {
        ...shared,
        kind: offer.actionKind,
        payload: {
          ...payload,
          branch,
          failedChecks: checks.map(({ checkName }) => checkName),
        },
      };
    }
    default:
      return undefined;
  }
}
