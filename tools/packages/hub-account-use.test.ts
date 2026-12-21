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
      VALUES ('work','launch-1',?,?,?,'launch','{}','digest',?,'running',?,?)`,
      [
        lease.workId,
        lease.attempt,
        "7".repeat(32),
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
        totalSlots: 2,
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
  expect(use.waitingForApproval).toBe(1);
  expect(use.hosts).toHaveLength(1);
  expect(use.hosts[0]).toMatchObject({
    hostId: enrollment.hostId,
    slots: 2,
    busyNow: null,
    day: { busyMs: HOUR / 2, slotMs: 2 * DAY, launches: 1, unmeasured: 0 },
    week: { sinceMs: nowMs - 2 * DAY, slotMs: 4 * DAY },
    models: [{ model: null, results: { waiting: 1 }, kinds: { unknown: 1 } }],
  });
  expect((await report(2)).status).toBe(200);
  expect(hub.hub.accountUse(nowMs).hosts[0]?.busyNow).toBe(1);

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
