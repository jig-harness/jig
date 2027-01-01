import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { expectSpawnKilled } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import {
  type PushDeliveryHandle,
  pushTransitionKeysFor,
} from "../../packages/hub/src/push/delivery.ts";
import { startOptionalPushDelivery } from "../../packages/hub/src/push/runtime.ts";
import { PushStore, pushStorePath } from "../../packages/hub/src/push/store.ts";
import {
  type ListenerStorageConfig,
  type RecoveredHubStorage,
  recoverHubStorage,
  repoPartition,
} from "../../packages/hub/src/storage/index.ts";
import { pushReadOperations } from "../../packages/hub/src/storage/push-reads.ts";
import {
  enrollmentScratch,
  ORIGIN,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  ask,
  browser,
  frame,
  principalOfAlice,
} from "./hub-viewer-requests.ts";
import {
  keepReadyPull,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import {
  FORGE,
  ISSUE,
  keepIssue,
  keepPull,
  openWork,
  PULL,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";

const NOW = 1_800_000_000_000;
const LATER = NOW + 1_000;
const STOP_MARKER = "push seed is at the stop boundary";
const CHILD_CASE = "JIG_TEST_PUSH_SEED_CASE";

const phases = [
  "capture",
  "sealed",
  "partial",
  "cursor",
  "failed-seal",
] as const;
interface InterruptedSeed {
  readonly directory: string;
  readonly mode: "startup" | "gap";
  readonly phase: (typeof phases)[number];
  readonly stop: "graceful" | "abrupt";
}

function start(hub: RecoveredHubStorage, store: PushStore, scratch: Scratch) {
  const delivery = startOptionalPushDelivery({
    databasePath: join(scratch.directory, "hub.sqlite"),
    instanceId: hub.fence.instanceId,
    dashboardOrigin: ORIGIN,
    recoveryEpoch: hub.fence.recoveryEpoch,
    storage: hub,
    repositories: [WIDGETS],
    // The wall clock moves with the test and the elapsed one with real time,
    // so the sender may distrust the time and hold a notice. A held notice
    // stays pending, which is what these tests read; none waits for a send.
    clock: { ...createSystemClock(), wallMs: scratch.clock.now },
    config: { vapid: makeVapid(scratch.directory), coalesceMs: 60_000 },
    store,
  });
  assert(delivery);
  return delivery;
}

function subscribe(
  hub: RecoveredHubStorage,
  store: PushStore,
  device: string,
  nowMs: number,
) {
  const viewer = hub.findViewer(principalOfAlice);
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
    currentSerial: hub.feedPosition(nowMs).serial,
  });
  assert(added.ok);
  store.recordRateLimit(added.subscriptionId, 1, nowMs + 60_000);
}

function pendingOf(store: PushStore, device: string, nowMs: number) {
  const found = store.findForViewerEndpoint(
    principalOfAlice,
    `https://push.example.test/${device}`,
  );
  assert(found);
  return store
    .listPendingForSubscription(found.subscriptionId, nowMs)
    .map(({ workId }) => workId);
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
  subscribe(hub.hub, store, "early", NOW);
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
      subscribe(hub.hub, store, "late", LATER);
      await keepReadyPull(hub, LATER - 1, { prNumber: 31 });
      await keepReadyPull(hub, LATER - 1, {
        prNumber: 10,
        title: "Edited title",
      });
      editsDone = true;
      if (job.phase === "failed-seal") interrupt();
    })().catch((error: unknown) => {
      stopping ??= delivery.stop();
      throw error;
    });
  }

  const { stage, seal, applyBatch } = store.seed;
  store.seed.stage = (entries) => {
    stage(entries);
    if (job.phase !== "capture" || stopping !== undefined) return;
    subscribe(hub.hub, store, "late", NOW);
    interrupt();
  };
  store.seed.seal = (boundary) => {
    if (job.phase === "failed-seal") {
      changeBetweenSlices();
      throw new Error("a transient Push seed seal failure");
    }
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
    for (let prNumber = 10; prNumber < 15; prNumber++)
      await keepReadyPull(hub, now() - 1, { prNumber });
    const path = pushStorePath(hub.config.databasePath);
    using store = new PushStore(path, hub.config.instance.instanceId);
    using db = new Database(path, { readonly: true });
    let pages = 0;
    let pagesBeforeYield = 0;
    let canRead = true;
    const storage: RecoveredHubStorage = {
      ...hub.hub,
      withPushSeedBoundary: (capture) =>
        hub.hub.withPushSeedBoundary((reads, boundary) =>
          capture(
            {
              ...reads,
              openPullIds(...args) {
                pages += 1;
                if (!canRead) pagesBeforeYield += 1;
                canRead = false;
                setImmediate(() => {
                  canRead = true;
                });
                return reads.openPullIds(...args);
              },
            },
            boundary,
          ),
        ),
    };
    await using delivery = start(storage, store, scratch);
    expect(db.query("SELECT last_serial FROM push_state").get()).toBeNull();
    await delivery.flush();
    expect(store.countReadyPulls([WIDGETS.repoId], now())).toBe(5);
    expect(pages).toBeGreaterThan(1);
    expect(pagesBeforeYield).toBe(0);
  });

  test("a shared work hold yields between Push transition inspections", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const target = "shared-target";
    const workIds = Array.from(
      { length: 20 },
      (_, i) => `pull:${FORGE}:${WIDGETS.repositoryId}:${i + 10}`,
    );
    const other = `pull:${FORGE}:${WIDGETS.repositoryId}:30`;
    for (let prNumber = 10; prNumber <= 30; prNumber++)
      await keepReadyPull(hub, scratch.clock.now(), { prNumber });
    storeWork(hub, (db) => {
      for (const workId of [...workIds, other])
        db.run("INSERT INTO work_order VALUES ('work',?,?,1,1,NULL,1,'{}')", [
          workId,
          workId === other ? `${target}-other` : target,
        ]);
      // The hold changes these offers directly and reaches the remaining
      // orders only through the target.
      for (const workId of workIds.slice(0, 8))
        db.run(
          "INSERT INTO offer VALUES ('work',?,'host','boot',?,1,1,'pending',?,'{}')",
          [`offer-${workId}`, workId, scratch.clock.now() + 1_000],
        );
    });

    const inspected: string[] = [];
    let startOfTurn: number | undefined;
    let mostInOneTurn = 0;
    const storage: RecoveredHubStorage = {
      ...hub.hub,
      keepPushTransitions(keysOf) {
        hub.hub.keepPushTransitions((reads, workId, nowMs) => {
          if (startOfTurn === undefined) {
            const start = inspected.length;
            startOfTurn = start;
            setImmediate(() => {
              mostInOneTurn = Math.max(mostInOneTurn, inspected.length - start);
              startOfTurn = undefined;
            });
          }
          inspected.push(workId);
          return keysOf(reads, workId, nowMs);
        });
      },
    };
    using store = new PushStore(
      pushStorePath(hub.config.databasePath),
      hub.config.instance.instanceId,
    );
    await using delivery = start(storage, store, scratch);
    await delivery.flush();
    await delivery.stop();
    expect(
      await hub.hub.recordWorkControl({
        requestId: "shared-hold",
        revision: 1,
        target,
        action: "hold",
        actor: "operator",
      }),
    ).toMatchObject({ ok: true, changed: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mostInOneTurn).toBeGreaterThan(0);
    expect(mostInOneTurn).toBeLessThanOrEqual(4);
    expect(inspected.sort()).toEqual([target, ...workIds].sort());
  });

  for (const [edit, keepEdit] of [
    [
      "an unrelated edit",
      (hub: TestHub, atMs: number) =>
        keepIssue(hub, ISSUE, atMs, { title: "An unrelated edit" }),
    ],
    [
      "a later edit of the same pull",
      (hub: TestHub, atMs: number) =>
        keepReadyPull(hub, atMs, { title: "Edited title" }),
    ],
  ] as const) {
    test("a failed transition read refuses the decision before it enters the log", async () => {
      using scratch = enrollmentScratch();
      await using hub = await openWork(scratch);
      const now = scratch.clock.now;
      const headSha = "d".repeat(40);
      const workId = `pull:${FORGE}:${WIDGETS.repositoryId}:31`;
      const find = pushTransitionKeysFor([WIDGETS, SECRETS]);
      let failed = false;
      hub.hub.keepPushTransitions((reads, changed, nowMs) => {
        if (!failed && changed === workId) {
          failed = true;
          throw new Error("a transient transition inspection failure");
        }
        return find(reads, changed, nowMs);
      });
      const before = hub.hub.feedPosition(now()).serial;
      const headBefore = hub.hub.partitionHead("work")?.sequence;
      await expect(
        keepReadyPull(hub, now(), { prNumber: 31, headSha }),
      ).rejects.toThrow();
      expect(failed).toBe(true);
      expect(hub.hub.feedPosition(now()).serial).toBe(before);
      expect(hub.hub.partitionHead("work")?.sequence).toBe(headBefore);
      const pushRows = () => {
        using db = new Database(hub.config.databasePath, { readonly: true });
        return db
          .query<{ stream_seq: number }, [string]>(
            "SELECT stream_seq FROM stream_delta WHERE p='work' AND audience='push' AND delta LIKE ?",
          )
          .all(`%${workId}%`);
      };
      expect(pushRows()).toEqual([]);

      await keepReadyPull(hub, now(), { prNumber: 31, headSha });
      expect(hub.hub.feedPosition(now()).serial).toBe(before + 1);
      expect(pushRows().map(({ stream_seq }) => Number(stream_seq))).toEqual([
        before + 1,
      ]);
    });

    test(`startup replays a ready transition at its saved feed position after ${edit}`, async () => {
      using scratch = enrollmentScratch();
      await using hub = await openWork(scratch);
      const now = scratch.clock.now;
      const path = pushStorePath(hub.config.databasePath);
      using store = new PushStore(path, hub.config.instance.instanceId);
      await using started = start(hub.hub, store, scratch);
      await started.flush();
      subscribe(hub.hub, store, "early", now());
      await started.stop();

      scratch.advance(1_000);
      await keepReadyPull(hub, now());
      subscribe(hub.hub, store, "late", now());
      scratch.advance(1_000);
      await keepEdit(hub, now());
      subscribe(hub.hub, store, "last", now());

      await using restarted = start(hub.hub, store, scratch);
      await restarted.flush();
      expect(pendingOf(store, "early", now())).toEqual([PULL]);
      expect(pendingOf(store, "late", now())).toEqual([]);
      expect(pendingOf(store, "last", now())).toEqual([]);
    });
  }

  test("replay after readiness expires keeps the first serial before a same-head refresh", async () => {
    using parent = enrollmentScratch();
    using scratch = at(parent.directory, NOW);
    let config: ListenerStorageConfig;
    let path = "";
    let earlySerial = 0;
    let beforeHead: number | undefined;
    {
      await using hub = await openWork(scratch);
      config = hub.config;
      path = pushStorePath(config.databasePath);
      {
        using store = new PushStore(path, config.instance.instanceId);
        await using delivery = start(hub.hub, store, scratch);
        subscribe(hub.hub, store, "early", NOW);
        earlySerial = hub.hub.feedPosition(NOW).serial;
        beforeHead = hub.hub.partitionHead("work")?.sequence;
        await delivery.flush();
        await delivery.stop();
      }
      storeWork(hub, (db) => {
        db.exec(`
          CREATE TABLE fail_commit (p TEXT REFERENCES partition_head(p) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER fail_head_commit AFTER UPDATE ON partition_head BEGIN
            INSERT INTO fail_commit VALUES ('absent');
          END;
        `);
      });
      await expect(
        keepReadyPull(hub, NOW, {
          prNumber: 31,
          headSha: "c".repeat(40),
        }),
      ).rejects.toThrow();
      expect(earlySerial).toBeGreaterThan(0);
      expect(hub.hub.partitionHead("work")?.sequence).toBe(beforeHead);
      storeWork(hub, (db) => {
        db.exec("DROP TRIGGER fail_head_commit; DROP TABLE fail_commit");
      });
    }
    using anchor = openLocalRecoveryAnchor(
      join(scratch.directory, `${config.instance.instanceId}.anchor`),
      {
        instanceId: config.instance.instanceId,
        partitions: ["directory", "work"],
      },
    );
    const fence = await anchor.readCoordinator(config.instance.instanceId);
    assert(fence.ok);
    scratch.advance(60 * 60_000);
    const now = scratch.clock.now;
    const recovered = await recoverHubStorage(config, {
      coordinator: anchor,
      log: anchor,
      expectedFence: fence.value,
      reason: "reconcile",
      now,
      pushTransitionKeys: pushTransitionKeysFor([WIDGETS, SECRETS]),
    });
    assert(recovered.ok, JSON.stringify(recovered));
    using hub = recovered.value;
    const replayedSerial = hub.feedPosition(now()).serial;
    expect(replayedSerial).toBeGreaterThan(earlySerial);
    const workId = `pull:${FORGE}:${WIDGETS.repositoryId}:31`;
    const headSha = "c".repeat(40);
    const expires = hub.workItem(workId, [WIDGETS.repositoryId])?.item
      .readinessExpiresAtMs;
    assert(expires !== undefined && expires !== null && expires < now());
    expect(
      hub
        .pushTransitionsSince(earlySerial, [`pr-ready:${workId}:${headSha}`])
        .get(`pr-ready:${workId}:${headSha}`),
    ).toBe(replayedSerial);
    using store = new PushStore(path, config.instance.instanceId);
    const early = store.findForViewerEndpoint(
      principalOfAlice,
      "https://push.example.test/early",
    );
    assert(early);
    store.recordRateLimit(early.subscriptionId, 1, now() + 60_000);
    subscribe(hub, store, "late", now());
    scratch.advance(1_000);
    await keepReadyPull({ hub, config }, now() - 1, {
      prNumber: 31,
      headSha,
      title: "Edited title",
    });
    await using delivery = start(hub, store, scratch);
    await delivery.flush();
    expect(pendingOf(store, "early", now())).toEqual([workId]);
    expect(pendingOf(store, "late", now())).toEqual([]);
  });

  test("recovered storage tracks decisions before the Push worker starts", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openWork(scratch, {
      pushTransitionKeys: pushTransitionKeysFor([WIDGETS, SECRETS]),
    });
    const { hub, config } = opened;
    const now = scratch.clock.now;
    using store = new PushStore(
      pushStorePath(config.databasePath),
      config.instance.instanceId,
    );
    // A prior run had already seeded the companion store.
    const boundary = hub.feedPosition(now());
    store.seed.seal(boundary);
    expect(store.seed.applyBatch(boundary, 8)).toBe(true);
    subscribe(hub, store, "early", now());
    scratch.advance(1_000);
    await keepReadyPull(opened, now());
    const first = hub.feedPosition(now()).serial;
    subscribe(hub, store, "late", now());
    const key = `pr-ready:${PULL}:${"a".repeat(40)}`;
    expect(hub.pushTransitionsSince(boundary.serial, [key]).get(key)).toBe(
      first,
    );
    await using delivery = start(hub, store, scratch);
    scratch.advance(1_000);
    await keepReadyPull(opened, now(), { title: "Edited title" });
    await delivery.flush();
    expect(pendingOf(store, "early", now())).toEqual([PULL]);
    expect(pendingOf(store, "late", now())).toEqual([]);
  });

  for (const step of ["begin", "read", "write", "commit"] as const) {
    test(`a failed seed ${step} refuses later decisions until recovery`, async () => {
      using scratch = enrollmentScratch();
      await using fixture = await openWork(scratch);
      const now = scratch.clock.now;
      const { databasePath, instance } = fixture.config;
      using store = new PushStore(
        pushStorePath(databasePath),
        instance.instanceId,
      );
      subscribe(fixture.hub, store, "early", now());
      const before = fixture.hub.feedPosition(now()).serial;
      using holder = new Database(databasePath);
      if (step === "begin") holder.run("BEGIN IMMEDIATE");
      if (step === "write" || step === "commit")
        storeWork(fixture, (db) => {
          if (step === "write") {
            db.exec(`CREATE TRIGGER break_seed AFTER INSERT ON push_seed_boundary BEGIN
            SELECT RAISE(ABORT, 'seed write failed');
          END`);
          } else {
            db.exec(`CREATE TABLE fail_seed (
            p TEXT REFERENCES partition_head(p) DEFERRABLE INITIALLY DEFERRED
          );
          CREATE TRIGGER break_seed AFTER INSERT ON push_seed_boundary BEGIN
            INSERT INTO fail_seed VALUES ('absent');
          END`);
          }
        });
      const capture = fixture.hub.withPushSeedBoundary(async (reads, at) => {
        reads.openPullIds([WIDGETS.repositoryId], undefined, 1);
        if (step === "read") throw new Error("seed read failed");
        return { at, entries: [] };
      });
      await expect(capture).rejects.toThrow();
      if (step === "begin") holder.run("ROLLBACK");
      expect(fixture.hub.pushSeedBoundary()).toBeUndefined();
      expect(await fixture.hub.ready()).toBe(false);
      await expect(keepReadyPull(fixture, now())).rejects.toThrow();
      expect(fixture.hub.feedPosition(now()).serial).toBe(before);
      if (step === "write" || step === "commit")
        storeWork(fixture, (db) => {
          db.exec("DROP TRIGGER break_seed; DROP TABLE IF EXISTS fail_seed");
        });
      await fixture.restart();
      await fixture.hub.withPushSeedBoundary(async (_reads, at) => ({
        at,
        entries: [],
      }));
      expect(fixture.hub.pushSeedBoundary()?.at.serial).toBe(before);
      await using delivery = start(fixture.hub, store, scratch);
      await keepReadyPull(fixture, now());
      expect(fixture.hub.feedPosition(now()).serial).toBeGreaterThan(before);
      await delivery.flush();
      expect(pendingOf(store, "early", now())).toEqual([PULL]);
    });
  }

  for (const step of ["stage", "seal"] as const) {
    test(`a capture that fails to ${step} keeps its boundary for the retry`, async () => {
      using scratch = enrollmentScratch();
      await using hub = await openWork(scratch);
      const now = scratch.clock.now;
      // Ready before the boundary, so nobody hears of these.
      for (let prNumber = 10; prNumber < 16; prNumber++)
        await keepReadyPull(hub, now() - 1, { prNumber });
      const path = pushStorePath(hub.config.databasePath);
      using store = new PushStore(path, hub.config.instance.instanceId);
      subscribe(hub.hub, store, "early", now());

      let decided: Promise<void> | undefined;
      const boundary = hub.hub.feedPosition(now()).serial;
      /** Fails once, with decisions that wait behind the capture. */
      function failOnce() {
        if (decided !== undefined) return;
        decided = (async () => {
          await keepReadyPull(hub, now(), { prNumber: 7 });
          subscribe(hub.hub, store, "late", now());
          await keepReadyPull(hub, now(), { prNumber: 10, title: "Edited" });
          await keepReadyPull(hub, now(), { prNumber: 7, title: "Edited" });
        })();
        throw new Error("a transient failure");
      }
      const { stage, seal } = store.seed;
      if (step === "stage")
        store.seed.stage = (entries) => {
          failOnce();
          stage(entries);
        };
      const sealed: number[] = [];
      store.seed.seal = (captured) => {
        if (step === "seal") failOnce();
        seal(captured);
        sealed.push(captured.serial);
      };
      await using delivery = start(hub.hub, store, scratch);
      await delivery.flush();
      assert(decided);
      await decided;
      for (let pass = 0; pass < 3; pass++) {
        await delivery.flush();
        expect(pendingOf(store, "early", now())).toEqual([PULL]);
        expect(pendingOf(store, "late", now())).toEqual([]);
        expect(store.countReadyPulls([WIDGETS.repoId], now())).toBe(7);
      }
      expect(sealed).toEqual([boundary]);
    });
  }

  test("subscriptions wait for a durable first Push boundary", async () => {
    using scratch = enrollmentScratch();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    let intercepted = false;
    await using hub = await openWork(scratch, {
      push: {
        vapid: makeVapid(scratch.directory),
        lookup: PUBLIC_DNS,
        allowedHosts: ["push.example.test"],
        coalesceMs: 60_000,
      },
      wrapLog: (log) =>
        new Proxy(log, {
          get(target, name: keyof typeof log) {
            if (name !== "withCurrentFence")
              return Reflect.get(target, name).bind(target);
            return async (...args: Parameters<typeof log.withCurrentFence>) => {
              if (
                !intercepted &&
                new Error("locate the first Push fence check").stack?.includes(
                  "withPushSeedBoundary",
                )
              ) {
                intercepted = true;
                asked.resolve();
                await answer.promise;
              }
              return target.withCurrentFence(...args);
            };
          },
        }),
    });
    const now = scratch.clock.now;
    const push = pushOf(hub);
    const applying = Promise.withResolvers<void>();
    let holdApplication = true;
    const { applyBatch } = push.store.seed;
    push.store.seed.applyBatch = (boundary, limit) => {
      applying.resolve();
      return holdApplication ? false : applyBatch(boundary, limit);
    };
    try {
      const alice = await browser(hub);
      const enroll = (device: string) =>
        ask(
          hub,
          "feed",
          "/feed/push/subscribe",
          alice,
          frame("push.subscribe", {
            endpoint: `https://push.example.test/${device}`,
            keys: makeDevice().keys,
            eventKinds: ["pr-ready"],
          }),
        );

      await asked.promise;
      const before = await enroll("early");
      await keepReadyPull(hub, now(), { prNumber: 10 });
      expect(before).toMatchObject({
        status: 503,
        payload: { code: "hub-busy" },
      });
      expect(push.store.listSubscriptions()).toEqual([]);

      answer.resolve();
      await applying.promise;
      expect(push.store.lastSerial()).toBeUndefined();
      expect((await enroll("early")).status).toBe(200);
      scratch.advance(1_000);
      await keepReadyPull(hub, now());
      expect((await enroll("late")).status).toBe(200);
      for (const { subscriptionId } of push.store.listSubscriptions())
        push.store.recordRateLimit(subscriptionId, 1, now() + 60_000);
      await push.stop();
      expect(push.store.lastSerial()).toBeUndefined();
    } finally {
      holdApplication = false;
      answer.resolve();
    }

    await hub.restart();
    const restarted = pushOf(hub);
    for (let pass = 0; pass < 3; pass++) {
      await restarted.flush();
      expect(pendingOf(restarted.store, "early", now())).toEqual([PULL]);
      expect(pendingOf(restarted.store, "late", now())).toEqual([]);
    }
  });

  test("a log that does not answer delays no decision for a seed", async () => {
    using scratch = enrollmentScratch();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    let stalled = false;
    await using hub = await openWork(scratch, {
      wrapLog: (log) =>
        new Proxy(log, {
          get(target, name: keyof typeof log) {
            if (name !== "withCurrentFence" || !stalled)
              return Reflect.get(target, name).bind(target);
            return async (...args: Parameters<typeof log.withCurrentFence>) => {
              asked.resolve();
              await answer.promise;
              return target.withCurrentFence(...args);
            };
          },
        }),
    });
    const now = scratch.clock.now;
    stalled = true;
    let captured: number | undefined;
    const capture = hub.hub.withPushSeedBoundary(async (_reads, { serial }) => {
      captured = serial;
      return undefined;
    });
    try {
      await asked.promise;
      const before = hub.hub.feedPosition(now()).serial;
      const decided = keepIssue(hub, ISSUE, now(), { title: "Renamed" });
      expect(
        await Promise.race([
          decided.then(() => "decided"),
          Bun.sleep(5_000).then(() => "waited"),
        ]),
      ).toBe("decided");
      expect(captured).toBeUndefined();
      expect(hub.hub.feedPosition(now()).serial).toBeGreaterThan(before);
    } finally {
      stalled = false;
      answer.resolve();
      await capture;
    }
    expect(captured).toBe(hub.hub.feedPosition(now()).serial);
  });

  test("a bounded Push seed includes only pulls from the bound forge", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const sourceInstanceId = "forge.example";
    await hub.hub.addPartition(
      repoPartition(sourceInstanceId, WIDGETS.repositoryId),
    );
    await keepPull(hub, scratch.clock.now(), undefined, {
      facts: { sourceInstanceId, repo: "sample/other" },
    });
    const native = {
      repositoryId: WIDGETS.repositoryId,
      partition: repoPartition(FORGE, WIDGETS.repositoryId),
    };
    expect(hub.hub.openPullIds([native], undefined, 4).workIds).toEqual([PULL]);
  });

  test("a page of open pulls looks at a bounded number of items", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const now = scratch.clock.now();
    await keepPull(hub, now, undefined, {
      repository: SECRETS,
      facts: { prNumber: 11 },
    });
    // Pull 7 is open. The rest of a long history has landed.
    storeWork(hub, (db) => {
      const columns = db
        .query<{ name: string }, []>(
          "SELECT name FROM pragma_table_info('source_item') ORDER BY cid",
        )
        .all()
        .map(({ name }) => name);
      const cells = columns.map((name) => {
        if (name === "item") return `json_array('pull',n.value)`;
        if (name === "pr_number") return "n.value";
        return name === "closed_ms" ? String(now) : `i.${name}`;
      });
      db.run(
        `WITH RECURSIVE n(value) AS (SELECT 1000 UNION ALL SELECT value+1 FROM n WHERE value<1299)
         INSERT INTO source_item(${columns.join(",")})
         SELECT ${cells.join(",")} FROM source_item AS i, n
         WHERE i.source_kind='pull' AND i.repo=? AND i.pr_number=7`,
        [WIDGETS.repositoryId],
      );
    });
    using sqlite = new Database(hub.config.databasePath, {
      readonly: true,
      safeIntegers: true,
    });
    const db = drizzle(sqlite);
    const plans = new Set<string>();
    const rowsRead: number[] = [];
    const { openPullIds } = pushReadOperations({
      run: db.run.bind(db),
      all<T>(query: SQL): T[] {
        for (const { detail } of db.all<{ detail: string }>(
          sql`EXPLAIN QUERY PLAN ${query}`,
        ))
          plans.add(detail);
        const rows = db.all<T>(query);
        rowsRead.push(rows.length);
        return rows;
      },
    });
    const found: string[] = [];
    let after: Parameters<typeof openPullIds>[1];
    do {
      const page = openPullIds([WIDGETS.repositoryId], after, 4);
      found.push(...page.workIds);
      after = page.after;
    } while (after);
    expect(found).toEqual([PULL]);
    expect(Math.max(...rowsRead)).toBe(64);
    expect(rowsRead.length).toBeGreaterThan(4);
    // Each page starts at its own place in the key and sorts nothing.
    const reads = [...plans].filter((line) => line.includes("source_item"));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(
      /^SEARCH source_item USING INDEX \S+ \(\(p,item\)>\(\?,\?\) AND p<\?\)$/,
    );
    expect([...plans].some((line) => line.includes("TEMP B-TREE"))).toBe(false);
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
