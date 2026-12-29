import { expect, test } from "bun:test";
import type { MergePolicy } from "../../packages/hub/src/core/pull-readiness.ts";
import { createPickupConfirmation } from "../../packages/hub/src/program/pickup-confirmation.ts";
import { managedBaseRecorder } from "../../packages/hub/src/program/source-owners.ts";
import { GITHUB_FORGE } from "../../packages/hub/src/program/sources-config.ts";
import {
  type PickupIssue,
  repoPartition,
  type SourceItemView,
} from "../../packages/hub/src/storage/index.ts";
import { BASE, FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { openHost, request, signedBy } from "./hub-enrollment-fixture.ts";
import { claim, feedOf, REPO, SCOPE } from "./hub-offers-fixture.ts";
import {
  LABEL,
  openPickups,
  type Pickups,
  signal,
  steppedPickups,
  workId,
} from "./hub-pickups-fixture.ts";
import {
  baseAnswer,
  forbidden,
  list,
  openIssuesAnswer,
  refused,
} from "./hub-read-fixture.ts";

const WORK = workId(12);
const repositoryId = String(REPO_ID);
const MINUTE = 60_000;
const CUSTOM_HOLD = "checks:held";
const CUSTOM_HOLD_POLICY = `ci: { hold_label: "${CUSTOM_HOLD}" }`;
const RENAMED_HOLD_POLICY = 'ci: { hold_label: "other:held" }';
const policyBlob = (text: string) => ({ text, isTruncated: false });
const unreadablePolicy = forbidden("repository", "priorityPolicy");
const invalidSettings = () => baseAnswer(BASE, policyBlob("ci: ["));

const reviewerPolicy: MergePolicy = {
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

async function reportPickupRoom(
  on: Pick<Pickups, "hub" | "host" | "scratch">,
  seq: number,
  pickup: number,
) {
  const { hub, host, scratch } = on;
  const report = signedBy(
    host.state.current(),
    hub.pin,
    scratch.clock,
    "/v1/status",
    {
      kind: "host.status",
      v: 1,
      id: `pickup-room-${seq}`,
      payload: {
        hostSampleSeq: seq,
        sampledAtMs: scratch.clock.now(),
        availableSlots: 1,
        activeAttempts: 0,
        degraded: false,
        usableSlots: 1,
        stageSlots: { pickup, repair: 1, followup: 1, review: 1 },
      },
    },
  );
  expect(await report()).toMatchObject({ status: 200 });
}

function readsByOperation(on: Pickups, from: number) {
  const counts: Record<string, number> = {};
  for (const { operation } of on.reads.requests.slice(from))
    counts[operation] = (counts[operation] ?? 0) + 1;
  return counts;
}

async function unrelatedDecision(on: Pickups, second: number) {
  await on.change(900, { labels: list([]), title: `Other issue at ${second}` });
}

function heldLabels(label: string) {
  return list([{ name: LABEL }, { name: label }]);
}

function policyForHold(label: string) {
  return label === CUSTOM_HOLD ? policyBlob(CUSTOM_HOLD_POLICY) : null;
}

async function keepSilentPull(
  on: Pickups,
  forge: string,
  at: number,
  number: number,
) {
  const partition = repoPartition(forge, repositoryId);
  const headSha = number.toString(16).padStart(40, "a");
  const captured = on.hub.hub.captureSourceTarget({
    partition,
    target: JSON.stringify(["pull", number]),
  });
  const result = await on.hub.hub.recordTrustedRead({
    captured,
    sourceUpdatedAtMs: at,
    coverage: "complete",
    reads: [
      {
        kind: "forge",
        repositoryId,
        observation: {
          sourceInstanceId: forge,
          repo: REPO,
          prNumber: number,
          observedAtMs: at,
          state: "open",
          headSha,
          baseSha: BASE,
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
      policy: reviewerPolicy,
      reviewedHead: false,
      reviewerWitnessComplete: true,
      managedBase: "main",
      mergeable: "MERGEABLE",
      mergeState: "CLEAN",
      threadsComplete: true,
      points: [],
    },
  });
  expect(result).toEqual({ ok: true, changed: true });
}

function quietSource(on: Pickups) {
  const recordBase = managedBaseRecorder(on.source.repositories, on.hub.hub);
  return {
    ...on.source,
    reader: {
      ...on.source.reader,
      async base(
        repository: (typeof on.source.repositories)[number],
        readSignal?: AbortSignal,
      ) {
        const startedAtMs = on.scratch.clock.now();
        const answer = await on.source.reader.base(repository, readSignal);
        await recordBase(
          repository,
          answer.ok ? answer.value : null,
          startedAtMs,
        );
        return answer;
      },
    },
  };
}

async function verifyBusyReads(
  on: Pickups,
  {
    label,
    count,
    expectedReads,
    pollFeed = false,
    reply,
  }: {
    label: string;
    count: number;
    expectedReads: number;
    pollFeed?: boolean;
    reply: () => ReturnType<typeof baseAnswer>;
  },
) {
  const { reads, scratch } = on;
  scratch.advance(1);
  const started = scratch.clock.now();
  const from = reads.requests.length;
  const baseTimes: number[] = [];
  reads.answer("JigBase", () => {
    baseTimes.push(scratch.clock.now() - started);
    return reply();
  });
  await using loop = steppedPickups(on);
  await loop.settled();
  const record = on.stored(12).record;
  let feedPolls = 0;
  for (let second = 1; second <= 600; second += 1) {
    if (pollFeed && second % 30 === 0) {
      // Keep the machine present so the Hub still uses its capacity report.
      expect(await on.offered()).toEqual([]);
      feedPolls += 1;
    }
    await unrelatedDecision(on, second);
    expect(await loop.step()).toBe(1);
  }
  const operations = readsByOperation(on, from);
  console.log("Pickup reads", { label, count, operations, feedPolls });
  expect(loop.passes).toHaveLength(601);
  expect(operations.JigBase ?? 0).toBe(expectedReads);
  expect(baseTimes).toEqual(
    expectedReads === 0
      ? []
      : Array.from({ length: expectedReads }, (_, minute) => minute * MINUTE),
  );
  expect(operations).toEqual(
    expectedReads === 0
      ? { JigIssue: 600 }
      : { JigBase: expectedReads, JigIssue: 600 },
  );
  expect(loop.refusals).toEqual([]);
  expect(on.stored(12).record).toEqual(record);
  expect(await on.offered()).toEqual([]);
}

test.each(
  [1, 5, 50].flatMap((count) => [
    { count, situation: "all machines full", full: true },
    { count, situation: "settings unreadable", full: false },
  ]),
)(
  "busy pickup: $situation with $count ready issues",
  async ({ count, situation, full }) => {
    await using on = await openPickups(
      true,
      100_000,
      full ? undefined : unreadablePolicy,
    );
    on.hub.hub.keepPushTransitions(() => []);
    if (full) await reportPickupRoom(on, 1, 0);
    else on.reads.answer("JigBase", invalidSettings);
    for (let number = 12; number < 12 + count; number += 1)
      await on.change(number);
    await verifyBusyReads(on, {
      label: situation,
      count,
      expectedReads: full ? 0 : 11,
      pollFeed: full,
      reply: () => (full ? baseAnswer() : invalidSettings()),
    });
    if (full) {
      expect(on.reasons(12)).toEqual(["capacity-limit"]);
      expect(await on.workReason(12)).toContain(
        "no machine has room for a pickup",
      );
    } else {
      expect(on.reasons(12)).toEqual(["held"]);
    }
  },
  170_000,
);

test.each(
  [1, 50].flatMap((count) => [
    { count, label: CUSTOM_HOLD, expectedReads: 11 },
    { count, label: "ci:hold", expectedReads: 11 },
    { count, label: "Jig:Hold", expectedReads: 0 },
  ]),
)(
  "busy pickup: held issue with $label and $count ready issues",
  async ({ count, label, expectedReads }) => {
    const policy = policyForHold(label);
    await using on = await openPickups(true, 100_000, undefined, () => policy);
    on.hub.hub.keepPushTransitions(() => []);
    for (let number = 12; number < 12 + count; number += 1)
      await on.change(number, { labels: heldLabels(label) });
    await verifyBusyReads(on, {
      label,
      count,
      expectedReads,
      reply: () => baseAnswer(BASE, policy),
    });
    expect(on.reasons(12)).toEqual(["held"]);
  },
  170_000,
);

test.each([
  { label: CUSTOM_HOLD, expectedReads: 11 },
  { label: "ci:hold", expectedReads: 11 },
  { label: "Jig:Hold", expectedReads: 0 },
])(
  "busy pickup: quiet Hub with $label does not self-wake",
  async ({ label, expectedReads }) => {
    const policy = policyForHold(label);
    await using on = await openPickups(true, 100_000, undefined, () => policy);
    const { hub, reads, scratch } = on;
    hub.hub.keepPushTransitions(() => []);
    expect(
      (await hub.hub.addPartition(repoPartition(GITHUB_FORGE, repositoryId)))
        .ok,
    ).toBe(true);
    await on.change(12, { labels: heldLabels(label) });
    scratch.advance(1);
    const started = scratch.clock.now();
    const from = reads.requests.length;
    const baseTimes: number[] = [];
    reads.answer("JigBase", () => {
      baseTimes.push(scratch.clock.now() - started);
      return baseAnswer(BASE, policy);
    });
    const source = quietSource(on);
    await using loop = steppedPickups({ ...on, source });
    await loop.settled();
    const unexpectedPasses: number[] = [];
    for (let second = 1; second <= 600; second += 1) {
      const ran = await loop.step();
      const expectedMinute = expectedReads > 0 && second % 60 === 0;
      if (second > 1 && !expectedMinute && ran > 0)
        unexpectedPasses.push(second);
    }
    const operations = readsByOperation(on, from);
    console.log("Quiet Hub reads", {
      label,
      operations,
      passes: loop.passes.length,
    });
    expect(operations).toEqual(
      expectedReads === 0 ? {} : { JigBase: expectedReads },
    );
    expect(baseTimes).toEqual(
      expectedReads === 0
        ? []
        : Array.from({ length: expectedReads }, (_, minute) => minute * MINUTE),
    );
    expect(unexpectedPasses).toEqual([]);
    expect(loop.passes.length).toBeLessThanOrEqual(
      Math.max(2, expectedReads + 1),
    );
    expect(await on.offered()).toEqual([]);
    expect(on.reasons(12)).toEqual(["held"]);
  },
  60_000,
);

test("busy pickup: reviewer base fence update wakes nobody and still fences older pulls", async () => {
  await using on = await openPickups();
  const { hub, scratch } = on;
  const storage = hub.hub;
  expect(
    (await storage.addPartition(repoPartition(GITHUB_FORGE, repositoryId))).ok,
  ).toBe(true);
  const t0 = scratch.clock.now();
  let notices = 0;
  const off = storage.onDecision(() => {
    notices += 1;
  });
  try {
    const before = storage.decisions();
    expect(
      await storage.recordReviewerBase(
        GITHUB_FORGE,
        repositoryId,
        "main",
        null,
        t0,
      ),
    ).toEqual({ ok: true, changed: true });
    expect(storage.decisions()).toBe(before);
    expect(notices).toBe(0);

    expect(
      await storage.recordReviewerBase(
        GITHUB_FORGE,
        repositoryId,
        "main",
        null,
        t0 + 2_000,
      ),
    ).toEqual({ ok: true, changed: true });
    expect(storage.decisions()).toBe(before);
    expect(notices).toBe(0);

    await keepSilentPull(on, GITHUB_FORGE, t0 + 1_000, 11);
    expect(storage.reviewerHealth(GITHUB_FORGE, repositoryId)).toBeUndefined();

    for (const number of [11, 12, 13])
      await keepSilentPull(on, GITHUB_FORGE, t0 + 3_000, number);
    scratch.advance(31 * MINUTE);
    const silentAt = scratch.clock.now();
    for (const number of [11, 12, 13])
      await keepSilentPull(on, GITHUB_FORGE, silentAt, number);
    expect(
      storage.reviewerHealth(GITHUB_FORGE, repositoryId)?.silentSinceMs,
    ).toBe(silentAt);

    const beforeRetire = storage.decisions();
    const noticesBeforeRetire = notices;
    expect(
      await storage.recordReviewerBase(
        GITHUB_FORGE,
        repositoryId,
        "main",
        null,
        silentAt + 1_000,
      ),
    ).toEqual({ ok: true, changed: true });
    expect(storage.decisions()).toBe(beforeRetire + 1);
    expect(notices).toBe(noticesBeforeRetire + 1);
    expect(storage.reviewerHealth(GITHUB_FORGE, repositoryId)).toBeUndefined();
  } finally {
    off();
  }
});

test.each([CUSTOM_HOLD, "ci:hold", "Jig:Hold"])(
  "busy pickup: removing %s offers the issue at the next pass",
  async (label) => {
    const policy = policyForHold(label);
    await using on = await openPickups(
      true,
      undefined,
      undefined,
      () => policy,
    );
    const { reads, scratch } = on;
    await on.change(12, { labels: heldLabels(label) });
    reads.answer("JigBase", () => baseAnswer(BASE, policy));
    scratch.advance(1);
    const from = reads.requests.length;
    await using loop = steppedPickups(on);
    await loop.settled();
    const initialReads = label === "Jig:Hold" ? 0 : 1;
    expect(readsByOperation(on, from).JigBase ?? 0).toBe(initialReads);
    for (let second = 1; second <= 5; second += 1) {
      await unrelatedDecision(on, second);
      expect(await loop.step()).toBe(1);
    }
    expect(readsByOperation(on, from).JigBase ?? 0).toBe(initialReads);
    expect(await on.offered()).toEqual([]);

    const sha = "e".repeat(40);
    reads.answer("JigBase", () => baseAnswer(sha, policy));
    await on.change(12);
    expect(await loop.step()).toBe(1);
    expect(readsByOperation(on, from).JigBase ?? 0).toBe(initialReads + 1);
    const offered = await on.feed.poll(null);
    expect(offered.events).toMatchObject([
      { payload: { workId: WORK, target: { baseSha: sha } } },
    ]);
    expect(await claim(on, offered)).toMatchObject({ ok: true });
  },
);

test.each([
  { arrives: true, name: "arriving settings change counts at once" },
  { arrives: false, name: "quiet Hub notices at the next minute" },
])(
  "busy pickup: renaming hold label in settings ($name)",
  async ({ arrives }) => {
    let policyText = CUSTOM_HOLD_POLICY;
    await using on = await openPickups(true, undefined, undefined, () =>
      policyBlob(policyText),
    );
    const { reads, scratch } = on;
    await on.change(12, { labels: heldLabels(CUSTOM_HOLD) });
    reads.answer("JigBase", () => baseAnswer(BASE, policyBlob(policyText)));
    scratch.advance(1);
    const from = reads.requests.length;
    await using loop = steppedPickups(on);
    await loop.settled();
    expect(readsByOperation(on, from).JigBase).toBe(1);
    for (let second = 1; second <= 5; second += 1) {
      if (arrives) await unrelatedDecision(on, second);
      await loop.step();
    }
    expect(readsByOperation(on, from).JigBase).toBe(1);
    expect(await on.offered()).toEqual([]);

    const sha = "e".repeat(40);
    policyText = RENAMED_HOLD_POLICY;
    reads.answer("JigBase", () => baseAnswer(sha, policyBlob(policyText)));
    if (arrives) {
      await unrelatedDecision(on, 6);
      expect(await loop.step()).toBe(1);
    } else {
      for (let second = 6; second < 60; second += 1) await loop.step();
      expect(readsByOperation(on, from).JigBase).toBe(1);
      expect(await on.offered()).toEqual([]);
      expect(await loop.step()).toBe(1);
    }
    expect(readsByOperation(on, from).JigBase).toBe(2);
    const offered = await on.feed.poll(null);
    expect(offered.events).toMatchObject([
      { payload: { workId: WORK, target: { baseSha: sha } } },
    ]);
    expect(await claim(on, offered)).toMatchObject({ ok: true });
  },
);

test.each([true, false])(
  "busy pickup: a newly free seat needs a fresh base (first read succeeds: %s)",
  async (readable) => {
    await using on = await openPickups();
    const { hub, reads, source, scratch } = on;
    const [repo] = source.repositories;
    if (!repo) throw new Error("expected a repository");
    expect(await reads.github.base(repo, signal)).toMatchObject({
      ok: true,
      value: { baseSha: BASE },
    });
    const peer = openHost(scratch, hub, "other");
    await peer.join({ ...request, scope: SCOPE });
    await reportPickupRoom({ hub, host: peer, scratch }, 1, 0);
    await reportPickupRoom(on, 1, 0);
    await feedOf(peer, hub, scratch).poll(null);
    await on.offered();
    await on.change(12);
    scratch.advance(1);
    const from = reads.requests.length;
    await using loop = steppedPickups(on);
    await loop.settled();
    expect(readsByOperation(on, from)).toEqual({});
    expect(on.reasons(12)).toEqual(["capacity-limit"]);

    const sha = "e".repeat(40);
    reads.answer("JigBase", () =>
      readable ? baseAnswer(sha) : refused("access-missing"),
    );
    await reportPickupRoom(on, 2, 1);
    expect(await loop.step()).toBe(1);
    expect(readsByOperation(on, from).JigBase).toBe(1);
    if (!readable) {
      // The old SHA cannot be offered even after a machine becomes available.
      expect(await on.offered()).toEqual([]);
      reads.answer("JigBase", () => baseAnswer(sha));
      await unrelatedDecision(on, 2);
      expect(await loop.step()).toBe(1);
      expect(readsByOperation(on, from).JigBase).toBe(2);
    }
    const offered = await on.feed.poll(null);
    expect(offered.events).toMatchObject([
      { payload: { workId: WORK, target: { baseSha: sha } } },
    ]);
    expect(await claim(on, offered)).toMatchObject({ ok: true });
  },
);

test("busy pickup: a read of valid settings ends the repository's wait", async () => {
  await using on = await openPickups(true, undefined, unreadablePolicy);
  const { hub, reads, scratch } = on;
  await on.change(12);
  reads.answer("JigBase", invalidSettings);
  const from = reads.requests.length;
  await using loop = steppedPickups(on);
  await loop.settled();
  expect(on.reasons(12)).toEqual(["held"]);
  expect(await on.offered()).toEqual([]);

  await unrelatedDecision(on, 1);
  expect(await loop.step()).toBe(1);
  expect(readsByOperation(on, from)).toEqual({ JigBase: 1, JigIssue: 1 });

  // Even without another issue change, the original deadline still wakes it.
  for (let second = 2; second < 60; second += 1) await loop.step();
  expect(readsByOperation(on, from)).toEqual({ JigBase: 1, JigIssue: 1 });
  expect(await loop.step()).toBe(1);
  expect(readsByOperation(on, from)).toEqual({ JigBase: 2, JigIssue: 1 });

  reads.answer("JigOpenIssues", () => openIssuesAnswer({}));
  const listed = await reads.github.openIssues(repositoryId, null, signal);
  if (!listed.ok || !listed.value.holdLabels)
    throw new Error("expected valid hold settings from the issue list");
  expect(
    await hub.hub.recordRepoHoldLabels(
      repositoryId,
      listed.value.holdLabels,
      scratch.clock.now(),
    ),
  ).toMatchObject({ ok: true, changed: true });
  const sha = "e".repeat(40);
  reads.answer("JigBase", () => baseAnswer(sha));
  expect(await loop.step()).toBe(1);
  expect(readsByOperation(on, from)).toEqual({
    JigBase: 3,
    JigIssue: 1,
    JigOpenIssues: 1,
  });
  const offered = await on.feed.poll(null);
  expect(offered.events).toMatchObject([
    { payload: { workId: WORK, target: { baseSha: sha } } },
  ]);
});

test("busy pickup: a readable hold list alone does not clear invalid runner settings", async () => {
  await using on = await openPickups();
  const { reads, scratch, source } = on;
  const [repo] = source.repositories;
  if (!repo) throw new Error("expected a repository");
  await on.change(12);
  reads.answer("JigBase", () =>
    baseAnswer(BASE, policyBlob("dispatch: {allowed_providers: invalid}")),
  );
  const from = reads.requests.length;
  await using loop = steppedPickups(on);
  await loop.settled();
  scratch.advance(1);
  await unrelatedDecision(on, 1);
  expect(await loop.step()).toBe(1);
  expect(readsByOperation(on, from)).toEqual({ JigBase: 1, JigIssue: 1 });

  reads.answer("JigBase", () => baseAnswer("d".repeat(40)));
  expect(await reads.github.base(repo, signal)).toMatchObject({ ok: true });
  const sha = "e".repeat(40);
  reads.answer("JigBase", () => baseAnswer(sha));
  await unrelatedDecision(on, 2);
  expect(await loop.step()).toBe(1);
  expect(readsByOperation(on, from)).toEqual({ JigBase: 3, JigIssue: 2 });
  const offered = await on.feed.poll(null);
  expect(offered.events).toMatchObject([
    { payload: { workId: WORK, target: { baseSha: sha } } },
  ]);
});

test.each([
  { mode: "unreadable", customHold: false },
  { mode: CUSTOM_HOLD, customHold: true },
])(
  "busy pickup: all machines full with $mode makes no base reads",
  async ({ customHold }) => {
    const policy = customHold ? policyBlob(CUSTOM_HOLD_POLICY) : undefined;
    await using on = await openPickups(
      true,
      undefined,
      customHold ? undefined : unreadablePolicy,
      policy ? () => policy : undefined,
    );
    const { reads, scratch } = on;
    await reportPickupRoom(on, 1, 0);
    await on.change(12, customHold ? { labels: heldLabels(CUSTOM_HOLD) } : {});
    reads.answer("JigBase", () =>
      customHold ? baseAnswer(BASE, policy) : invalidSettings(),
    );
    scratch.advance(1);
    const from = reads.requests.length;
    await using loop = steppedPickups(on);
    await loop.settled();
    for (let second = 1; second <= 5; second += 1) {
      await unrelatedDecision(on, second);
      expect(await loop.step()).toBe(1);
    }
    expect(readsByOperation(on, from)).toEqual({ JigIssue: 5 });
    expect(await on.offered()).toEqual([]);
    expect(on.reasons(12)).toEqual(["held"]);
  },
);

test.each([
  { mode: "unreadable", customHold: false },
  { mode: CUSTOM_HOLD, customHold: true },
])(
  "busy pickup: backward clock jump retries $mode without stalling",
  async ({ customHold }) => {
    const policy = customHold ? policyBlob(CUSTOM_HOLD_POLICY) : undefined;
    await using on = await openPickups(
      true,
      undefined,
      customHold ? undefined : unreadablePolicy,
      policy ? () => policy : undefined,
    );
    const { reads, scratch } = on;
    await on.change(12, customHold ? { labels: heldLabels(CUSTOM_HOLD) } : {});
    reads.answer("JigBase", () =>
      customHold ? baseAnswer(BASE, policy) : invalidSettings(),
    );
    scratch.advance(1);
    const from = reads.requests.length;
    await using loop = steppedPickups(on);
    await loop.settled();
    expect(readsByOperation(on, from).JigBase).toBe(1);
    await unrelatedDecision(on, 1);
    expect(await loop.step()).toBe(1);
    expect(readsByOperation(on, from).JigBase).toBe(1);

    // Jump wall time backward past the retry window: must not stall past RETRY_MS.
    scratch.advance(-5 * MINUTE);
    await unrelatedDecision(on, 2);
    expect(await loop.step()).toBe(1);
    expect(readsByOperation(on, from).JigBase).toBe(2);
  },
);

test("busy pickup: a silent reviewer still holds issues while all machines are full", async () => {
  await using on = await openPickups();
  const { hub, reads, scratch, source } = on;
  const [repo] = source.repositories;
  if (!repo) throw new Error("expected a repository");
  expect(
    (await hub.hub.addPartition(repoPartition(FORGE, repositoryId))).ok,
  ).toBe(true);
  expect(await reads.github.base(repo, signal)).toMatchObject({
    ok: true,
    value: { baseBranch: "main" },
  });
  for (const number of [11, 12, 13])
    await keepSilentPull(on, FORGE, scratch.clock.now(), number);
  scratch.advance(31 * MINUTE);
  for (const number of [11, 12, 13])
    await keepSilentPull(on, FORGE, scratch.clock.now(), number);
  expect(
    hub.hub.reviewerHealth(FORGE, repositoryId)?.silentSinceMs,
  ).not.toBeNull();

  await reportPickupRoom(on, 1, 0);
  await on.change(12);
  scratch.advance(1);
  const from = reads.requests.length;
  await using loop = steppedPickups(on);
  await loop.settled();
  expect(readsByOperation(on, from)).toEqual({});
  expect(await on.offered()).toEqual([]);
  expect(on.reasons(12)).toEqual(["held"]);
  expect(await on.workReason(12)).toContain(
    "Waiting for reviewer a-reviewer to report again.",
  );
});

test("busy pickup: pickup confirmation orders labels by code unit, not locale", async () => {
  const baseItem = {
    partition: "tracker:lin",
    item: "issue:team:12",
    kind: "issue",
    state: "open",
    workflow: "ready",
    closedAtMs: null,
    labels: [LABEL, "\u00e9", "e\u0301"],
    assignee: null,
    assigneeId: null,
    repositoryId,
    families: { core: { revision: 1, trust: "trusted", coverage: "complete" } },
  } as unknown as SourceItemView;
  const refreshedItem: SourceItemView = {
    ...baseItem,
    labels: [LABEL, "e\u0301", "\u00e9"],
  };
  const confirmation = createPickupConfirmation({
    storage: {
      captureSourceTarget: () => ({
        partition: baseItem.partition,
        target: baseItem.item,
        watermark: 7,
      }),
      sourceItem: () => refreshedItem,
      sourceLinks: () => [],
    },
    source: {
      refresher: {
        confirm: async () => ({ kind: "refreshed" as const }),
        refresh: async () => ({ kind: "refreshed" as const }),
      },
      linear: {
        organizationId: "lin",
        readsBeforeOffer: true,
        readable: () => true,
        teams: [],
      },
    } as unknown as Parameters<typeof createPickupConfirmation>[0]["source"],
    clock: { wallMs: () => 1_000 },
    retryMs: MINUTE,
  });
  const issue = {
    workId: "issue:lin:team:12",
    item: baseItem,
    watermark: 5,
  } as unknown as PickupIssue;
  confirmation.begins(signal);
  expect(
    await confirmation.confirm(
      { partition: baseItem.partition, target: baseItem.item },
      issue,
    ),
  ).toBe(7);
});

test.each([
  { name: "missing default branch", reply: () => baseAnswer(null) },
  { name: "malformed base SHA", reply: () => baseAnswer("not-a-sha") },
])(
  "busy pickup: invalid-reply without cause ($name) throttles and keeps fallback refusal",
  async ({ reply }) => {
    await using on = await openPickups();
    const { reads, scratch } = on;
    await on.change(12);
    reads.answer("JigBase", reply);
    scratch.advance(1);
    const from = reads.requests.length;
    await using loop = steppedPickups(on);
    await loop.settled();
    expect(readsByOperation(on, from).JigBase).toBe(1);
    for (let second = 1; second <= 5; second += 1) {
      await unrelatedDecision(on, second);
      expect(await loop.step()).toBe(1);
    }
    expect(readsByOperation(on, from)).toEqual({ JigBase: 1, JigIssue: 5 });
    expect(await on.offered()).toEqual([]);
    expect(on.reasons(12)).toEqual(["missing-base-sha"]);
    expect(await on.workReason(12)).toContain(
      "The Hub could not read the managed base branch.",
    );

    const sha = "e".repeat(40);
    reads.answer("JigBase", () => baseAnswer(sha));
    for (let second = 6; second < 60; second += 1) await loop.step();
    expect(readsByOperation(on, from).JigBase).toBe(1);
    expect(await loop.step()).toBe(1);
    expect(readsByOperation(on, from).JigBase).toBe(2);
    const offered = await on.feed.poll(null);
    expect(offered.events).toMatchObject([
      { payload: { workId: WORK, target: { baseSha: sha } } },
    ]);
    expect(await claim(on, offered)).toMatchObject({ ok: true });
  },
);

test.each([
  { mode: "unreadable", customHold: false },
  { mode: CUSTOM_HOLD, customHold: true },
])(
  "busy pickup: backward clock jump on a quiet Hub wakes $mode retry without external decisions",
  async ({ customHold }) => {
    const policy = customHold ? policyBlob(CUSTOM_HOLD_POLICY) : undefined;
    await using on = await openPickups(
      true,
      undefined,
      customHold ? undefined : unreadablePolicy,
      policy ? () => policy : undefined,
    );
    const { reads, scratch } = on;
    await on.change(12, customHold ? { labels: heldLabels(CUSTOM_HOLD) } : {});
    reads.answer("JigBase", () =>
      customHold ? baseAnswer(BASE, policy) : invalidSettings(),
    );
    scratch.advance(1);
    const from = reads.requests.length;
    await using loop = steppedPickups(on);
    await loop.settled();
    expect(readsByOperation(on, from).JigBase).toBe(1);
    // Let any initial revision-1 policy pass settle, then verify quiet Hub stays idle.
    await loop.step();
    expect(await loop.step()).toBe(0);
    expect(readsByOperation(on, from).JigBase).toBe(1);

    // Move wall time backward with ZERO external decisions: loop wakes on the next tick.
    scratch.advance(-5 * MINUTE);
    expect(await loop.step()).toBe(1);
    expect(readsByOperation(on, from).JigBase).toBe(2);
    // Next tick stays quiet instead of spinning on the new lower wall time.
    expect(await loop.step()).toBe(0);
    expect(readsByOperation(on, from).JigBase).toBe(2);
  },
);
