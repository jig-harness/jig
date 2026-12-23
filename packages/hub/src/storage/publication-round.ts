import type { PublicationPreview } from "@jig/protocol/contract";
import type { Queries } from "./connection.ts";
import { assigned, roundOfAttempt } from "./drive-rounds.ts";
import { sourceItemOperations } from "./source-items.ts";
import { sourceItemOf } from "./work-id.ts";

type RoundPreview = NonNullable<PublicationPreview["round"]>;

function matchesConflictFiles(
  conflict: RoundPreview["conflict"],
  files: readonly string[],
  isConflictRound: boolean,
) {
  if (!conflict) return !isConflictRound;
  const paths = new Set(conflict.files.map(({ path }) => path));
  return (
    isConflictRound &&
    paths.size === conflict.files.length &&
    [...paths].every((path) => files.includes(path)) &&
    conflict.outside.every((path) => !paths.has(path) && files.includes(path))
  );
}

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
    matchesConflictFiles(
      round.conflict,
      files,
      offered.task === "conflict.resolve",
    ) &&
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
    // A conflict round keeps its merge against the base it was offered for;
    // the publisher rechecks that the base still contains that commit.
    (!!round.conflict || item.baseSha === round.baseSha) &&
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
