/** The dispatcher's frames: a read of the hub, and a work order with its snapshot file. */
import { digestOf, targetLists } from "./review-frames.ts";
import type { Finding } from "./review-inventory.ts";
import type { Binding } from "./review-types.ts";

export interface ReviewPage {
  inventoryDigest: string;
  offset: number;
  total: number;
}

export function readRequest(
  at: number,
  workId: string,
  page: ReviewPage | null,
  include = "review",
) {
  return {
    kind: "world.read",
    v: 1,
    id: `read-${at}`,
    payload: {
      workId,
      include: [include],
      ...(page ? { reviewContinuation: page } : {}),
    },
  };
}

/** The file that carries one page's targets to the worker. */
export function snapshotFile(
  binding: Binding,
  reviewPage: ReviewPage,
  findings: readonly Finding[],
  nowMs: number,
) {
  const { workId, repo, prNumber, headSha, baseSha } = binding;
  return {
    snapshotId: digestOf([reviewPage, nowMs]).slice("sha256:".length, 39),
    workId,
    repo,
    evidenceRevision: binding.evidenceRevision,
    authorityGeneration: binding.authorityGeneration,
    observedAtMs: nowMs,
    pr: {
      prNumber,
      branch: "topic",
      headSha,
      baseSha,
      mergeableState: "clean",
    },
    reviewPage,
    ...targetLists(findings),
  };
}

export function workOrder(
  order: string,
  binding: Binding,
  reviewPage: ReviewPage,
  file: object,
  nowMs: number,
) {
  const { workId, attempt, authorityGeneration, evidenceRevision } = binding;
  return {
    kind: "review.respond",
    v: 1,
    id: order,
    payload: {
      workId,
      attempt,
      authorityGeneration,
      repo: binding.repo,
      prNumber: binding.prNumber,
      headSha: binding.headSha,
      threads: [],
      threadsInSnapshot: true,
      reviewPage,
      snapshot: {
        mode: "file-ref",
        snapshotDigest: digestOf(file),
        evidenceRevision,
        snapshotRef: `snapshots/${order}.json`,
      },
      execution: {
        workspaceRef: `worktrees/${workId}`,
        outputDir: `artifacts/${order}`,
        procedure: "resolve-review-comments",
        model: "sample",
        deadlineAtMs: nowMs + 600_000,
      },
      publicationMode: "proposal-only",
    },
  };
}
