import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnKilled } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import type { PushDeliveryHandle } from "../../packages/hub/src/push/delivery.ts";
import { startOptionalPushDelivery } from "../../packages/hub/src/push/runtime.ts";
import { PushStore, pushStorePath } from "../../packages/hub/src/push/store.ts";
import {
  type ListenerStorageConfig,
  type RecoveredHubStorage,
  recoverHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import {
  enrollmentScratch,
  ORIGIN,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { principalOfAlice } from "./hub-viewer-requests.ts";
import {
  keepReadyPull,
  makeDevice,
  makeVapid,
} from "./hub-web-push-fixture.ts";
import {
  FORGE,
  ISSUE,
  keepIssue,
  keepPull,
  openWork,
  PULL,
  WIDGETS,
} from "./hub-work-fixture.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";

const NOW = 1_800_000_000_000;
const LATER = NOW + 1_000;
const STOP_MARKER = "push seed is at the stop boundary";
const CHILD_CASE = "JIG_TEST_PUSH_SEED_CASE";

const phases = ["capture", "sealed", "partial", "cursor"] as const;
interface InterruptedSeed {
  readonly directory: string;
  readonly mode: "startup" | "gap";
  readonly phase: (typeof phases)[number];
  readonly stop: "graceful" | "abrupt";
}

function start(hub: RecoveredHubStorage, store: PushStore, scratch: Scratch) {
  const delivery = startOptionalPushDelivery({
    instanceId: hub.fence.instanceId,
    dashboardOrigin: ORIGIN,
    recoveryEpoch: hub.fence.recoveryEpoch,
    storage: hub,
    repositories: [WIDGETS],
    clock: { ...createSystemClock(), wallMs: scratch.clock.now },
    config: { vapid: makeVapid(scratch.directory), coalesceMs: 60_000 },
    store,
  });
  assert(delivery);
  return delivery;
}

function subscribe(
  hub: TestHub,
  store: PushStore,
  device: string,
  nowMs: number,
) {
  const viewer = hub.hub.findViewer(principalOfAlice);
  assert(viewer);
  const { keys } = makeDevice();
  const added = store.upsertSubscription({
    viewer: viewer.principalId,
    endpoint: `https://push.example.test/${device}`,
    sessionHash: null,
    grantRevision: viewer.grantRevision,
    p256dh: keys.p256dh,
    authSecret: keys.auth,
    eventKinds: ["pr-ready"],
    nowMs,
    currentSerial: hub.hub.feedPosition(nowMs).serial,
  });
  assert(added.ok);
  store.recordRateLimit(added.subscriptionId, 1, nowMs + 60_000);
}

function at(directory: string, initialMs = NOW): Scratch {
  let nowMs = initialMs;
  let elapsedMs = 0;
  return {
    directory,
    clock: { now: () => nowMs, sleep: () => Promise.resolve() },
    elapsedMs: () => elapsedMs,
    advance(ms) {
      nowMs += ms;
      elapsedMs += ms;
    },
    [Symbol.dispose]() {
      // The parent test owns the shared scratch directory.
    },
  };
}

async function prepareInterruptedSeed(job: InterruptedSeed): Promise<void> {
  const scratch = at(job.directory);
  await using hub = await openWork(scratch);
  const path = pushStorePath(hub.config.databasePath);
  using store = new PushStore(path, hub.config.instance.instanceId);
  using db = new Database(path);
  const configPath = join(job.directory, "hub-config.json");
  writeFileSync(configPath, JSON.stringify(hub.config));
  await using existing =
    job.mode === "gap" ? start(hub.hub, store, scratch) : undefined;
  if (existing) {
    await existing.flush();
    // A cached count from before the gap has to be replaced, even on resume.
    store.setReadyPull(
      `pull:${FORGE}:${WIDGETS.repositoryId}:99`,
      WIDGETS.repoId,
      LATER + 1_000,
    );
    db.run("UPDATE push_state SET last_serial=last_serial-20001");
  }
  subscribe(hub, store, "early", NOW);
  for (let prNumber = 10; prNumber < 30; prNumber++) {
    await keepReadyPull(hub, NOW - 1, { prNumber });
  }
  for (const prNumber of [30, 31]) {
    await keepPull(hub, NOW - 1, undefined, { facts: { prNumber } });
  }

  let delivery: PushDeliveryHandle;
  let stopping: Promise<void> | undefined;
  let edits: Promise<void> | undefined;
  let editsDone = false;
  function interrupt() {
    if (job.stop === "abrupt") {
      writeSync(1, `${STOP_MARKER}\n`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    stopping ??= delivery.stop();
  }
  function changeBetweenSlices() {
    edits ??= (async () => {
      scratch.advance(LATER - NOW);
      await keepReadyPull(hub, LATER - 1, { prNumber: 30 });
      subscribe(hub, store, "late", LATER);
      await keepReadyPull(hub, LATER - 1, { prNumber: 31 });
      await keepReadyPull(hub, LATER - 1, {
        prNumber: 10,
        title: "Edited title",
      });
      editsDone = true;
    })().catch((error: unknown) => {
      stopping ??= delivery.stop();
      throw error;
    });
  }

  const { stage, seal, applyBatch } = store.seed;
  store.seed.stage = (entries) => {
    stage(entries);
    if (job.phase !== "capture" || stopping !== undefined) return;
    subscribe(hub, store, "late", NOW);
    interrupt();
  };
  store.seed.seal = (boundary) => {
    seal(boundary);
    if (job.phase === "sealed") changeBetweenSlices();
  };
  store.seed.applyBatch = (boundary, limit) => {
    if (edits !== undefined && !editsDone) return false;
    if (job.phase === "sealed" || (job.phase === "partial" && editsDone)) {
      interrupt();
      return false;
    }
    const completed = applyBatch(boundary, limit);
    if (edits === undefined) changeBetweenSlices();
    if (job.phase === "cursor" && completed) interrupt();
    return completed;
  };

  delivery = existing ?? start(hub.hub, store, scratch);
  await using handle = delivery;
  await handle.flush();
  await stopping;
  await edits;
  assert(stopping, "the seed never reached the requested boundary");
}

async function checkResumedSeed(job: InterruptedSeed) {
  const config = JSON.parse(
    readFileSync(join(job.directory, "hub-config.json"), "utf8"),
  ) as ListenerStorageConfig;
  const { instanceId } = config.instance;
  using anchor = openLocalRecoveryAnchor(
    join(job.directory, `${instanceId}.anchor`),
    {
      instanceId,
      partitions: ["directory", "work"],
    },
  );
  const fence = await anchor.readCoordinator(instanceId);
  assert(fence.ok);
  const scratch = at(job.directory, LATER);
  const recovered = await recoverHubStorage(config, {
    coordinator: anchor,
    log: anchor,
    expectedFence: fence.value,
    reason: "reconcile",
    now: scratch.clock.now,
  });
  assert(recovered.ok, JSON.stringify(recovered));
  using hub = recovered.value;
  using store = new PushStore(pushStorePath(config.databasePath), instanceId);
  await using delivery = start(hub, store, scratch);

  const subscriptions = new Map(
    store.listSubscriptions().map((sub) => [sub.endpoint, sub]),
  );
  const early = subscriptions.get("https://push.example.test/early");
  const late = subscriptions.get("https://push.example.test/late");
  assert(early);
  assert(late);
  expect(late.subscribedSerial).toBeGreaterThan(early.subscribedSerial);
  const changed = job.phase !== "capture";
  const first = `pull:${FORGE}:${WIDGETS.repositoryId}:30`;
  const second = `pull:${FORGE}:${WIDGETS.repositoryId}:31`;
  for (let pass = 0; pass < 3; pass++) {
    await delivery.flush();
    const earlyPending = store.listPendingForSubscription(
      early.subscriptionId,
      LATER,
    );
    const latePending = store.listPendingForSubscription(
      late.subscriptionId,
      LATER,
    );
    expect(earlyPending.map(({ workId }) => workId)).toEqual(
      changed ? [first, second] : [],
    );
    expect(latePending.map(({ workId }) => workId)).toEqual(
      changed ? [second] : [],
    );
    if (changed) {
      expect(earlyPending[0]?.serial).toBe(late.subscribedSerial);
      expect(earlyPending[1]?.serial).toBeGreaterThan(late.subscribedSerial);
      expect(latePending[0]?.serial).toBe(earlyPending[1]?.serial);
    }
    expect(store.countReadyPulls([WIDGETS.repoId], LATER)).toBe(
      changed ? 22 : 20,
    );
  }
  expect(store.seed.boundary()).toBeUndefined();
}

async function killInterruptedSeed(job: InterruptedSeed): Promise<void> {
  const child = Bun.spawn([process.execPath, "test", import.meta.path], {
    env: { ...process.env, [CHILD_CASE]: JSON.stringify(job) },
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(15_000),
  });
  const stderr = new Response(child.stderr).text();
  let stdout = "";
  try {
    for await (const chunk of child.stdout.pipeThrough(
      new TextDecoderStream(),
    )) {
      stdout += chunk;
      if (stdout.includes(STOP_MARKER)) break;
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  expectSpawnKilled(
    {
      exitCode: child.signalCode === "SIGKILL" ? null : child.exitCode,
      stdout,
      stderr: await stderr,
    },
    "interrupted seed",
  );
  expect(stdout).toContain(STOP_MARKER);
}

const childCase = process.env[CHILD_CASE];
if (childCase) {
  test("exit abruptly at a Push seed boundary", async () => {
    await prepareInterruptedSeed(JSON.parse(childCase) as InterruptedSeed);
  }, 15_000);
} else {
  test("startup returns before projecting the Push baseline", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const now = scratch.clock.now;
    await keepReadyPull(hub, now() - 1);
    const path = pushStorePath(hub.config.databasePath);
    using store = new PushStore(path, hub.config.instance.instanceId);
    using db = new Database(path, { readonly: true });
    await using delivery = start(hub.hub, store, scratch);
    expect(db.query("SELECT last_serial FROM push_state").get()).toBeNull();
    await delivery.flush();
    expect(store.countReadyPulls([WIDGETS.repoId], now())).toBe(1);
  });

  test("startup replays a ready transition at its saved feed position", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const now = scratch.clock.now;
    const path = pushStorePath(hub.config.databasePath);
    using store = new PushStore(path, hub.config.instance.instanceId);
    await using started = start(hub.hub, store, scratch);
    await started.flush();
    subscribe(hub, store, "early", now());
    await started.stop();

    scratch.advance(1_000);
    await keepReadyPull(hub, now(), { prNumber: 7 });
    subscribe(hub, store, "late", now());
    await keepIssue(hub, ISSUE, now(), { title: "An unrelated edit" });

    await using restarted = start(hub.hub, store, scratch);
    await restarted.flush();
    const early = store.findForViewerEndpoint(
      principalOfAlice,
      "https://push.example.test/early",
    );
    const late = store.findForViewerEndpoint(
      principalOfAlice,
      "https://push.example.test/late",
    );
    assert(early && late);
    expect(
      store
        .listPendingForSubscription(early.subscriptionId, now())
        .map(({ workId }) => workId),
    ).toEqual([PULL]);
    expect(
      store.listPendingForSubscription(late.subscriptionId, now()),
    ).toEqual([]);
  });

  for (const mode of ["startup", "gap"] as const) {
    for (const phase of phases) {
      for (const stop of ["graceful", "abrupt"] as const) {
        test(`${mode} seed resumes after ${stop} stop at ${phase}`, async () => {
          using scratch = enrollmentScratch();
          const job = { directory: scratch.directory, mode, phase, stop };
          if (stop === "abrupt") {
            await killInterruptedSeed(job);
          } else {
            await prepareInterruptedSeed(job);
          }
          await checkResumedSeed(job);
        }, 20_000);
      }
    }
  }
}
