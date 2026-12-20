import type { PublicationPreview } from "@jig/protocol/contract";
import type { Queries } from "./connection.ts";
import { assigned, roundOfAttempt } from "./drive-rounds.ts";
import { sourceItemOperations } from "./source-items.ts";
import { sourceItemOf } from "./work-id.ts";

/** Match the host's preview to the offer that authorized this attempt. */
export function matchesRoundPreview(
  db: Queries,
  {
    workId,
    attempt,
    patchDigest,
  }: { workId: string; attempt: number; patchDigest?: string },
  { round, commit, files }: PublicationPreview,
): boolean {
  const offered = roundOfAttempt(db, workId, attempt);
  if (!round) return !offered && files.length > 0;
  return (
    !!offered &&
    offered.prNumber === round.prNumber &&
    offered.headSha === round.headSha &&
    offered.baseSha === round.baseSha &&
    (offered.baseBranch === undefined ||
      offered.baseBranch === round.baseBranch) &&
    (offered.task === "conflict.resolve") ===
      (round.outsideConflictFiles !== undefined) &&
    (round.outsideConflictFiles?.every((path) => files.includes(path)) ??
      true) &&
    patchDigest === round.patchDigest &&
    (patchDigest
      ? files.length > 0
      : commit === round.headSha &&
        files.length === 0 &&
        round.replies.length > 0) &&
    round.replies.every(({ threadId, threadRevision }) =>
      assigned(offered, threadId, threadRevision),
    )
  );
}

export function currentRoundComparison(
  db: Queries,
  workId: string,
  round: NonNullable<PublicationPreview["round"]>,
  head = round.headSha,
): boolean {
  const ref = sourceItemOf(workId);
  const item =
    ref && sourceItemOperations(db).sourceItem(ref.partition, ref.item);
  return (
    item?.state === "open" &&
    item.headSha === head &&
    item.baseSha === round.baseSha &&
    (item.approval?.baseRef === undefined ||
      item.approval.baseRef === round.baseBranch)
  );
}

export function roundInputs(db: Queries, workId: string, attempt: number) {
  const round = roundOfAttempt(db, workId, attempt);
  return (
    round && [
      ...round.points.map(({ id }) => `Review item ${id}`.slice(0, 256)),
      ...round.checks.map(({ name }) => `Check ${name}`.slice(0, 256)),
    ]
  );
}
