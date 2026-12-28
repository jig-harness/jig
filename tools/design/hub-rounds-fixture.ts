// Scope: the reads that review rounds are made of, as the Hub's own sources
// store them.
import { expect } from "bun:test";
import { repoPartition } from "../../packages/hub/src/storage/records.ts";
import type { TestHub } from "../packages/hub-enrollment-fixture.ts";
import { pullRead, readCommit } from "./hub-storage-read-fixture.ts";

interface Repository {
  readonly repositoryId: string;
  readonly repoId: string;
}

/** One trusted read of a pull request, told to every projection. */
export async function commitForge(
  hub: TestHub,
  repo: Repository,
  prNumber: number,
  observedAtMs: number,
  extra: Partial<Parameters<typeof pullRead>[0]> = {},
  reviewThreads?: NonNullable<
    Parameters<typeof readCommit>[2]
  >["reviewThreads"],
) {
  const partition = repoPartition("github.com", repo.repositoryId);
  const target = JSON.stringify(["pull", prNumber]);
  const captured = hub.hub.captureSourceTarget({ partition, target });
  const read = {
    ...pullRead({
      sourceInstanceId: "github.com",
      repo: repo.repoId,
      prNumber,
      observedAtMs,
      ...extra,
    }),
    repositoryId: repo.repositoryId,
  };
  expect(
    await hub.hub.recordTrustedRead(
      readCommit(captured, [read], {
        sourceUpdatedAtMs: observedAtMs,
        ...(reviewThreads === undefined ? {} : { reviewThreads }),
      }),
    ),
  ).toMatchObject({ ok: true });
  for (;;) {
    const position = hub.hub.nextSourceInvalidation(partition);
    if (!position) break;
    expect(await hub.hub.applySourceInvalidation(position)).toMatchObject({
      ok: true,
    });
    expect(
      await hub.hub.confirmSourceInvalidation(position, observedAtMs),
    ).toMatchObject({ ok: true });
  }
}

/** One thread of a review page, with a comment at each of these times. */
export const reviewThread = (
  threadId: string,
  commentedAtMs: readonly number[],
  resolved = false,
) => ({
  threadId,
  threadRevision: 1,
  path: "src/index.ts",
  line: 10,
  resolved,
  comments: commentedAtMs.map((createdAtMs) => ({
    author: "rev",
    createdAtMs,
    body: "Note",
  })),
});

/** The whole review of a pull request, read as one page. */
export async function commitReview(
  hub: TestHub,
  repo: Repository,
  read: { prNumber: number; headSha: string; observedAtMs: number },
  threads: readonly ReturnType<typeof reviewThread>[],
) {
  const digit = (read.observedAtMs % 16).toString(16);
  expect(
    await hub.hub.recordReviewPage({
      sourceInstanceId: "github.com",
      repositoryId: repo.repositoryId,
      ...read,
      reviewPage: {
        inventoryDigest: `sha256:${digit.repeat(64)}`,
        offset: 0,
        total: threads.length,
      },
      summaryFindings: [],
      threads: [...threads],
    }),
  ).toMatchObject({ ok: true });
}
