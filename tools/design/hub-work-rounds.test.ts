// Scope: end-to-end verification of `work.rounds` (`/feed/work/rounds`):
// round boundaries by headSha, measured zero vs unread comments as distinct
// answers, CI failures and merge conflicts, narrowed grants withholding
// affected rounds at once, and older client compatibility.
import { expect, test } from "bun:test";
import {
  WORK_ROUNDS_PATH,
  type WorkRoundsReply,
} from "../../packages/protocol/src/work-rounds.ts";
import { repoPartition } from "../../packages/hub/src/storage/records.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "../packages/hub-enrollment-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  browser,
  frame,
  hello,
} from "../packages/hub-viewer-requests.ts";
import { pullRead, readCommit, sha } from "./hub-storage-read-fixture.ts";

const HOUR = 3_600_000;
const DAY_MS = 86_400_000;
const REPO_A = { repositoryId: "repo-a", repoId: "example/alpha" };
const REPO_B = { repositoryId: "repo-b", repoId: "example/beta" };
const REPOSITORIES = [REPO_A, REPO_B] as const;

async function commitForge(
  hub: Awaited<ReturnType<typeof openHub>>,
  repo: { repositoryId: string; repoId: string },
  prNumber: number,
  observedAtMs: number,
  extra: Partial<Parameters<typeof pullRead>[0]> = {},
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
      readCommit(captured, [read], { sourceUpdatedAtMs: observedAtMs }),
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

async function commitCi(
  hub: Awaited<ReturnType<typeof openHub>>,
  repo: { repositoryId: string; repoId: string },
  headSha: string,
  checkName: string,
  status: "passed" | "failed",
  observedAtMs: number,
) {
  const partition = repoPartition("github.com", repo.repositoryId);
  const target = JSON.stringify(["commit", headSha]);
  const captured = hub.hub.captureSourceTarget({ partition, target });
  expect(
    await hub.hub.recordTrustedRead(
      readCommit(
        captured,
        [
          {
            kind: "ci",
            repositoryId: repo.repositoryId,
            observation: {
              sourceInstanceId: "github.com",
              repo: repo.repoId,
              provider: "github-actions",
              runId: `run-${headSha.slice(0, 6)}-${checkName}`,
              runAttempt: 1,
              headSha,
              checkName,
              observedAtMs,
              status,
            },
          },
        ],
        { sourceUpdatedAtMs: observedAtMs },
      ),
    ),
  ).toMatchObject({ ok: true });
}

test("work.rounds distinguishes measured zero new comments from unread rounds, tracks boundaries, and keeps older clients working", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await openHub(scratch, "work-rounds", {
    repositories: REPOSITORIES,
  });
  await hub.hub.addPartition(repoPartition("github.com", REPO_A.repositoryId));
  await hub.admin.allowViewer({
    viewer: ALICE,
    capabilities: ["work.read"],
    repositories: [REPO_A.repoId],
    fleetScope: "all",
    lifetimeMs: 90 * DAY_MS,
    actor: "operator",
  });

  // Older client hello stays unaffected.
  expect(await hello(hub, asAlice)).toMatchObject({ status: 200 });

  const sha1 = sha("1");
  const sha2 = sha("2");
  const sha3 = sha("3");

  // Round 1 (sha1): 1 thread with 2 comments, 1 failing CI check, dirty conflict.
  await commitForge(hub, REPO_A, 7, base + HOUR, {
    headSha: sha1,
    mergeableState: "dirty",
  });
  await commitForge(hub, REPO_A, 7, base + 2 * HOUR, {
    headSha: sha1,
    mergeableState: "clean",
  });
  expect(
    await hub.hub.recordReviewPage({
      sourceInstanceId: "github.com",
      repositoryId: REPO_A.repositoryId,
      prNumber: 7,
      headSha: sha1,
      observedAtMs: base + 2 * HOUR,
      reviewPage: {
        inventoryDigest: `sha256:${"a".repeat(64)}`,
        offset: 0,
        total: 1,
      },
      summaryFindings: [],
      threads: [
        {
          threadId: "t-1",
          threadRevision: 1,
          path: "src/index.ts",
          line: 10,
          resolved: false,
          comments: [
            { author: "rev", createdAtMs: base + HOUR + 1_000, body: "One" },
            { author: "rev", createdAtMs: base + HOUR + 2_000, body: "Two" },
          ],
        },
      ],
    }),
  ).toMatchObject({ ok: true });
  await commitCi(hub, REPO_A, sha1, "gates", "failed", base + 2 * HOUR);

  // Round 2 (sha2): complete review page read with ZERO new comments (thread
  // resolved), passing CI (0 failures), no conflict (0 conflicts).
  await commitForge(hub, REPO_A, 7, base + 4 * HOUR, {
    headSha: sha2,
    mergeableState: "clean",
  });
  expect(
    await hub.hub.recordReviewPage({
      sourceInstanceId: "github.com",
      repositoryId: REPO_A.repositoryId,
      prNumber: 7,
      headSha: sha2,
      observedAtMs: base + 5 * HOUR,
      reviewPage: {
        inventoryDigest: `sha256:${"b".repeat(64)}`,
        offset: 0,
        total: 1,
      },
      summaryFindings: [],
      threads: [
        {
          threadId: "t-1",
          threadRevision: 2,
          path: "src/index.ts",
          line: 10,
          resolved: true,
          comments: [
            { author: "rev", createdAtMs: base + HOUR + 1_000, body: "One" },
            { author: "rev", createdAtMs: base + HOUR + 2_000, body: "Two" },
          ],
        },
      ],
    }),
  ).toMatchObject({ ok: true });
  await commitCi(hub, REPO_A, sha2, "gates", "passed", base + 5 * HOUR);

  // Round 3 (sha3): NO review page read (unread!), NO CI read, unknown conflict
  // state, then merged at base + 8h.
  await commitForge(hub, REPO_A, 7, base + 7 * HOUR, {
    headSha: sha3,
    mergeableState: "unknown",
  });
  await commitForge(hub, REPO_A, 7, base + 8 * HOUR, {
    headSha: sha3,
    state: "merged",
    mergeableState: "unknown",
    landed: {
      eventId: "merge",
      revision: 1,
      occurredAtMs: base + 8 * HOUR,
      beforeSha: sha("b"),
      afterSha: sha("e"),
    },
  });

  const workId = `pull:github.com:${REPO_A.repositoryId}:7`;
  const alice = await browser(hub);
  const res = await ask(
    hub,
    "feed",
    WORK_ROUNDS_PATH,
    alice,
    frame("work.rounds", { workId }),
  );
  expect(res.status).toBe(200);
  const payload = res.payload as unknown as WorkRoundsReply["payload"];
  expect(payload.prNumber).toBe(7);
  expect(payload.rounds).toEqual([
    {
      round: 1,
      headSha: sha1,
      startedAtMs: base + HOUR,
      endedAtMs: base + 4 * HOUR,
      newComments: { kind: "measured", count: 2 },
      openThreads: { kind: "measured", count: 1 },
      failures: { kind: "measured", count: 1 },
      conflicts: { kind: "measured", count: 1 },
    },
    {
      round: 2,
      headSha: sha2,
      startedAtMs: base + 4 * HOUR,
      endedAtMs: base + 7 * HOUR,
      newComments: { kind: "measured", count: 0 },
      openThreads: { kind: "measured", count: 0 },
      failures: { kind: "measured", count: 0 },
      conflicts: { kind: "measured", count: 0 },
    },
    {
      round: 3,
      headSha: sha3,
      startedAtMs: base + 7 * HOUR,
      endedAtMs: base + 8 * HOUR,
      newComments: { kind: "absent" },
      openThreads: { kind: "absent" },
      failures: { kind: "absent" },
      conflicts: { kind: "absent" },
    },
  ]);
  // Explicitly assert measured 0 !== unread absent.
  expect(payload.rounds[1]?.newComments).not.toEqual(
    payload.rounds[2]?.newComments,
  );
});

test("narrowed grant withholds affected rounds at once and refuses unauthorized repos", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await openHub(scratch, "work-rounds-scope", {
    repositories: REPOSITORIES,
  });
  await hub.hub.addPartition(repoPartition("github.com", REPO_A.repositoryId));
  await hub.hub.addPartition(repoPartition("github.com", REPO_B.repositoryId));

  const sha1 = sha("4");
  await commitForge(hub, REPO_A, 11, base + HOUR, {
    headSha: sha1,
    mergeableState: "clean",
  });
  await commitForge(hub, REPO_B, 22, base + HOUR, {
    headSha: sha("5"),
    mergeableState: "clean",
  });
  expect(
    await hub.hub.recordReviewPage({
      sourceInstanceId: "github.com",
      repositoryId: REPO_A.repositoryId,
      prNumber: 11,
      headSha: sha1,
      observedAtMs: base + 2 * HOUR,
      reviewPage: {
        inventoryDigest: `sha256:${"c".repeat(64)}`,
        offset: 0,
        total: 0,
      },
      summaryFindings: [],
      threads: [],
    }),
  ).toMatchObject({ ok: true });

  // Attach a cross-repo offer spanning REPO_A PR #11 and REPO_B PR #22 to workId.
  const workId = `pull:github.com:${REPO_A.repositoryId}:11`;
  const partitionA = repoPartition("github.com", REPO_A.repositoryId);
  const partitionB = repoPartition("github.com", REPO_B.repositoryId);
  const targetA = JSON.stringify(["pull", 11]);
  const targetB = JSON.stringify(["pull", 22]);
  const wmA = hub.hub.captureSourceTarget({
    partition: partitionA,
    target: targetA,
  }).watermark;
  const wmB = hub.hub.captureSourceTarget({
    partition: partitionB,
    target: targetB,
  }).watermark;
  const host = openHost(scratch, hub);
  const enrolled = await host.join();
  expect(
    await hub.hub.recordWorkOffer({
      hostId: enrolled.hostId,
      boot: enrolled.incarnation,
      grantRevision: enrolled.grantRevision,
      workId,
      offerId: "offer-rounds-cross",
      target: workId,
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 5,
      expiresAtMs: base + 30 * DAY_MS,
      targets: [
        {
          kind: "branch",
          sourceInstanceId: "github.com",
          repositoryId: REPO_A.repositoryId,
          ref: "refs/heads/rounds-cross",
        },
      ],
      inputs: [
        { partition: partitionA, target: targetA, watermark: wmA },
        { partition: partitionB, target: targetB, watermark: wmB },
      ],
    }),
  ).toMatchObject({ ok: true });

  // Wide viewer sees both REPO_A and REPO_B => measured 0 new comments.
  await hub.admin.allowViewer({
    viewer: ALICE,
    capabilities: ["work.read"],
    repositories: [REPO_A.repoId, REPO_B.repoId],
    fleetScope: "all",
    lifetimeMs: 90 * DAY_MS,
    actor: "operator",
  });
  const wideRes = await ask(
    hub,
    "feed",
    WORK_ROUNDS_PATH,
    asAlice,
    frame("work.rounds", { workId }),
  );
  expect(wideRes.status).toBe(200);
  expect(
    (wideRes.payload as unknown as WorkRoundsReply["payload"]).rounds[0]
      ?.newComments,
  ).toEqual({ kind: "measured", count: 0 });

  // Narrowing ALICE's grant to REPO_A withholds the affected round at once!
  await hub.admin.allowViewer({
    viewer: ALICE,
    capabilities: ["work.read"],
    repositories: [REPO_A.repoId],
    fleetScope: "all",
    lifetimeMs: 90 * DAY_MS,
    actor: "operator",
  });
  const narrowRes = await ask(
    hub,
    "feed",
    WORK_ROUNDS_PATH,
    asAlice,
    frame("work.rounds", { workId }),
  );
  expect(narrowRes.status).toBe(200);
  const narrowPayload =
    narrowRes.payload as unknown as WorkRoundsReply["payload"];
  expect(narrowPayload.rounds[0]).toEqual({
    round: 1,
    headSha: sha1,
    startedAtMs: base + HOUR,
    endedAtMs: null,
    newComments: { kind: "withheld" },
    openThreads: { kind: "withheld" },
    failures: { kind: "withheld" },
    conflicts: { kind: "withheld" },
  });

  // Asking about REPO_B's PR #22 with the REPO_A-only grant is refused.
  const deniedRes = await ask(
    hub,
    "feed",
    WORK_ROUNDS_PATH,
    asAlice,
    frame("work.rounds", {
      workId: `pull:github.com:${REPO_B.repositoryId}:22`,
    }),
  );
  expect(deniedRes.status).toBe(403);
});

test("closed unmerged PR ends at close observation, force-pushed SHA stays isolated, pending CI stays absent, and deleted threads clear", async () => {
  using scratch = enrollmentScratch();
  const base = scratch.clock.now();
  await using hub = await openHub(scratch, "work-rounds-edge", {
    repositories: REPOSITORIES,
  });
  await hub.hub.addPartition(repoPartition("github.com", REPO_A.repositoryId));
  await hub.admin.allowViewer({
    viewer: ALICE,
    capabilities: ["work.read"],
    repositories: [REPO_A.repoId],
    fleetScope: "all",
    lifetimeMs: 90 * DAY_MS,
    actor: "operator",
  });

  const sha1 = sha("a");
  const sha2 = sha("b");

  // Round 1 (sha1): 1 open thread + pending CI (must stay absent, never 0).
  await commitForge(hub, REPO_A, 33, base + HOUR, {
    headSha: sha1,
    mergeableState: "clean",
  });
  expect(
    await hub.hub.recordReviewPage({
      sourceInstanceId: "github.com",
      repositoryId: REPO_A.repositoryId,
      prNumber: 33,
      headSha: sha1,
      observedAtMs: base + 2 * HOUR,
      reviewPage: {
        inventoryDigest: `sha256:${"d".repeat(64)}`,
        offset: 0,
        total: 1,
      },
      summaryFindings: [],
      threads: [
        {
          threadId: "t-del",
          threadRevision: 1,
          path: "src/x.ts",
          line: 1,
          resolved: false,
          comments: [
            { author: "rev", createdAtMs: base + HOUR + 500, body: "Note" },
          ],
        },
      ],
    }),
  ).toMatchObject({ ok: true });
  const partitionA = repoPartition("github.com", REPO_A.repositoryId);
  const capCi = hub.hub.captureSourceTarget({
    partition: partitionA,
    target: JSON.stringify(["commit", sha1]),
  });
  expect(
    await hub.hub.recordTrustedRead(
      readCommit(
        capCi,
        [
          {
            kind: "ci",
            repositoryId: REPO_A.repositoryId,
            observation: {
              sourceInstanceId: "github.com",
              repo: REPO_A.repoId,
              provider: "github-actions",
              runId: "run-pending-1",
              runAttempt: 1,
              headSha: sha1,
              checkName: "gates",
              observedAtMs: base + 2 * HOUR,
              status: "running",
            },
          },
        ],
        { sourceUpdatedAtMs: base + 2 * HOUR },
      ),
    ),
  ).toMatchObject({ ok: true });

  // Round 2 (sha2): complete empty review page (deleted t-del => 0 open threads).
  await commitForge(hub, REPO_A, 33, base + 3 * HOUR, {
    headSha: sha2,
    mergeableState: "clean",
  });
  expect(
    await hub.hub.recordReviewPage({
      sourceInstanceId: "github.com",
      repositoryId: REPO_A.repositoryId,
      prNumber: 33,
      headSha: sha2,
      observedAtMs: base + 4 * HOUR,
      reviewPage: {
        inventoryDigest: `sha256:${"e".repeat(64)}`,
        offset: 0,
        total: 0,
      },
      summaryFindings: [],
      threads: [],
    }),
  ).toMatchObject({ ok: true });

  // Round 3: force-pushed back to sha1 with NO review page in Round 3, then
  // closed without merging at base + 6h.
  await commitForge(hub, REPO_A, 33, base + 5 * HOUR, {
    headSha: sha1,
    mergeableState: "unknown",
  });
  await commitForge(hub, REPO_A, 33, base + 6 * HOUR, {
    headSha: sha1,
    state: "closed",
    mergeableState: "unknown",
  });

  const workId = `pull:github.com:${REPO_A.repositoryId}:33`;
  const res = await ask(
    hub,
    "feed",
    WORK_ROUNDS_PATH,
    asAlice,
    frame("work.rounds", { workId }),
  );
  expect(res.status).toBe(200);
  const payload = res.payload as unknown as WorkRoundsReply["payload"];
  expect(payload.totalRounds).toBe(3);
  expect(payload.truncated).toBe(false);
  expect(payload.rounds[0]?.failures).toEqual({ kind: "absent" });
  expect(payload.rounds[1]?.openThreads).toEqual({
    kind: "measured",
    count: 0,
  });
  // Force-pushed sha1 in round 3 must NOT inherit round 1's review page.
  expect(payload.rounds[2]?.newComments).toEqual({ kind: "absent" });
  expect(payload.rounds[2]?.endedAtMs).toBe(base + 6 * HOUR);
});
