import { expect, test } from "bun:test";
import type { MergePolicy } from "../../packages/hub/src/core/pull-readiness.ts";
import { reviewerHealthFor } from "../../packages/hub/src/program/reviewer-health.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { FORGE as OFFER_FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { claim, openOffers, REPO } from "./hub-offers-fixture.ts";
import { checked, pullOnHub, ROUND } from "./hub-rounds-fixture.ts";
import { baseAnswer, list, openReads, REPOSITORY } from "./hub-read-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  MINUTE,
  openWork,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";

const pulls = [11, 12, 13];
const policy: MergePolicy = {
  revision: null,
  requiredChecks: [],
  reviewerApp: "a-reviewer",
  reviewerPattern: "^Review$",
  reviewWitness: {
    mode: "sticky",
    logins: ["a-reviewer"],
    stickyMarker: "<!-- ai-code-review -->",
    shaMarker: "ai-reviewed-sha",
    requireBot: true,
  },
  reviewerReviewsDrafts: true,
  holdLabels: ["jig:hold"],
};

async function keep(
  { hub }: TestHub,
  forge: string,
  repo: typeof WIDGETS,
  at: number,
  number: number,
  report?: number,
  threshold?: number,
) {
  const partition = repoPartition(forge, repo.repositoryId);
  const headSha = number.toString(16).padStart(40, "a");
  const captured = hub.captureSourceTarget({
    partition,
    target: JSON.stringify(["pull", number]),
  });
  const result = await hub.recordTrustedRead({
    captured,
    sourceUpdatedAtMs: at,
    coverage: "complete",
    reads: [
      {
        kind: "forge",
        repositoryId: repo.repositoryId,
        observation: {
          sourceInstanceId: forge,
          repo: repo.repoId,
          prNumber: number,
          observedAtMs: at,
          state: "open",
          headSha,
          baseSha: "b".repeat(40),
          mergeableState: "clean",
          isDraft: true,
          unresolvedThreadCount: 0,
          pullLabels: ["jig:hold"],
          approvalEvidence: {
            baseRef: "main",
            coverage: "complete",
            events: [],
            forgeDecision: "none",
          },
        },
      },
    ],
    pullReadiness: {
      checks: [],
      policy:
        threshold === undefined
          ? policy
          : { ...policy, reviewerSilentPulls: threshold },
      reviewedHead: false,
      reviewerWitnessComplete: true,
      ...(report === undefined ? {} : { reviewerReportedAtMs: report }),
      managedBase: "main",
      mergeable: "MERGEABLE",
      mergeState: "CLEAN",
      threadsComplete: true,
      points: [],
    },
  });
  expect(result).toEqual({ ok: true, changed: true });
}

test("Health shows repository-scoped reviewer silence and recovery to opted-in viewers", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, {
    sourceHealth: (store) => (ids) => ({
      reviewers: reviewerHealthFor(store, [WIDGETS, SECRETS])(ids),
    }),
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
  });
  for (const repo of [WIDGETS, SECRETS])
    for (const number of pulls)
      await keep(hub, FORGE, repo, scratch.clock.now(), number);

  scratch.advance(31 * MINUTE);
  const now = scratch.clock.now();
  for (const repo of [WIDGETS, SECRETS])
    for (const number of pulls) await keep(hub, FORGE, repo, now, number);

  const read = async (optIn: boolean) => {
    const headers = optIn
      ? { ...asAlice, "x-jig-reviewer-health": "1" }
      : asAlice;
    const result = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      headers,
      frame("viewer.snapshot", { views: ["health"] }),
    );
    expect(result.status).toBe(200);
    return result.payload;
  };
  expect(await read(true)).toMatchObject({
    health: {
      reviewers: [
        {
          repo: WIDGETS.repoId,
          reviewer: "a-reviewer",
          waitingHeads: 3,
          lastReportAtMs: null,
          silentSinceMs: now,
          recoveredAtMs: null,
        },
      ],
    },
  });
  expect(await read(false)).not.toHaveProperty("health.reviewers");

  scratch.advance(1000);
  const at = scratch.clock.now();
  await keep(hub, FORGE, WIDGETS, at, 14, at);
  expect(await read(true)).toMatchObject({
    health: {
      reviewers: [
        {
          repo: WIDGETS.repoId,
          lastReportAtMs: at,
          silentSinceMs: null,
          recoveredAtMs: at,
        },
      ],
    },
  });
});

test("silence stops an already-offered pickup and a fresh report allows its claim", async () => {
  await using world = await openOffers();
  await world.join();
  const repo = { repositoryId: String(REPO_ID), repoId: REPO };
  await world.hub.hub.addPartition(
    repoPartition(OFFER_FORGE, repo.repositoryId),
  );
  for (const number of pulls)
    await keep(world.hub, OFFER_FORGE, repo, world.scratch.clock.now(), number);
  world.scratch.advance(31 * MINUTE);
  for (const number of pulls.slice(0, 2))
    await keep(world.hub, OFFER_FORGE, repo, world.scratch.clock.now(), number);
  await world.dispatch();
  const offered = await world.feed.poll(null);
  const third = pulls[2];
  if (third === undefined) throw new Error("Missing third test pull");
  await keep(world.hub, OFFER_FORGE, repo, world.scratch.clock.now(), third);
  await expect(claim(world, offered, "held")).resolves.toMatchObject({
    ok: false,
    code: "stale-evidence",
  });

  world.scratch.advance(1000);
  const at = world.scratch.clock.now();
  await keep(world.hub, OFFER_FORGE, repo, at, 14, at);
  await expect(claim(world, offered, "resumed")).resolves.toMatchObject({
    ok: true,
  });
});

test("a managed-base read with no reviewer fences an older pull before Health has a row", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const old = scratch.clock.now();
  scratch.advance(1000);
  await hub.hub.recordReviewerBase(
    FORGE,
    WIDGETS.repositoryId,
    "main",
    null,
    scratch.clock.now(),
  );
  await keep(hub, FORGE, WIDGETS, old, 14);
  expect(hub.hub.reviewerHealth(FORGE, WIDGETS.repositoryId)).toBeUndefined();
});

test("an invalid reviewer pattern leaves the pickup base readable", async () => {
  using reads = await openReads();
  reads.answer("JigBase", () =>
    baseAnswer(undefined, {
      isTruncated: false,
      text: 'review: {reviewer_check_pattern: "^[$"}',
    }),
  );
  const base = await reads.github.base(REPOSITORY);
  expect(base).toMatchObject({ ok: true, value: { baseBranch: "main" } });
  expect(base).not.toHaveProperty("value.reviewerPolicy");
});

test("a trusted managed-base policy retires the incident and fences older pull reads", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  for (const number of pulls)
    await keep(hub, FORGE, WIDGETS, scratch.clock.now(), number);

  scratch.advance(31 * MINUTE);
  const old = scratch.clock.now();
  for (const number of pulls) await keep(hub, FORGE, WIDGETS, old, number);
  expect(
    hub.hub.reviewerHealth(FORGE, WIDGETS.repositoryId)?.silentSinceMs,
  ).toBe(old);

  scratch.advance(1000);
  expect(
    await hub.hub.recordReviewerBase(
      FORGE,
      WIDGETS.repositoryId,
      "main",
      null,
      scratch.clock.now(),
    ),
  ).toMatchObject({ ok: true, changed: true });
  expect(hub.hub.reviewerHealth(FORGE, WIDGETS.repositoryId)).toBeUndefined();
  await keep(hub, FORGE, WIDGETS, old, 14);
  expect(hub.hub.reviewerHealth(FORGE, WIDGETS.repositoryId)).toBeUndefined();
});

test.each([3, 4])(
  "the latest pull policy fences a stale base read (threshold %i)",
  async (threshold) => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    for (const number of pulls)
      await keep(hub, FORGE, WIDGETS, scratch.clock.now(), number);

    scratch.advance(31 * MINUTE);
    const at = scratch.clock.now();
    for (const number of pulls) await keep(hub, FORGE, WIDGETS, at, number);

    scratch.advance(2000);
    await keep(
      hub,
      FORGE,
      WIDGETS,
      scratch.clock.now(),
      13,
      undefined,
      threshold,
    );
    const reading = () => hub.hub.reviewerHealth(FORGE, WIDGETS.repositoryId);
    const expected = { threshold, silentSinceMs: threshold === 3 ? at : null };
    expect(reading()).toMatchObject(expected);

    await keep(hub, FORGE, WIDGETS, at + 500, 14, undefined, threshold);
    const current = reading();
    if (!current) throw new Error("Missing reviewer health");
    await hub.hub.recordReviewerBase(
      FORGE,
      WIDGETS.repositoryId,
      "main",
      {
        key: current.key,
        reviewer: current.reviewer,
        threshold: threshold === 3 ? 4 : 3,
      },
      at + 1000,
    );
    expect(reading()).toMatchObject(expected);
  },
);

test("an outage holds review-dependent rounds and still allows conflict repairs", async () => {
  await using world = await pullOnHub();
  const repo = { repositoryId: String(REPO_ID), repoId: REPO };
  for (const number of pulls)
    await keep(world.hub, OFFER_FORGE, repo, world.scratch.clock.now(), number);

  world.scratch.advance(31 * MINUTE);
  for (const number of pulls)
    await keep(world.hub, OFFER_FORGE, repo, world.scratch.clock.now(), number);

  expect(
    world.hub.hub.reviewerHealth(OFFER_FORGE, repo.repositoryId)?.silentSinceMs,
  ).toBe(world.scratch.clock.now());
  const failed = checked("FAILURE");
  const head = failed.headRef.target;
  const readiness = {
    baseRef: {
      target: {
        oid: "b".repeat(40),
        file: {
          object: {
            __typename: "Blob",
            oid: "8".repeat(40),
            isTruncated: false,
            text: 'review: {reviewer_app: a-reviewer, reviewer_check_pattern: "^Review$"}',
          },
        },
      },
    },
    headRef: {
      target: {
        ...head,
        statusCheckRollup: {
          contexts: list([
            ...head.statusCheckRollup.contexts.nodes,
            {
              __typename: "CheckRun",
              databaseId: 13,
              name: "Review",
              isRequired: false,
              startedAt: "2026-12-16T11:00:00Z",
              status: "COMPLETED",
              conclusion: "SUCCESS",
              checkSuite: { app: { slug: "a-reviewer" } },
            },
          ]),
        },
      },
    },
  };
  await world.read({ t1: 1 }, readiness);
  expect(world.hub.hub.roundStage(ROUND)).toBeUndefined();
  expect(world.due()).toEqual([]);
  await world.read({}, { ...readiness, mergeable: "CONFLICTING" });
  expect(world.due()).toEqual([ROUND]);
  await world.read({ t1: 1 }, readiness);
  const at = world.scratch.clock.now();
  await keep(world.hub, OFFER_FORGE, repo, at, 14, at);
  expect(world.due()).toEqual([ROUND]);
});
