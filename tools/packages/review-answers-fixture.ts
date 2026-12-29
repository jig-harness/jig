// Scope: shared review.respond order fixture for the review-answers tests.
import { digestOf } from "../../packages/dispatcher/src/publisher/proposal.ts";

export const sampleReviewOrder = (
  threads = [{ threadId: "t1", threadRevision: 1 }],
) => ({
  kind: "review.respond" as const,
  v: 1 as const,
  id: "order-1",
  payload: {
    workId: "pull:github.com:12345:41",
    attempt: 1,
    authorityGeneration: 1,
    repo: "sample/widgets",
    prNumber: 41,
    headSha: "a".repeat(40),
    threads,
    snapshot: {
      mode: "file-ref" as const,
      snapshotDigest: digestOf("{}"),
      evidenceRevision: 1,
      snapshotRef: "snapshot.json",
    },
    execution: {
      workspaceRef: "/workspace/ws",
      outputDir: "r1",
      procedure: "resolve-review-comments",
      model: "default",
      deadlineAtMs: 2_000_000_000_000,
    },
    publicationMode: "proposal-only" as const,
  },
});
