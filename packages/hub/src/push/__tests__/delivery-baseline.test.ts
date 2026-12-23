import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { generateKeyPairSync } from "node:crypto";
import { createSystemClock } from "../../adapters/system-clock.ts";
import type { StoredViewer } from "../../storage/viewers.ts";
import type { WorkItem } from "../../storage/work-items.ts";
import { startPushDelivery } from "../delivery.ts";
import { PushStore } from "../store.ts";

const nowMs = 1_000;
const repositoryId = "1";
const ids = Array.from(
  { length: 20 },
  (_, i) => `pull:github:${repositoryId}:${i + 1}`,
);
const lastId = ids.at(-1) ?? "";

function closed(workId: string): WorkItem {
  return {
    workId,
    open: false,
    changedAtMs: 0,
    controls: [],
    item: {
      partition: 'repo:["github","1"]',
      item: '["pull",20]',
      kind: "pull",
      repositoryId,
      evidenceRevision: 1,
      verification: "current",
      historyCoverage: "unknown",
      families: {},
      presence: {},
      state: "closed",
      closedAtMs: null,
      workflow: null,
      issueKey: null,
      prNumber: 20,
      title: null,
      priority: null,
      epicId: null,
      parentId: null,
      assignee: null,
      author: null,
      isDraft: null,
      commentCount: null,
      unresolvedThreadCount: null,
      mergeableState: null,
      ciStatus: null,
      additions: null,
      deletions: null,
      changedFiles: null,
      headSha: null,
      baseSha: null,
      readinessExpiresAtMs: null,
      approval: null,
      labels: [],
      requestedReviewers: [],
    },
  };
}

class RecordingStore extends PushStore {
  readonly firstSerials = new Map<string, number>();

  override recordTransitionSerials(
    ...args: Parameters<PushStore["recordTransitionSerials"]>
  ) {
    const result = super.recordTransitionSerials(...args);
    for (const [key, serial] of result) this.firstSerials.set(key, serial);
    return result;
  }
}

function fixture(store: RecordingStore, alreadyEscalated = false) {
  let serial = 2;
  let escalated = alreadyEscalated;
  let reads = 0;
  let onBatch: (() => Promise<void>) | undefined;
  let decided: (() => void) | undefined;
  const view = (version: number, hasEscalated: boolean) => ({
    feedPosition: (atMs: number) => ({ serial: version, atMs }),
    openPullIds: () => ids,
    workItem(workId: string) {
      reads++;
      return workId === lastId ? closed(workId) : undefined;
    },
    mergeWishOf: () => undefined,
    escalatedEffectsOf: (workId: string) =>
      workId === lastId && hasEscalated ? ["reservation"] : [],
  });
  const firstView = view(serial, escalated);
  const storage = {
    ...firstView,
    feedPosition: (atMs: number) => view(serial, escalated).feedPosition(atMs),
    escalatedEffectsOf: (workId: string) =>
      view(serial, escalated).escalatedEffectsOf(workId),
    changedWorkSince(afterSerial: number) {
      if (afterSerial < 2) return undefined;
      const work = new Map<string, number>();
      if (afterSerial < serial) work.set(lastId, serial);
      return { work, serial, truncated: false };
    },
    async readPushSnapshot<T>(
      _atMs: number,
      run: (
        snapshot: ReturnType<typeof view>,
        turn: (force?: boolean) => Promise<void>,
      ) => Promise<T>,
    ): Promise<T> {
      return await run(view(serial, escalated), async (force) => {
        if (force) await onBatch?.();
      });
    },
    findViewer: (): StoredViewer => ({
      version: 1,
      status: "active",
      principalId: "viewer",
      principalKind: "human",
      grantRevision: 1,
      expiresAtMs: nowMs + 10_000,
      repositories: ["example/project"],
      capabilities: ["work.read"],
      fleetScope: "none",
    }),
    admitsViewer: () => false,
    findSession: () => undefined,
    enrollments: () => [],
    onDecision(listener: () => void) {
      decided = listener;
      return () => {
        decided = undefined;
      };
    },
    serving: () => true,
    ready: async () => true,
  };
  return {
    gate: (batch?: () => Promise<void>) => {
      onBatch = batch;
    },
    readCount: () => reads,
    escalate() {
      escalated = true;
      serial++;
      decided?.();
    },
    start: () =>
      startPushDelivery({
        instanceId: "instance",
        dashboardOrigin: "https://hub.example",
        vapid: {
          privateKey: generateKeyPairSync("ec", { namedCurve: "P-256" })
            .privateKey,
          publicKey: "",
        },
        storage,
        store,
        transport: {
          async send() {
            expect.unreachable("unexpected push send");
          },
        },
        repositories: [{ repositoryId, repoId: "example/project" }],
        clock: { ...createSystemClock(), wallMs: () => nowMs },
        frontTermMs: 10_000,
        coalesceMs: 60_000,
      }),
  };
}

test("push startup yields before reading the rest of the pull requests", async () => {
  using store = new RecordingStore(":memory:", "instance");
  const testHub = fixture(store, true);
  const paused = Promise.withResolvers<boolean>();
  const resume = Promise.withResolvers<void>();
  testHub.gate(() => {
    paused.resolve(true);
    return resume.promise;
  });
  await using delivery = testHub.start();
  try {
    expect(
      await Promise.race([paused.promise, delivery.started.then(() => false)]),
    ).toBe(true);
    expect(testHub.readCount()).toBe(8);
  } finally {
    resume.resolve();
  }
  await delivery.flush();
  expect(testHub.readCount()).toBe(ids.length);
  expect(store.firstSerials.get("need-parked:effect:reservation")).toBe(2);
});

test("gap reseeding preserves the first serial after a device subscribes during a slice", async () => {
  using store = new RecordingStore(":memory:", "instance");
  store.getOrInitSerial(1, nowMs);
  const testHub = fixture(store);
  await using delivery = testHub.start();
  await delivery.started;
  const paused = Promise.withResolvers<boolean>();
  const resume = Promise.withResolvers<void>();
  testHub.gate(() => {
    paused.resolve(true);
    return resume.promise;
  });
  const resetting = delivery.flush();
  let subscription: string;
  try {
    expect(
      await Promise.race([paused.promise, resetting.then(() => false)]),
    ).toBe(true);
    const subscribed = store.upsertSubscription({
      viewer: "viewer",
      sessionHash: null,
      grantRevision: 1,
      endpoint: "https://push.example/device",
      p256dh: "fixture-public-key",
      authSecret: "fixture-auth-secret",
      eventKinds: ["need-parked"],
      nowMs,
      currentSerial: 2,
    });
    assert(subscribed.ok);
    subscription = subscribed.subscriptionId;
    testHub.escalate();
  } finally {
    resume.resolve();
  }
  await resetting;
  expect(store.firstSerials.get("need-parked:effect:reservation")).toBe(3);
  expect(store.getOrInitSerial(3, nowMs).lastSerial).toBe(3);
  expect(
    store
      .listPendingForSubscription(subscription, nowMs)
      .map(({ serial }) => serial),
  ).toEqual([3]);
});
