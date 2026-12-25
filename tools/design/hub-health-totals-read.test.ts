// Scope: the additive `health.totals` viewer endpoint over a real Hub: 7-day
// and 14-day windows, gaps on days without evidence, immediate narrowing and
// withholding on grant changes, and compatibility with older clients.
import { expect, test } from "bun:test";
import {
  CYCLE_MEDIAN_HEADER,
  HEALTH_TOTALS_PATH,
  isHealthTotalsReply,
  type HealthTotalsReply,
} from "../../packages/protocol/src/health-totals.ts";
import { repoPartition } from "../../packages/hub/src/storage/records.ts";
import {
  DAY_MS,
  dayOf,
} from "../../packages/hub/src/storage/measurement/periods.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "../packages/hub-enrollment-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  bearer,
  browser,
  frame,
  hello,
  issue,
  tokens,
} from "../packages/hub-viewer-requests.ts";
import { pullRead, readCommit, sha } from "./hub-storage-read-fixture.ts";

const REPO_A = { repositoryId: "12345", repoId: "sample/widgets" };
const REPO_B = { repositoryId: "67890", repoId: "sample/other" };
const REPOSITORIES = [REPO_A, REPO_B];
const HOUR = 3_600_000;

async function recordMergedPull(
  hub: Awaited<ReturnType<typeof openHub>>,
  repo: typeof REPO_A,
  prNumber: number,
  mergedAtMs: number,
) {
  const partition = repoPartition("github.com", repo.repositoryId);
  const target = JSON.stringify(["pull", prNumber]);
  const captured = hub.hub.captureSourceTarget({ partition, target });
  const read = {
    ...pullRead({
      sourceInstanceId: "github.com",
      repo: repo.repoId,
      prNumber,
      observedAtMs: mergedAtMs,
      state: "merged",
      landed: {
        eventId: "merge",
        revision: 1,
        occurredAtMs: mergedAtMs,
        beforeSha: sha("b"),
        afterSha: sha("e"),
      },
    }),
    repositoryId: repo.repositoryId,
  };
  const committed = await hub.hub.recordTrustedRead(
    readCommit(captured, [read], { sourceUpdatedAtMs: mergedAtMs }),
  );
  expect(committed).toMatchObject({ ok: true });
  for (;;) {
    const position = hub.hub.nextSourceInvalidation(partition);
    if (!position) break;
    expect(await hub.hub.applySourceInvalidation(position)).toMatchObject({
      ok: true,
    });
    expect(
      await hub.hub.confirmSourceInvalidation(position, mergedAtMs),
    ).toMatchObject({ ok: true });
  }
}

test("health.totals returns 7-day and 14-day series with gaps, never zeros, and keeps older clients working", async () => {
  using scratch = enrollmentScratch();
  const today = dayOf(scratch.clock.now());
  await using hub = await openHub(scratch, "health-totals", {
    repositories: REPOSITORIES,
  });
  await hub.hub.addPartition(repoPartition("github.com", REPO_A.repositoryId));
  await hub.hub.addPartition(repoPartition("github.com", REPO_B.repositoryId));

  await hub.admin.allowViewer({
    viewer: ALICE,
    capabilities: ["health.read"],
    repositories: [REPO_A.repoId, REPO_B.repoId],
    fleetScope: "all",
    lifetimeMs: 90 * DAY_MS,
    actor: "operator",
  });

  // Record 2 merged PRs on today and 1 merged PR 10 days ago (visible in 14d,
  // outside 7d). Days without evidence must remain absent gaps.
  await recordMergedPull(hub, REPO_A, 1, today + 2 * HOUR);
  await recordMergedPull(hub, REPO_B, 2, today + 3 * HOUR);
  await recordMergedPull(hub, REPO_A, 3, today - 10 * DAY_MS + HOUR);

  // Older client hello continues working unchanged.
  expect(await hello(hub, asAlice)).toMatchObject({ status: 200 });

  const askTotals = async (
    days: 7 | 14,
    headers: Readonly<Record<string, string>> = asAlice,
  ) => {
    const res = await fetch(
      `${hub.listeners.feed?.origin}${HEALTH_TOTALS_PATH}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(frame("health.totals", { days })),
      },
    );
    return {
      status: res.status,
      body: (await res.json()) as HealthTotalsReply,
    };
  };

  const seven = await askTotals(7);
  expect(seven.status).toBe(200);
  expect(isHealthTotalsReply(seven.body)).toBe(true);
  // A client that does not ask for the median would refuse to read it.
  expect(seven.body.payload).not.toHaveProperty("cycleMedian");
  const asking = await askTotals(7, { ...asAlice, [CYCLE_MEDIAN_HEADER]: "1" });
  expect(isHealthTotalsReply(asking.body)).toBe(true);
  expect(asking.body.payload.cycleMedian).toEqual({
    kind: "absent",
    missing: 2,
  });
  expect(seven.body.payload.series).toHaveLength(7);
  expect(seven.body.payload.covers).toEqual([REPO_A.repoId, REPO_B.repoId]);
  // Days 0..5 have no evidence => absent gap (never measured 0).
  for (const emptyDay of seven.body.payload.series.slice(0, 6)) {
    expect(emptyDay.merges).toEqual({ kind: "absent", missing: 0 });
    expect(emptyDay.cycleTimeMs).toEqual({ kind: "absent", missing: 0 });
    expect(emptyDay.agentDurationMs).toEqual({ kind: "absent", missing: 0 });
  }
  // Today (index 6) has 2 merges and 2 unmeasured cycle times (person-merged).
  expect(seven.body.payload.series[6]?.merges).toEqual({
    kind: "measured",
    total: 2,
    count: 2,
    missing: 0,
  });
  expect(seven.body.payload.series[6]?.cycleTimeMs).toEqual({
    kind: "absent",
    missing: 2,
  });

  const fourteen = await askTotals(14);
  expect(fourteen.status).toBe(200);
  expect(isHealthTotalsReply(fourteen.body)).toBe(true);
  expect(fourteen.body.payload.series).toHaveLength(14);
  // The Hub learned of that old merge when it read it, so its day is partial.
  expect(fourteen.body.payload.firstMergeSeenAtMs).toBe(
    today - 10 * DAY_MS + HOUR,
  );
  // 10 days ago is index 3 (13 - 10 = 3).
  expect(fourteen.body.payload.series[3]?.merges).toEqual({
    kind: "measured",
    total: 1,
    count: 1,
    missing: 0,
  });
  // Day before it (index 2) is an absent gap.
  expect(fourteen.body.payload.series[2]?.merges).toEqual({
    kind: "absent",
    missing: 0,
  });
});

test("health.totals refuses viewers without health access and narrows/withholds on scoped grants", async () => {
  using scratch = enrollmentScratch();
  const today = dayOf(scratch.clock.now());
  await using hub = await openHub(scratch, "health-scope", {
    repositories: REPOSITORIES,
  });
  await hub.hub.addPartition(repoPartition("github.com", REPO_A.repositoryId));
  await hub.hub.addPartition(repoPartition("github.com", REPO_B.repositoryId));

  await hub.admin.allowViewer({
    viewer: ALICE,
    capabilities: ["work.read", "health.read"],
    repositories: [REPO_A.repoId, REPO_B.repoId],
    fleetScope: "all",
    lifetimeMs: 90 * DAY_MS,
    actor: "operator",
  });

  await recordMergedPull(hub, REPO_A, 1, today + HOUR);
  await recordMergedPull(hub, REPO_B, 2, today + 2 * HOUR);

  // Record a cross-repo attempt (inputs in both REPO_A and REPO_B) with duration:
  // a narrowed grant covering only REPO_A must WITHHOLD agentDurationMs instead
  // of making it smaller!
  const partitionA = repoPartition("github.com", REPO_A.repositoryId);
  const partitionB = repoPartition("github.com", REPO_B.repositoryId);
  const target1 = JSON.stringify(["pull", 1]);
  const target2 = JSON.stringify(["pull", 2]);
  const wmA = hub.hub.captureSourceTarget({
    partition: partitionA,
    target: target1,
  }).watermark;
  const wmB = hub.hub.captureSourceTarget({
    partition: partitionB,
    target: target2,
  }).watermark;
  const host = openHost(scratch, hub);
  const enrolled = await host.join();
  const hostActor = {
    hostId: enrolled.hostId,
    boot: enrolled.incarnation,
    grantRevision: enrolled.grantRevision,
  };
  expect(
    await hub.hub.recordWorkOffer({
      ...hostActor,
      workId: "cross-repo-work",
      offerId: "offer-cross-1",
      target: "cross-repo-work",
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 5,
      expiresAtMs: today + 30 * DAY_MS,
      targets: [
        {
          kind: "branch",
          sourceInstanceId: "github.com",
          repositoryId: REPO_A.repositoryId,
          ref: "refs/heads/cross-1",
        },
      ],
      inputs: [
        { partition: partitionA, target: target1, watermark: wmA },
        { partition: partitionB, target: target2, watermark: wmB },
      ],
    }),
  ).toMatchObject({ ok: true });
  expect(
    await hub.hub.claimWork({
      ...hostActor,
      workId: "cross-repo-work",
      offerId: "offer-cross-1",
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      authorityGeneration: 1,
      id: "wire-claim-cross",
      idempotencyKey: "claim-cross-1",
      leaseId: "a".repeat(32),
      nowMs: today + HOUR,
      expiresAtMs: today + 30 * DAY_MS,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await hub.hub.recordWorkResult({
      id: "wire-res-cross",
      authorityGeneration: 1,
      nowMs: today + 2 * HOUR,
      hostId: enrolled.hostId,
      result: {
        idempotencyKey: "term-cross-1",
        workId: "cross-repo-work",
        attempt: 1,
        leaseId: "a".repeat(32),
        resultKind: "terminal",
        outcome: "completed",
        evidenceRevision: 1,
        executionMeta: {
          procedure: "pickup",
          model: "model-a",
          exitCode: 0,
          durationMs: 3_600_000,
        },
        completedAtMs: today + 2 * HOUR,
      },
    }),
  ).toMatchObject({ ok: true });

  // 1. Wide viewer sees 2 merges and 1h agent duration.
  const alice = await browser(hub);
  const wideRes = await ask(
    hub,
    "feed",
    HEALTH_TOTALS_PATH,
    alice,
    frame("health.totals", { days: 7 }),
  );
  expect(wideRes.status).toBe(200);
  const wideToday = (wideRes.payload as unknown as HealthTotalsReply["payload"])
    .series[6];
  expect(wideToday?.merges).toEqual({
    kind: "measured",
    total: 2,
    count: 2,
    missing: 0,
  });
  expect(wideToday?.agentDurationMs).toEqual({
    kind: "measured",
    total: 3_600_000,
    count: 1,
    missing: 0,
  });

  // 2. Token without health.read is refused.
  const noHealth = await tokens(
    hub,
    alice,
    "issue",
    issue("no-health", { capabilities: ["work.read"] }),
  );
  expect(
    (
      await ask(
        hub,
        "feed",
        HEALTH_TOTALS_PATH,
        bearer(noHealth.payload.token),
        frame("health.totals", { days: 7 }),
      )
    ).status,
  ).toBe(403);

  // 3. Narrowed grant (only REPO_A): REPO_B's merge disappears (merges = 1)
  // and the cross-repo attempt's agentDurationMs is WITHHELD at once!
  await hub.admin.allowViewer({
    viewer: ALICE,
    capabilities: ["work.read", "health.read"],
    repositories: [REPO_A.repoId],
    fleetScope: "all",
    lifetimeMs: 90 * DAY_MS,
    actor: "operator",
  });
  const narrowRes = await ask(
    hub,
    "feed",
    HEALTH_TOTALS_PATH,
    asAlice,
    frame("health.totals", { days: 7 }),
  );
  expect(narrowRes.status).toBe(200);
  const narrowPayload =
    narrowRes.payload as unknown as HealthTotalsReply["payload"];
  expect(narrowPayload.covers).toEqual([REPO_A.repoId]);
  // The first merge of a repository outside the grant is not told either.
  expect(narrowPayload.firstMergeSeenAtMs).toBe(today + HOUR);
  expect(narrowPayload.series[6]?.merges).toEqual({
    kind: "measured",
    total: 1,
    count: 1,
    missing: 0,
  });
  expect(narrowPayload.series[6]?.agentDurationMs).toEqual({
    kind: "withheld",
  });
});
