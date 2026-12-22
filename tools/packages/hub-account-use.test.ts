// Scope: how busy each host's slots were, per model, from the Hub's own launch
// records (`health.use`): clipped to the window, open runs counted until now,
// runs without a recorded end left out rather than guessed, and the read shown
// only to whole-fleet viewers.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  HEALTH_USE_PATH,
  type HealthUseReply,
  isHealthUseReply,
} from "../../packages/protocol/src/health-use.ts";
import {
  type Launch,
  MAX_MODELS,
  modelsOf,
  periodOf,
} from "../../packages/hub/src/storage/account-use.ts";
import { attemptOnHub } from "./hub-effects-fixture.ts";
import {
  enrollmentScratch,
  openHub,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { ALICE, asAlice, DAY, frame, HOUR } from "./hub-viewer-requests.ts";

const NOW = 10 * DAY;
const run = (over: Partial<Launch>): Launch => ({
  hostId: "host-a",
  model: "model-a",
  kind: "pickup",
  result: "completed",
  startMs: NOW - 2 * HOUR,
  endMs: NOW - HOUR,
  tokens: 100,
  ...over,
});

test("busy time is clipped to the window, and a run without a recorded end is named, not guessed", () => {
  const launches = [
    run({}),
    // Started before the window: only its part inside counts.
    run({ startMs: NOW - DAY - HOUR, endMs: NOW - DAY + HOUR }),
    // Still running: busy until now.
    run({ startMs: NOW - HOUR / 2, endMs: NOW, result: "running" }),
    run({ endMs: undefined, result: "failed", tokens: undefined }),
    // Ended before the window: not counted at all.
    run({ startMs: NOW - 3 * DAY, endMs: NOW - 2 * DAY }),
  ];
  expect(periodOf(launches, 2, NOW - DAY, NOW)).toEqual({
    sinceMs: NOW - DAY,
    busyMs: HOUR + HOUR + HOUR / 2,
    slotMs: 2 * DAY,
    launches: 4,
    unmeasured: 1,
  });
});

test("runs are grouped by model with their kinds, results and counted tokens", () => {
  const models = modelsOf(
    [
      run({}),
      run({ kind: "review", result: "failed", tokens: undefined }),
      run({ model: null, kind: "unknown", tokens: undefined }),
    ],
    1,
    { dayMs: NOW - DAY, weekMs: NOW - 7 * DAY },
    NOW,
  );
  expect(models.map((model) => model.model)).toEqual(["model-a", null]);
  expect(models[0]).toMatchObject({
    kinds: { pickup: 1, review: 1 },
    results: { completed: 1, failed: 1 },
    tokens: 100,
    tokenLaunches: 1,
    week: { busyMs: 2 * HOUR, launches: 2 },
  });
});

test("past the most models a host lists, the least busy share one row", () => {
  const models = modelsOf(
    Array.from({ length: MAX_MODELS + 6 }, (_, index) =>
      run({ model: `model-${index}`, startMs: NOW - HOUR - index * 60_000 }),
    ),
    1,
    { dayMs: NOW - DAY, weekMs: NOW - 7 * DAY },
    NOW,
  );
  expect(models).toHaveLength(MAX_MODELS);
  expect(models.at(-1)).toMatchObject({
    model: "7 other models",
    week: { launches: 7 },
  });
});

test("a run from before the week counts only what lies inside it, and runs outside are not tallied", () => {
  const [model] = modelsOf(
    [
      run({ startMs: NOW - 8 * DAY, endMs: NOW - 6 * DAY }),
      run({ startMs: NOW - 9 * DAY, endMs: NOW - 8 * DAY, result: "failed" }),
    ],
    1,
    { dayMs: NOW - DAY, weekMs: NOW - 7 * DAY },
    NOW,
  );
  expect(model).toMatchObject({
    week: { busyMs: DAY, launches: 1 },
    results: { completed: 1 },
    tokenLaunches: 1,
  });
});

test("health.use withholds its figures from a viewer who misses a repository the Hub serves", async () => {
  using scratch = enrollmentScratch();
  const repositories = [
    { repositoryId: "12345", repoId: "sample/widgets" },
    { repositoryId: "67890", repoId: "sample/other" },
  ];
  await using hub = await openHub(scratch, "use-scope", { repositories });
  const ask = async (repoIds: string[]) => {
    await hub.admin.allowViewer({
      viewer: ALICE,
      capabilities: ["health.read"],
      repositories: repoIds,
      fleetScope: "all",
      lifetimeMs: 90 * DAY,
      actor: "operator",
    });
    const res = await fetch(`${hub.listeners.feed?.origin}${HEALTH_USE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...asAlice },
      body: JSON.stringify(frame("health.use", {})),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthUseReply;
    expect(isHealthUseReply(body)).toBe(true);
    return body.payload.withheld;
  };
  expect(await ask(["sample/widgets"])).toBe(true);
  expect(await ask(["sample/widgets", "sample/other"])).toBe(false);
});

test("health.use reads the Hub's launches for whole-fleet viewers only", async () => {
  await using setup = await attemptOnHub();
  const { hub, lease, enrollment, scratch } = setup;
  const nowMs = scratch.clock.now();
  {
    using db = new Database(hub.config.databasePath, { readwrite: true });
    db.run(
      `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work','launch-1',?,?,?,'launch',?,'digest',?,'running',?,?)`,
      [
        lease.workId,
        lease.attempt,
        "7".repeat(32),
        JSON.stringify({ model: "selected-model" }),
        nowMs + HOUR,
        JSON.stringify({ startedAtMs: nowMs - HOUR / 2 }),
        nowMs - HOUR / 2,
      ],
    );
  }
  const report = (hostSampleSeq: number) =>
    signedBy(
      enrollment,
      hub.pin,
      scratch.clock,
      "/v1/status",
      frame("host.status", {
        hostSampleSeq,
        sampledAtMs: scratch.clock.now(),
        totalSlots: 5,
        availableSlots: 1,
        activeAttempts: 1,
        degraded: false,
      }),
    )();
  // Slot time counts from the host's first report; an old one says nothing of now.
  expect((await report(1)).status).toBe(200);
  {
    using db = new Database(hub.config.databasePath, { readwrite: true });
    db.run(
      "UPDATE observation SET observed_ms=observed_ms-? WHERE source='host-status'",
      [2 * DAY],
    );
  }
  const use = hub.hub.accountUse(nowMs);
  expect(use.waitingForApproval).toBe(0);
  expect(use.hosts).toHaveLength(1);
  expect(use.hosts[0]).toMatchObject({
    hostId: enrollment.hostId,
    slots: 4,
    busyNow: null,
    day: { busyMs: 0, slotMs: 0, launches: 1, unmeasured: 1 },
    week: { slotMs: 0 },
    models: [
      {
        model: "selected-model",
        results: { finished: 1 },
        kinds: { unknown: 1 },
      },
    ],
  });
  {
    using db = new Database(hub.config.databasePath, { readwrite: true });
    db.run(
      `INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,work_id,attempt_no,host_id,details)
      VALUES ('work','work-result','execution-model',1,'fixture',?,?,'complete',?,?,?,?)`,
      [
        nowMs,
        nowMs,
        lease.workId,
        lease.attempt,
        enrollment.hostId,
        JSON.stringify({
          execution: { model: "reported-model" },
        }),
      ],
    );
  }
  expect(hub.hub.accountUse(nowMs).hosts[0]?.models[0]?.model).toBe(
    "reported-model",
  );
  expect((await report(2)).status).toBe(200);
  expect(hub.hub.accountUse(nowMs).hosts[0]?.busyNow).toBe(1);
  {
    using db = new Database(hub.config.databasePath, { readwrite: true });
    db.run("UPDATE attempt SET proposal=? WHERE work_id=?", [
      JSON.stringify({ approvalId: "a".repeat(24) }),
      lease.workId,
    ]);
  }
  expect(hub.hub.accountUse(nowMs).waitingForApproval).toBe(1);

  const ask = async () => {
    const res = await fetch(`${hub.listeners.feed?.origin}${HEALTH_USE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...asAlice },
      body: JSON.stringify(frame("health.use", {})),
    });
    return { status: res.status, body: (await res.json()) as HealthUseReply };
  };
  const allow = (fleetScope: "all" | "none") =>
    hub.admin.allowViewer({
      viewer: ALICE,
      capabilities: ["health.read"],
      repositories: [],
      fleetScope,
      lifetimeMs: 90 * DAY,
      actor: "operator",
    });

  await allow("none");
  expect((await ask()).status).toBe(403);

  await allow("all");
  const whole = await ask();
  expect(whole.status).toBe(200);
  expect(isHealthUseReply(whole.body)).toBe(true);
  expect(whole.body.payload.hosts.map(({ hostId }) => hostId)).toEqual([
    enrollment.hostId,
  ]);
});

test("history measures reported occupancy across slot changes and skips silence and restarts", async () => {
  await using setup = await attemptOnHub();
  const { hub, enrollment, scratch } = setup;
  const nowMs = scratch.clock.now();
  const minute = 60_000;
  using db = new Database(hub.config.databasePath, { readwrite: true });
  db.run("UPDATE event_record SET occurred_ms=? WHERE family='enrollment'", [
    nowMs - 21 * minute,
  ]);
  const record = db.prepare(`INSERT INTO observation
    (p, source, event_id, revision, binding, observed_ms, coverage, details)
    VALUES (?, 'host-status', ?, ?, ?, ?, 'complete', ?)`);
  const put = (
    ago: number,
    boot: string,
    revision: number,
    totalSlots: number,
    activeAttempts: number,
  ) =>
    record.run(
      `host:${enrollment.hostId}`,
      boot,
      revision,
      boot,
      nowMs - ago * minute,
      JSON.stringify({
        payload: {
          totalSlots,
          activeAttempts,
          availableSlots: totalSlots - activeAttempts,
        },
      }),
    );
  put(20, "old", 1, 1, 1);
  put(19, "old", 2, 2, 0);
  put(18, "old", 3, 2, 0);
  put(17, enrollment.incarnation, 1, 4, 0);
  put(2, enrollment.incarnation, 2, 5, 2);
  put(1, enrollment.incarnation, 3, 5, 1);
  expect(hub.hub.accountUse(nowMs).hosts[0]).toMatchObject({
    slots: 4,
    busyNow: 1,
    day: { busyMs: 3 * minute, slotMs: 7 * minute },
    week: { busyMs: 3 * minute, slotMs: 7 * minute },
  });
});
