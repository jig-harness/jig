// Scope: publish one verified drive proposal through the host's reservation ledger.
import type {
  EffectReconcileRequest,
  ForgePrWriteTarget,
  GitPushTarget,
  ReviewProposedReply,
} from "@jig/protocol/contract";
import type {
  ReviewReplyArtifactContent,
  WorkerSnapshotFile,
} from "@jig/protocol/worker-files";

type Proof = Extract<
  EffectReconcileRequest["payload"],
  { resolution: "confirmed-applied" }
>["appliedProof"];
type Refusal = Extract<
  EffectReconcileRequest["payload"],
  { resolution: "definite-refusal" }
>["refusalProof"];
type HandedOver = { readonly applied: Proof } | { readonly refused: Refusal };
type PushTarget = GitPushTarget & { readonly expectedHeadSha: string };
type ThreadTarget = ForgePrWriteTarget & {
  readonly action: "reply-thread" | "resolve-thread";
  readonly threadId: string;
  readonly threadRevision: number;
};
type Effect =
  | { readonly effectKind: "git.push"; readonly target: PushTarget }
  | { readonly effectKind: "forge.write"; readonly target: ThreadTarget };
type ThreadReply = ReviewReplyArtifactContent["replies"][number];
type ThreadOutcome = ReviewProposedReply["payload"]["threadOutcomes"][number];

export interface DrivePublisher {
  /** An attempt-bound ledger call. Returns only a durably settled applied proof. */
  perform(
    effect: Effect,
    handOver: () => Promise<HandedOver>,
  ): Promise<Proof | undefined>;
  /** Update only when the remote still has expectedHeadSha and the commit fast-forwards it. */
  pushExisting(target: PushTarget, prNumber: number): Promise<HandedOver>;
  /** Recheck the open PR, same-repo branch, head and assigned thread revision at handover. */
  writeThread(
    target: ThreadTarget,
    guard: {
      readonly branch: string;
      readonly headSha: string;
      readonly body: string;
      readonly replyRecordId?: string;
    },
  ): Promise<HandedOver>;
}

type PinnedPull = WorkerSnapshotFile & {
  pr: NonNullable<WorkerSnapshotFile["pr"]>;
};

export interface DrivePublication {
  /** The trusted snapshot pinned to the claimed order by the dispatcher. */
  readonly frozen: PinnedPull;
  /** A verified patch prepared against this exact head in the publisher's repository. */
  readonly patch?: {
    readonly expectedHeadSha: string;
    readonly commitSha: string;
    readonly patchDigest: string;
  };
  /** Verified artifact contents and outcomes from the matching worker response. */
  readonly review?: {
    readonly outcomes: readonly ThreadOutcome[];
    readonly replies: readonly ThreadReply[];
  };
}

function agreesToReply(outcome: ThreadOutcome) {
  return outcome.disposition === "fixed" || outcome.disposition === "replied";
}

function assignedReplies(
  request: DrivePublication,
): readonly ThreadReply[] | undefined {
  const { review, frozen } = request;
  if (!review) return [];
  const threads = frozen.threads?.filter(({ resolved }) => !resolved);
  if (!threads?.length || threads.length !== review.outcomes.length) return;
  const outcomes = new Map(
    review.outcomes.map((outcome) => [outcome.threadId, outcome]),
  );
  if (
    outcomes.size !== threads.length ||
    !threads.every(
      (thread) =>
        outcomes.get(thread.threadId)?.threadRevision === thread.threadRevision,
    )
  )
    return;

  // Nothing was fixed if no patch came with it, so nobody may be told so.
  if (
    !request.patch &&
    review.outcomes.some(({ disposition }) => disposition === "fixed")
  )
    return;

  const seen = new Set<string>();
  const settled: ThreadReply[] = [];
  for (const reply of review.replies) {
    const outcome = outcomes.get(reply.threadId);
    if (
      !outcome ||
      outcome.threadRevision !== reply.threadRevision ||
      seen.has(reply.threadId)
    )
      return;
    seen.add(reply.threadId);
    if (agreesToReply(outcome)) settled.push(reply);
  }
  if (
    review.outcomes.some(
      (outcome) =>
        outcome.disposition === "replied" && !seen.has(outcome.threadId),
    )
  )
    return;
  return settled;
}

async function settleThread(
  publisher: DrivePublisher,
  frozen: PinnedPull,
  headSha: string,
  reply: ThreadReply,
): Promise<boolean> {
  const { pr, repo, authorityGeneration } = frozen;
  const body = reply.body;
  const target: ThreadTarget = {
    action: "reply-thread",
    repo,
    prNumber: pr.prNumber,
    bodyDigest: `sha256:${new Bun.CryptoHasher("sha256").update(body).digest("hex")}`,
    threadId: reply.threadId,
    threadRevision: reply.threadRevision,
    bindingAuthorityGeneration: authorityGeneration,
  };
  const guard = { branch: pr.branch, headSha, body };
  const proof = await publisher.perform(
    { effectKind: "forge.write", target },
    () => publisher.writeThread(target, guard),
  );
  if (proof?.kind !== "forge-write-applied") return false;
  if (!reply.resolve) return true;

  const resolve = { ...target, action: "resolve-thread" as const };
  const result = await publisher.perform(
    { effectKind: "forge.write", target: resolve },
    () =>
      publisher.writeThread(resolve, {
        ...guard,
        replyRecordId: proof.forgeRecordId,
      }),
  );
  return result?.kind === "forge-write-applied";
}

async function pushPatch(
  publisher: DrivePublisher,
  frozen: PinnedPull,
  patch: NonNullable<DrivePublication["patch"]>,
): Promise<boolean> {
  const { pr, repo, authorityGeneration } = frozen;
  if (patch.expectedHeadSha !== pr.headSha || patch.commitSha === pr.headSha)
    return false;
  const target = {
    repo,
    branch: pr.branch,
    expectedHeadSha: pr.headSha,
    expectedNewHeadSha: patch.commitSha,
    patchDigest: patch.patchDigest,
    bindingAuthorityGeneration: authorityGeneration,
  };
  const proof = await publisher.perform(
    { effectKind: "git.push", target },
    () => publisher.pushExisting(target, pr.prNumber),
  );
  return (
    proof?.kind === "git-push-applied" &&
    proof.observedCommitSha === patch.commitSha
  );
}

export async function publishDriveRound(
  request: DrivePublication,
  publisher: DrivePublisher,
): Promise<"published" | "owner" | "incomplete"> {
  const { frozen, patch } = request;
  const { pr } = frozen;
  const replies = assignedReplies(request);
  if (!replies) return "incomplete";
  const needsOwner = request.review?.outcomes.some(
    ({ disposition }) =>
      disposition === "needs-human" || disposition === "deferred",
  );
  if (!patch && replies.length === 0)
    return needsOwner ? "owner" : "incomplete";

  if (patch && !(await pushPatch(publisher, frozen, patch)))
    return "incomplete";

  for (const reply of replies)
    if (
      !(await settleThread(
        publisher,
        frozen,
        patch?.commitSha ?? pr.headSha,
        reply,
      ))
    )
      return "incomplete";
  return needsOwner ? "owner" : "published";
}
