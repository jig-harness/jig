// Scope: Hub configured hold labels across pickups, CLI dispatch, dashboard
// work.dispatch, work.retry, follow-ups, Work visibility, and pickup cooldown.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { expect, test } from "bun:test";
import { workRows } from "../../packages/hub/src/adapters/viewer/work-rows.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { createDispatch } from "../../packages/hub/src/program/dispatch.ts";
import {
  issueWork,
  pickupTerms,
} from "../../packages/hub/src/program/issue-offers.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { SOURCE_INELIGIBLE_COOLDOWN_MS } from "../../packages/hub/src/storage/repo-hold-labels.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { openOffers, PARTITION, WORK_ID } from "./hub-offers-fixture.ts";
import {
  baseAnswer,
  issueAnswer,
  list,
  REFRESHED,
} from "./hub-read-fixture.ts";
import {
  JIG_YAML,
  openPullWorld,
  REPO,
  ROUND,
} from "./hub-hold-rounds-fixture.ts";

const LABEL = "pickup";
const { signal } = new AbortController();

function withPolicy(
  reply: ReturnType<typeof baseAnswer>,
  text: string,
): ReturnType<typeof baseAnswer> {
  if (reply.kind !== "success") return reply;
  const data = reply.value.data as { repository: Record<string, unknown> };
  return {
    ...reply,
    value: {
      ...reply.value,
      data: {
        ...data,
        repository: {
          ...data.repository,
          priorityPolicy: { text, isTruncated: false },
        },
      },
    },
  };
}

function viewerAccess(
  nowMs: number,
  capabilities: readonly ("work.read" | "work.operate")[] = [
    "work.read",
    "work.operate",
  ],
): ViewerAccess {
  return {
    instanceId: "hub-test",
    principalId: "front:alice@example.test",
    principalKind: "human",
    audience: "browser",
    capabilities,
    repositories: [REPO],
    teamIds: [],
    fleetScope: "all",
    visibleHostIds: [],
    scopeDigest: `sha256:${"0".repeat(64)}`,
    grantRevision: 1,
    grantExpiresAtMs: nowMs + 60_000,
  };
}

test("Hub offers no issue with a repository-configured hold label, and Work says why", async () => {
  await using offers = await openOffers();
  const { hub, reads, scratch, source, inTurn } = offers;
  await offers.join();
  const issues = new Map<number, Record<string, unknown>>();
  let rev = 0;
  reads.answer("JigBase", () => withPolicy(baseAnswer(), JIG_YAML));
  reads.answer("JigIssue", ({ variables }) =>
    withPolicy(
      issueAnswer({
        number: variables.number,
        ...issues.get(variables.number as number),
      }),
      JIG_YAML,
    ),
  );
  const update = async (number: number, labels: readonly string[]) => {
    rev += 1;
    issues.set(number, {
      labels: list(labels.map((name) => ({ name }))),
      updatedAt: Temporal.Instant.fromEpochMilliseconds(
        scratch.clock.now() + rev * 1_000,
      ).toString(),
    });
    expect(
      await reads.refresher.refresh({
        partition: PARTITION,
        target: issueTarget(String(REPO_ID), String(number)),
      }),
    ).toEqual(REFRESHED);
  };

  // Issue 12: configured dispatch hold (`ops:hold`).
  // Issue 13: configured CI hold (`checks:held`).
  // Issue 14: overridden default `ci:hold` (not a hold when ci.hold_label is checks:held).
  // Issue 15: configured dispatch hold carried in other casing (`OPS:Hold`).
  await update(12, [LABEL, "ops:hold"]);
  await update(13, [LABEL, "checks:held"]);
  await update(14, [LABEL, "ci:hold"]);
  await update(15, [LABEL, "OPS:Hold"]);

  const pickups = createPickups({
    storage: hub.hub,
    clock: { wallMs: scratch.clock.now, sleep: async () => "elapsed" as const },
    random: randomBytes,
    source,
    label: LABEL,
    inTurn,
  });
  await pickups.evaluate(signal);

  const { events } = await offers.feed.poll(null);
  expect(
    events.map(({ payload }) => ("workId" in payload ? payload.workId : "")),
  ).toEqual([`issue:${FORGE}:${REPO_ID}:14`]);

  // Work shows why issues 12, 13 and 15 are held.
  const rows = workRows({
    storage: hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: REPO }],
  });
  const access = viewerAccess(scratch.clock.now());
  const rowOf = (number: number) => {
    const item = hub.hub.workItem(`issue:${FORGE}:${REPO_ID}:${number}`, [
      String(REPO_ID),
    ]);
    assert(item, `expected work item for #${number}`);
    return rows.rowOf(item, access, scratch.clock.now());
  };
  expect(rowOf(12)).toMatchObject({
    blockerKinds: ["hold"],
    reason: expect.stringContaining("Held by the label ops:hold."),
  });
  expect(rowOf(13)).toMatchObject({
    blockerKinds: ["hold"],
    reason: expect.stringContaining("Held by the label checks:held."),
  });
  expect(rowOf(14)?.blockerKinds).toBeUndefined();
  expect(rowOf(15)).toMatchObject({
    blockerKinds: ["hold"],
    reason: expect.stringContaining("Held by the label OPS:Hold."),
  });

  // CLI `dispatch` refuses configured hold labels too.
  const dispatch = createDispatch({
    storage: hub.hub,
    clock: { wallMs: scratch.clock.now },
    random: randomBytes,
    source,
    inTurn,
  });
  await expect(dispatch({ repo: REPO, number: "12" })).rejects.toThrow(
    "The issue has the label ops:hold. Remove that label in the tracker, then dispatch again.",
  );
  await expect(dispatch({ repo: REPO, number: "13" })).rejects.toThrow(
    "checks:held",
  );
  await expect(dispatch({ repo: REPO, number: "15" })).rejects.toThrow(
    "The issue has the label OPS:Hold.",
  );

  // Removing `ops:hold` clears Work's hold blocker and offers issue 12.
  await update(12, [LABEL]);
  expect(rowOf(12)?.blockerKinds).toBeUndefined();
  expect(rowOf(12)?.reason ?? "").not.toContain("Held by the label");
  await pickups.evaluate(signal);
  const next = await offers.feed.poll(null);
  expect(
    next.events.map(({ payload }) =>
      "workId" in payload ? payload.workId : "",
    ),
  ).toContain(WORK_ID);
});

test("Hub holds default ci:hold when .config/jig.yaml does not override it, and holds follow-ups on configured issue holds", async () => {
  await using world = await openPullWorld({ jigYaml: JIG_YAML });
  await world.readIssueOnHub(["ops:hold"]);
  await world.readPull({
    state: "MERGED",
    mergeCommit: { oid: world.repo.mergeSha },
  });
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([]);
  await world.readIssueOnHub([]);
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);

  await using offers = await openOffers();
  await offers.join();
  offers.reads.answer("JigIssue", () =>
    issueAnswer({
      number: 12,
      labels: list([{ name: LABEL }, { name: "ci:hold" }]),
    }),
  );
  expect(
    await offers.reads.refresher.refresh({
      partition: PARTITION,
      target: issueTarget(String(REPO_ID), "12"),
    }),
  ).toEqual(REFRESHED);
  const pickups = createPickups({
    storage: offers.hub.hub,
    clock: {
      wallMs: offers.scratch.clock.now,
      sleep: async () => "elapsed" as const,
    },
    random: randomBytes,
    source: offers.source,
    label: LABEL,
    inTurn: offers.inTurn,
  });
  await pickups.evaluate(signal);
  expect((await offers.feed.poll(null)).events).toEqual([]);
  const rows = workRows({
    storage: offers.hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: REPO }],
  });
  const workItem = offers.hub.hub.workItem(WORK_ID, [String(REPO_ID)]);
  assert(workItem, "expected workItem");
  expect(
    rows.rowOf(
      workItem,
      viewerAccess(offers.scratch.clock.now(), ["work.read"]),
      offers.scratch.clock.now(),
    ),
  ).toMatchObject({
    blockerKinds: ["hold"],
    reason: expect.stringContaining("Held by the label ci:hold."),
  });
});

test("pickup source-ineligible release cools down instead of spinning and resumes on fresh issue read", async () => {
  await using offers = await openOffers();
  const { hub, reads, scratch, source, inTurn } = offers;
  const host = await offers.join();
  let rev = 0;
  const refreshIssue = async (labels: readonly string[]) => {
    rev += 1;
    scratch.advance(1_000);
    reads.answer("JigIssue", () =>
      issueAnswer({
        number: 12,
        labels: list(labels.map((name) => ({ name }))),
        updatedAt: Temporal.Instant.fromEpochMilliseconds(
          scratch.clock.now() + rev * 1_000,
        ).toString(),
      }),
    );
    expect(
      await reads.refresher.refresh({
        partition: PARTITION,
        target: issueTarget(String(REPO_ID), "12"),
      }),
    ).toEqual(REFRESHED);
  };
  await refreshIssue([LABEL]);
  const pickups = createPickups({
    storage: hub.hub,
    clock: { wallMs: scratch.clock.now, sleep: async () => "elapsed" as const },
    random: randomBytes,
    source,
    label: LABEL,
    inTurn,
  });
  await pickups.evaluate(signal);
  const [firstEvent] = (await offers.feed.poll(null)).events;
  assert(firstEvent?.kind === "work.offered", "expected pickup offer");
  const claimed = await hub.hub.claimWork({
    id: "c1",
    idempotencyKey: "c1",
    hostId: host.hostId,
    boot: host.incarnation,
    grantRevision: host.grantRevision,
    authorityGeneration: 1,
    workId: WORK_ID,
    offerId: firstEvent.payload.offerId,
    expectedEvidenceRevision: firstEvent.payload.evidenceRevision,
    evaluationGeneration: firstEvent.payload.evaluationGeneration,
    leaseId: "1".repeat(32),
    expiresAtMs: scratch.clock.now() + 300_000,
    nowMs: scratch.clock.now(),
  });
  assert(claimed.ok, "expected claim ok");
  scratch.advance(1_000);
  const released = await hub.hub.releaseLease({
    id: "r1",
    idempotencyKey: "r1",
    hostId: host.hostId,
    authorityGeneration: 1,
    leaseId: claimed.value.leaseId,
    workId: WORK_ID,
    attempt: claimed.value.attempt,
    reason: "source-ineligible",
    nowMs: scratch.clock.now(),
  });
  expect(released.ok).toBe(true);

  const deadline = await pickups.evaluate(signal);
  expect(deadline).toBe(scratch.clock.now() + SOURCE_INELIGIBLE_COOLDOWN_MS);
  expect((await offers.feed.poll(null)).events).toEqual([]);
  scratch.advance(30_000);
  await pickups.evaluate(signal);
  expect((await offers.feed.poll(null)).events).toEqual([]);

  await refreshIssue([LABEL]);
  await pickups.evaluate(signal);
  expect((await offers.feed.poll(null)).events).toHaveLength(1);
});

test("work.dispatch, work.retry, and invalid .config/jig.yaml hold configs fail closed", async () => {
  await using offers = await openOffers();
  const { hub, reads, scratch } = offers;
  await offers.join();
  const [enrolledHost] = hub.hub.enrollments();
  assert(enrolledHost, "expected enrolled host");
  reads.answer("JigBase", () => withPolicy(baseAnswer(), JIG_YAML));
  reads.answer("JigIssue", () =>
    withPolicy(
      issueAnswer({
        number: 12,
        labels: list([{ name: LABEL }, { name: "ops:hold" }]),
      }),
      JIG_YAML,
    ),
  );
  expect(
    await reads.refresher.refresh({
      partition: PARTITION,
      target: issueTarget(String(REPO_ID), "12"),
    }),
  ).toEqual(REFRESHED);

  const issue = issueWork(FORGE, String(REPO_ID), "12");
  const { watermark } = hub.hub.captureSourceTarget(issue.source);
  const dispatchResult = await hub.hub.dispatchViewerWork(
    pickupTerms(issue, enrolledHost, {
      offerId: randomBytes(16).toString("hex"),
      watermark,
      repo: REPO,
      number: "12",
      baseBranch: "main",
      baseSha: "b".repeat(40),
    }),
    {
      message: {
        kind: "work.dispatch",
        v: 1,
        id: "d1",
        payload: {
          workId: WORK_ID,
          expectedEvidenceRevision: watermark,
          idempotencyKey: "dispatch-ops-hold",
        },
      },
      access: viewerAccess(scratch.clock.now()),
      signal,
      verify: () => ({ ok: true, value: undefined }),
    },
  );
  expect(dispatchResult).toMatchObject({ ok: false, code: "work-held" });

  await using retryOffers = await openOffers();
  const retryHost = await retryOffers.join();
  let retryRev = 0;
  const setRetryIssue = async (labels: readonly string[]) => {
    retryRev += 1;
    retryOffers.scratch.advance(1_000);
    retryOffers.reads.answer("JigIssue", () =>
      withPolicy(
        issueAnswer({
          number: 12,
          labels: list(labels.map((name) => ({ name }))),
          updatedAt: Temporal.Instant.fromEpochMilliseconds(
            retryOffers.scratch.clock.now() + retryRev * 1_000,
          ).toString(),
        }),
        JIG_YAML,
      ),
    );
    expect(
      await retryOffers.reads.refresher.refresh({
        partition: PARTITION,
        target: issueTarget(String(REPO_ID), "12"),
      }),
    ).toEqual(REFRESHED);
  };
  await setRetryIssue([LABEL]);
  const retryPickups = createPickups({
    storage: retryOffers.hub.hub,
    clock: {
      wallMs: retryOffers.scratch.clock.now,
      sleep: async () => "elapsed" as const,
    },
    random: randomBytes,
    source: retryOffers.source,
    label: LABEL,
    inTurn: retryOffers.inTurn,
  });
  await retryPickups.evaluate(signal);
  const [retryOffer] = (await retryOffers.feed.poll(null)).events;
  assert(retryOffer?.kind === "work.offered", "expected retry offer");
  const retryClaim = await retryOffers.hub.hub.claimWork({
    id: "rc1",
    idempotencyKey: "rc1",
    hostId: retryHost.hostId,
    boot: retryHost.incarnation,
    grantRevision: retryHost.grantRevision,
    authorityGeneration: 1,
    workId: WORK_ID,
    offerId: retryOffer.payload.offerId,
    expectedEvidenceRevision: retryOffer.payload.evidenceRevision,
    evaluationGeneration: retryOffer.payload.evaluationGeneration,
    leaseId: "2".repeat(32),
    expiresAtMs: retryOffers.scratch.clock.now() + 300_000,
    nowMs: retryOffers.scratch.clock.now(),
  });
  assert(retryClaim.ok, "expected retry claim ok");
  expect(
    await retryOffers.hub.hub.releaseLease({
      id: "rr1",
      idempotencyKey: "rr1",
      hostId: retryHost.hostId,
      authorityGeneration: 1,
      leaseId: retryClaim.value.leaseId,
      workId: WORK_ID,
      attempt: retryClaim.value.attempt,
      reason: "refused-before-launch",
      nowMs: retryOffers.scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });
  await setRetryIssue([LABEL, "ops:hold"]);
  const retryDenied = await retryOffers.hub.hub.decideViewerWork(
    "retry-ops-hold",
    (rows) => {
      const refusal = rows.record({
        principalId: "front:alice@example.test",
        principalKind: "human",
        requestId: "retry-1",
        requestRevision: 1,
        action: "retry",
        workId: WORK_ID,
        attempt: null,
        repoId: REPO,
        key: "retry-ops-hold",
        payloadDigest: `sha256:${"1".repeat(64)}`,
        arguments: { attempt: 1 },
        reason: null,
        outcome: { ok: true },
      });
      return { keep: refusal === undefined, value: refusal };
    },
  );
  expect(retryDenied).toMatchObject({
    ok: true,
    value: { ok: false, code: "work-held" },
  });

  await using badOffers = await openOffers();
  await badOffers.join();
  const badYaml = "dispatch:\n  labels:\n    enabled: 'yes'\n";
  badOffers.reads.answer("JigBase", () => withPolicy(baseAnswer(), badYaml));
  badOffers.reads.answer("JigIssue", () =>
    withPolicy(
      issueAnswer({ number: 12, labels: list([{ name: LABEL }]) }),
      badYaml,
    ),
  );
  expect(
    await badOffers.reads.refresher.refresh({
      partition: PARTITION,
      target: issueTarget(String(REPO_ID), "12"),
    }),
  ).toEqual(REFRESHED);
  const badPickups = createPickups({
    storage: badOffers.hub.hub,
    clock: {
      wallMs: badOffers.scratch.clock.now,
      sleep: async () => "elapsed" as const,
    },
    random: randomBytes,
    source: badOffers.source,
    label: LABEL,
    inTurn: badOffers.inTurn,
  });
  await badPickups.evaluate(signal);
  expect((await badOffers.feed.poll(null)).events).toEqual([]);
  const item = badOffers.hub.hub.workItem(WORK_ID, [String(REPO_ID)]);
  expect(item?.holdPolicyInvalid).toBe(true);
  expect(badOffers.hub.hub.repoHoldLabels(String(REPO_ID))).toBeNull();
});

test("cached hold-all policy refreshes when .config/jig.yaml removes the label, and invalid policy fails closed across follow-ups and retries until repaired", async () => {
  const signal = AbortSignal.timeout(10_000);
  await using on = await openOffers();
  await on.join();
  const pickups = createPickups({
    storage: on.hub.hub,
    clock: {
      wallMs: on.scratch.clock.now,
      sleep: async () => "elapsed" as const,
    },
    random: randomBytes,
    source: on.source,
    label: LABEL,
    inTurn: on.inTurn,
  });

  // Start with a custom hold label holding the only candidate.
  let policyYaml = "ci:\n  hold_label: 'checks:held'\n";
  on.reads.answer("JigBase", () => withPolicy(baseAnswer(), policyYaml));
  on.reads.answer("JigIssue", () =>
    withPolicy(
      issueAnswer({
        number: 12,
        labels: list([{ name: LABEL }, { name: "checks:held" }]),
      }),
      policyYaml,
    ),
  );
  expect(
    await on.reads.refresher.refresh({
      partition: PARTITION,
      target: issueTarget(String(REPO_ID), "12"),
    }),
  ).toEqual(REFRESHED);
  const retryAt = await pickups.evaluate(signal);
  expect(retryAt).toBe(on.scratch.clock.now() + 60_000);
  expect((await on.feed.poll(null)).events).toEqual([]);

  // Policy changes on the base branch to rename the hold label: repeated passes
  // stay quiet inside the one-minute retry window, then evaluate() refreshes
  // base at the deadline and offers even though the cached policy held every candidate.
  policyYaml = "ci:\n  hold_label: 'ci:paused'\n";
  const baseReads = () =>
    on.reads.requests.filter(({ operation }) => operation === "JigBase").length;
  const before = baseReads();
  await pickups.evaluate(signal);
  expect(baseReads()).toBe(before);
  expect((await on.feed.poll(null)).events).toEqual([]);
  on.scratch.advance(60_000);
  await pickups.evaluate(signal);
  expect((await on.feed.poll(null)).events).toHaveLength(1);

  // An invalid .config/jig.yaml observed during JigIssue fails closed on
  // follow-ups and recovers once a valid policy is read.
  await using world = await openPullWorld();
  await world.readIssueOnHub([]);
  await world.readPull({
    state: "MERGED",
    mergeCommit: { oid: world.repo.mergeSha },
  });
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);

  await world.store.recordRepoHoldLabels(
    String(REPO_ID),
    null,
    world.scratch.clock.now(),
  );
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([]);

  await world.store.recordRepoHoldLabels(
    String(REPO_ID),
    ["jig:hold", "ci:hold"],
    world.scratch.clock.now() + 1_000,
  );
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);

  // Round-2 & round-3 regression: a slower older read cannot overwrite a newer
  // policy, even when the newer read confirmed the same policy or the default.
  const newerAt = world.scratch.clock.now() + 5_000;
  await world.store.recordRepoHoldLabels(String(REPO_ID), null, newerAt);
  await world.store.recordRepoHoldLabels(
    String(REPO_ID),
    ["jig:hold", "ci:hold"],
    newerAt - 2_000,
  );
  expect(world.store.repoHoldLabels(String(REPO_ID))).toBeNull();
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([]);

  // Policy A stored at t0, confirmed as A at t0 + 2000 -> slow read of B at t0 + 1000 is ignored.
  const policyA = ["jig:hold", "ops:hold"];
  const policyB = ["jig:hold", "ci:hold"];
  await world.store.recordRepoHoldLabels(
    String(REPO_ID),
    policyA,
    newerAt + 1_000,
  );
  await world.store.recordRepoHoldLabels(
    String(REPO_ID),
    policyA,
    newerAt + 3_000,
  );
  await world.store.recordRepoHoldLabels(
    String(REPO_ID),
    policyB,
    newerAt + 2_000,
  );
  expect(world.store.repoHoldLabels(String(REPO_ID))).toEqual(policyA);

  // Fresh repo with implicit default confirmed at t=3000 fences out older read at t=2000.
  const freshRepo = "9999";
  await world.store.recordRepoHoldLabels(
    freshRepo,
    ["jig:hold", "ci:hold"],
    newerAt + 3_000,
  );
  await world.store.recordRepoHoldLabels(
    freshRepo,
    ["jig:hold", "ops:hold"],
    newerAt + 2_000,
  );
  expect(world.store.repoHoldLabels(freshRepo)).toEqual([
    "jig:hold",
    "ci:hold",
  ]);

  // Round-2 regression: a non-NOT_FOUND GraphQL error on priorityPolicy during
  // JigBase records an invalid hold policy (null) instead of reusing a stale one.
  await using errOffers = await openOffers();
  await errOffers.join();
  const rawBase = baseAnswer();
  assert(rawBase.kind === "success");
  const baseWithPolicyError = {
    ...rawBase,
    value: {
      ...rawBase.value,
      errors: [
        {
          type: "INTERNAL",
          message: "policy blob read failed",
          path: ["repository", "priorityPolicy"],
        },
      ],
    },
  };
  errOffers.reads.answer("JigBase", () => baseWithPolicyError);
  errOffers.reads.answer("JigIssue", () =>
    withPolicy(
      issueAnswer({ number: 12, labels: list([{ name: LABEL }]) }),
      "ci:\n  hold_label: 'checks:held'\n",
    ),
  );
  expect(
    await errOffers.reads.refresher.refresh({
      partition: PARTITION,
      target: issueTarget(String(REPO_ID), "12"),
    }),
  ).toEqual(REFRESHED);
  expect(errOffers.hub.hub.repoHoldLabels(String(REPO_ID))).toEqual([
    "jig:hold",
    "checks:held",
  ]);
  errOffers.scratch.advance(2_000);
  const errPickups = createPickups({
    storage: errOffers.hub.hub,
    clock: {
      wallMs: errOffers.scratch.clock.now,
      sleep: async () => "elapsed" as const,
    },
    random: randomBytes,
    source: errOffers.source,
    label: LABEL,
    inTurn: errOffers.inTurn,
  });
  await errPickups.evaluate(signal);
  expect(errOffers.source.reader.holdLabels?.(String(REPO_ID))).toBeNull();
  expect(errOffers.hub.hub.repoHoldLabels(String(REPO_ID))).toBeNull();
  expect((await errOffers.feed.poll(null)).events).toEqual([]);
});
