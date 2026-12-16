import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { closeDatabase, openDatabase } from "../../shared/records/db.ts";
import { failed } from "../../shared/outcome.ts";
import { isoFromMs } from "../../shared/time.ts";
import { serveDashboard } from "../dashboard.ts";
import { buildCapacitySnapshot } from "../lib/capacity-core.ts";
import { capacityAnswer } from "../lib/dashboard-capacity.ts";
import { MAX_CONCURRENCY_BUCKETS } from "../lib/dashboard-contract.ts";
import { type PassUsageRow, recordPassUsage } from "../lib/pass-usage.ts";
import { PASS_USAGE_SQL } from "../lib/pass-usage-schema.ts";
import { closeStateDb, MIGRATIONS, stateDb, statePath } from "../lib/state.ts";
import {
  DAY,
  HOUR,
  NOW,
  PROMPT,
  S_CODEX,
  collect,
  record,
  removeWorlds,
  SECRET,
  type World,
  world,
  write,
} from "./capacity-fixtures.ts";

const LISTEN = { host: "127.0.0.1", port: null } as const;
const TOKEN = "fixture-token";
const DASHBOARD = JSON.stringify(join(import.meta.dir, "..", "dashboard.ts"));
const BUNFIG = join(import.meta.dir, "..", "..", "gc", "bunfig.toml");

const openRoots: string[] = [];
afterEach(() => {
  for (const root of openRoots.splice(0)) closeStateDb(root);
  removeWorlds();
});

function capacityUrl(base: string): URL {
  const url = new URL("/capacity", base);
  url.searchParams.set("token", TOKEN);
  return url;
}

async function probe(w: World, requests: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--config=${BUNFIG}`,
      "-e",
      `
        import { serveDashboard } from ${DASHBOARD};
        let now = ${NOW};
        const dashboard = serveDashboard({
          listen: ${JSON.stringify(LISTEN)}, port: 0,
          root: ${JSON.stringify(w.root)}, token: ${JSON.stringify(TOKEN)},
          now: () => now++,
        });
        const capacity = new URL("/capacity", dashboard.url);
        try {
          ${requests}
        } finally {
          dashboard.stop();
        }
      `,
    ],
    {
      env: { ...process.env, JIG_HOME: join(w.home, ".jig") },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 35_000,
      killSignal: "SIGKILL",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  expectSpawnExit({ stdout, stderr, exitCode }, 0);
  return { stdout, stderr };
}

const READ_CAPACITY = `
  capacity.searchParams.set("token", ${JSON.stringify(TOKEN)});
  const response = await fetch(capacity);
  console.log(JSON.stringify({ status: response.status, answer: await response.json() }));
`;

/** One price from the pass wrapper, which may have incomplete token counts. */
function savePrice(
  w: World,
  launch: string,
  stage: string,
  costMicros: number | null,
  usage: PassUsageRow["usage"] = "complete",
): void {
  expect(
    recordPassUsage(
      {
        launch,
        repo: "example/web",
        stage,
        account: "claude-a",
        accountKind: "provider",
        harness: "claude",
        model: null,
        usage,
        inputTokens: 10,
        cacheWriteTokens: null,
        cacheReadTokens: null,
        outputTokens: 5,
        subagentTokens: null,
        subagentRoles: null,
        billing: costMicros === 0 ? "flat-rate" : "pay-per-token",
        costMicros,
        durationMs: HOUR,
        outcome: "succeeded",
        exitCode: 0,
        recordedAt: isoFromMs(NOW - HOUR),
        release: null,
        skillVariant: null,
        routeAgent: null,
        routeTier: null,
        routeModel: null,
        routeEffort: null,
        delegation: null,
        delegatedRole: null,
      },
      w.root,
    ),
  ).toBe("recorded");
}

function pricedLaunches(w: World): void {
  savePrice(w, "pickup-1", "pickup", 2_500);
  savePrice(w, "rearm-1", "rearm", 6_700, "partial");
  savePrice(w, "followup-1", "followup", null);
  savePrice(w, "worker-1", "worker:review", 10_000);

  for (const id of ["flat", "torn", "invalid-price", "worker-collision"]) {
    record(w, { id, action: "steward" });
    savePrice(
      w,
      id,
      id === "worker-collision" ? "worker:review" : "steward",
      id === "flat" ? 0 : 99_000,
    );
  }
  const db = stateDb(w.root);
  db.query("UPDATE launches SET sessions = '{}' WHERE id = 'torn'").run();
  db.query(
    "UPDATE pass_usage SET cost_micros = ? WHERE launch = 'invalid-price'",
  ).run(SECRET);
  record(w, {
    id: "old-launch",
    createdAt: isoFromMs(NOW - 8 * DAY),
    endedAt: isoFromMs(NOW - HOUR),
  });
  savePrice(w, "old-launch", "pickup", 99_000);
}

it.each(["idle", "active"])(
  "serves the local capacity report without writing records while the state database is %s",
  async (state) => {
    const w = world();
    pricedLaunches(w);
    const db = join(w.root, "state.sqlite");
    if (state === "idle") closeStateDb(w.root);
    else {
      openRoots.push(w.root);
      expect(statSync(`${db}-wal`).size).toBeGreaterThan(0);
    }
    const initialDb = readFileSync(db);
    const initialState = readdirSync(w.root).sort();
    const telemetry = join(w.root, "..", "workers", "telemetry.jsonl");
    const recent = {
      ts: isoFromMs(NOW - HOUR),
      role: "review",
      status: "ok",
      usage: "partial",
      account: "codex-b",
      provider: "provider-b",
      model: "gpt-6.2-sol",
      input_tokens: 123,
      cache_write_tokens: null,
      cache_read_tokens: 0,
      output_tokens: null,
      cost_micros: 10_000,
      wall_ms: 10,
      prompt: PROMPT,
      token: SECRET,
    };
    const unreadable = { prompt: PROMPT, token: SECRET };
    write(telemetry, [
      recent,
      { ...recent, ts: isoFromMs(NOW - 8 * DAY) },
      ...Array.from({ length: 6 }, () => unreadable),
    ]);
    const initialTelemetry = readFileSync(telemetry);
    const { stdout, stderr } = await probe(
      w,
      `
      const put = await fetch(capacity, { method: "POST" });
      const noToken = await fetch(capacity);
      capacity.searchParams.set("token", ${JSON.stringify(TOKEN)});
      capacity.searchParams.set("days", "90");
      const [first, concurrent] = await Promise.all([fetch(capacity), fetch(capacity)]);
      const reused = await fetch(capacity);
      console.log(JSON.stringify({
        statuses: [put.status, noToken.status, first.status, concurrent.status, reused.status],
        policy: first.headers.get("cache-control"),
        first: await first.json(), concurrent: await concurrent.json(), reused: await reused.json(),
      }));
    `,
    );
    expect(stdout).not.toContain(PROMPT);
    expect(stdout).not.toContain(SECRET);
    expect(stdout).not.toContain(w.home);
    expect(stderr).toContain("left out (dispatchCost)");
    expect(stderr).toContain("left out (workerTelemetry)");
    expect(stderr).toContain("left out: 3 more not shown");
    expect(stderr).not.toContain(SECRET);
    expect(stderr).not.toContain(PROMPT);
    const body = JSON.parse(stdout);
    expect(body.statuses).toEqual([405, 403, 200, 200, 200]);
    expect(body.policy).toBe("no-store");
    expect(body.first).toMatchObject({
      ok: true,
      value: {
        schema: "capacity-snapshot/v1",
        window: { days: 7 },
        dispatchCost: { costMicros: 9_200, pricedRuns: 3 },
        workers: {
          telemetry: "read",
          total: {
            briefs: 1,
            tokens: {
              input: 123,
              cacheWrite: null,
              cacheRead: 0,
              output: null,
            },
            costMicros: 10_000,
            pricedBriefs: 1,
          },
          roles: [{ role: "review", briefs: 1 }],
          models: [{ model: "gpt-6.2-sol", briefs: 1 }],
        },
      },
    });
    expect(body.first.value.stages).toContainEqual(
      expect.objectContaining({ stage: "pickup", launches: 1, sessions: 1 }),
    );
    expect(
      body.first.value.stages.map((s: { stage: string }) => s.stage),
    ).not.toContain("interactive");
    expect(body.concurrent).toEqual(body.first);
    expect(body.reused).toEqual(body.first);
    expect(readdirSync(w.root).sort()).toEqual(initialState);
    expect(readFileSync(db)).toEqual(initialDb);
    expect(readFileSync(telemetry)).toEqual(initialTelemetry);
  },
  40_000,
);

it("keeps private input details out of capacity errors", async () => {
  const w = world();
  closeStateDb(w.root);
  writeFileSync(join(w.home, ".jig", "dispatch.yaml"), `accounts: [${SECRET}`);
  const { stdout, stderr } = await probe(w, READ_CAPACITY);
  expect(stdout).not.toContain(SECRET);
  expect(stdout).not.toContain(w.home);
  expect(stderr).toContain("dispatch.yaml is not YAML");
  expect(stderr).not.toContain(SECRET);
  expect(JSON.parse(stdout)).toMatchObject({
    status: 503,
    answer: { ok: false, failure: { code: "capacity-unreadable" } },
  });
});

it("keeps the dispatch spend unknown when no launch has a recorded price", async () => {
  const w = world();
  closeStateDb(w.root);
  const { stdout } = await probe(w, READ_CAPACITY);
  expect(JSON.parse(stdout)).toMatchObject({
    status: 200,
    answer: {
      ok: true,
      value: { dispatchCost: { costMicros: null, pricedRuns: 0 } },
    },
  });
});

it("serves reports from state written before the pass usage table", async () => {
  const w = world();
  closeStateDb(w.root);
  const root = join(w.home, "legacy-dispatch");
  const path = statePath(root);
  const beforePassUsage = MIGRATIONS.findIndex(
    ({ sql }) => sql === PASS_USAGE_SQL,
  );
  expect(beforePassUsage).toBeGreaterThan(0);
  const opened = openDatabase({
    path,
    migrations: MIGRATIONS.slice(0, beforePassUsage),
  });
  if (!opened.ok) throw new Error(opened.failure.reason);
  closeDatabase(path);
  const { stdout } = await probe({ ...w, root }, READ_CAPACITY);
  const body = JSON.parse(stdout);
  expect(body).toMatchObject({ status: 200, answer: { ok: true } });
  expect(body.answer.value).not.toHaveProperty("dispatchCost");
});

it("uses recorded pass tokens where a launch has no readable transcript", async () => {
  const w = world();
  record(w, { id: "recorded-only", action: "takeover" });
  record(w, { id: "complete-recorded", action: "steward" });
  record(w, {
    id: "shared-session",
    action: "steward",
    createdAt: isoFromMs(NOW - HOUR),
    sessionId: S_CODEX,
  });
  savePrice(w, "recorded-only", "takeover", null, "partial");
  savePrice(w, "complete-recorded", "steward", null);
  savePrice(w, "shared-session", "steward", null);
  savePrice(w, "pickup-1", "pickup", null);
  const db = stateDb(w.root);
  db.query(`UPDATE pass_usage SET model = ?, input_tokens = 30,
    cache_write_tokens = 7, output_tokens = ? WHERE launch = 'recorded-only'`).run(
    "gpt-6.2-sol",
    SECRET,
  );
  db.query(`UPDATE pass_usage SET model = ?, input_tokens = 2,
    cache_write_tokens = 3, cache_read_tokens = 7, output_tokens = 11
    WHERE launch = 'complete-recorded'`).run(SECRET);
  db.query(`UPDATE pass_usage SET model = 'gpt-6.2-sol', input_tokens = 100000
    WHERE launch IN ('shared-session', 'pickup-1')`).run();

  const cli = collect(w);
  if (!cli.ok) throw new Error(cli.failure.reason);
  expect(
    cli.value.stages.find(({ stage }) => stage === "takeover")?.models,
  ).toEqual([]);
  closeStateDb(w.root);

  const { stdout } = await probe(w, READ_CAPACITY);
  expect(stdout).not.toContain(SECRET);
  const report = JSON.parse(stdout);
  expect(report.status).toBe(200);
  expect(report.answer.value.stages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        stage: "takeover",
        launches: 1,
        sessions: 0,
        launchesWithoutUsage: 1,
        models: [
          expect.objectContaining({
            model: "gpt-6.2-sol",
            tokens: {
              uncached: 30,
              cacheWrite: 7,
              cacheRead: 0,
              output: 0,
              reasoning: 0,
            },
          }),
        ],
      }),
      expect.objectContaining({
        stage: "steward",
        launches: 2,
        sessions: 0,
        launchesWithoutUsage: 1,
        models: [expect.objectContaining({ model: "unrecognised" })],
        tokens: {
          uncached: 2,
          cacheWrite: 3,
          cacheRead: 7,
          output: 11,
          reasoning: 0,
        },
      }),
      expect.objectContaining({
        stage: "pickup",
        launches: 1,
        sessions: 1,
        launchesWithoutUsage: 0,
        tokens: {
          uncached: 110,
          cacheWrite: 1_000,
          cacheRead: 9_000,
          output: 205,
          reasoning: 100,
        },
      }),
    ]),
  );
});

it("logs the database error when pass usage did not read and still serves the report", async () => {
  const w = world();
  stateDb(w.root).exec("ALTER TABLE pass_usage DROP COLUMN cost_micros");
  closeStateDb(w.root);
  const { stdout, stderr } = await probe(w, READ_CAPACITY);
  const body = JSON.parse(stdout);
  expect(body).toMatchObject({ status: 200, answer: { ok: true } });
  expect(body.answer.value).not.toHaveProperty("dispatchCost");
  expect(stdout).not.toContain("cost_micros");
  expect(stderr).toContain("SQLITE_ERROR");
  expect(stderr).toContain("the pass usage did not read");
});

it.skipIf(process.platform === "win32")(
  "answers capacity over the private socket using the existing GET-only boundary",
  async () => {
    const w = world();
    closeStateDb(w.root);
    const socket = join(w.home, "dashboard.sock");
    let reads = 0;
    const dashboard = serveDashboard({
      listen: LISTEN,
      port: 0,
      root: w.root,
      token: TOKEN,
      socket,
      readCapacity: () => {
        reads++;
        return { ok: false, failure: { code: "fixture", reason: "fixture" } };
      },
    });
    try {
      const request = (method: string) =>
        fetch("http://dashboard/capacity", { unix: socket, method });
      expect((await request("POST")).status).toBe(405);
      expect(reads).toBe(0);
      const reply = await request("GET");
      expect(reply.status).toBe(503);
      expect(await reply.json()).toMatchObject({
        failure: { code: "fixture" },
      });
      expect(reads).toBe(1);
    } finally {
      dashboard.stop();
    }
  },
);

it("reports local capacity unavailable while serving a hub or database snapshot", async () => {
  const w = world();
  closeStateDb(w.root);
  for (const source of [
    { hub: { socket: join(w.home, "not-a-hub.sock") } },
    { snapshot: true },
    {
      source: {
        state: () => failed("viewer-refused", "no viewer"),
        rows: () => failed("viewer-refused", "no viewer"),
        scoreboard: () => failed("viewer-refused", "no viewer"),
        health: () => failed("viewer-refused", "no viewer"),
        receipt: () => failed("viewer-refused", "no viewer"),
        readPr: () => Promise.resolve(null),
      },
    },
  ]) {
    // A supplied reader is not viewer-scoped, so it must not override a hub,
    // snapshot or supplied source's isolation: the dashboard still answers
    // `capacity-unavailable`.
    let reads = 0;
    const dashboard = serveDashboard({
      listen: LISTEN,
      port: 0,
      root: w.root,
      token: TOKEN,
      ...source,
      readCapacity: () => {
        reads++;
        return { ok: false, failure: { code: "fixture", reason: "fixture" } };
      },
    });
    try {
      const response = await fetch(capacityUrl(dashboard.url));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        ok: false,
        failure: { code: "capacity-unavailable" },
      });
      expect(reads).toBe(0);
    } finally {
      dashboard.stop();
    }
  }
});

describe("the hourly concurrency series a read passes through", () => {
  const window = { sinceMs: NOW - DAY, untilMs: NOW };
  const snapshot = buildCapacitySnapshot({
    window,
    nowMs: NOW,
    accounts: [],
    launches: [],
    ticks: [],
    startup: new Map(),
    walls: new Map(),
    sessions: [],
    reviews: [],
    reviewSources: [],
    unread: { receipts: 0, launchRecords: 0, startupRows: 0, sessionFiles: 0 },
  });
  const series = (
    buckets: unknown,
    stepMinutes = 60,
    complete: unknown = true,
  ) => ({
    stepMinutes,
    buckets,
    complete,
  });

  it("passes a bounded series of whole hours through", () => {
    const hours = series([
      { at: isoFromMs(NOW - 2 * HOUR), launches: 2 },
      { at: isoFromMs(NOW - HOUR), launches: 0 },
    ]);
    const answer = capacityAnswer({ snapshot, concurrencyHours: hours });
    expect(answer.ok).toBe(true);
    expect(answer.ok && answer.value).toMatchObject({
      concurrencyHours: hours,
    });
  });

  it("refuses a series that is not one bucket an hour at most, with a count that is a count", () => {
    const tooMany = Array.from(
      { length: MAX_CONCURRENCY_BUCKETS + 1 },
      (_, i) => ({ at: isoFromMs(NOW - (i + 1) * HOUR), launches: 1 }),
    );
    const refused: unknown[] = [
      series([], 0),
      series([], -1),
      series([], 1.5),
      // A series with no bucket draws no observation at all.
      series([]),
      series([{ at: "yesterday", launches: 1 }]),
      series([{ at: "2026-11-30T12:00:00+01:00", launches: 1 }]),
      // A date the calendar does not have passes the shape and names no moment.
      series([{ at: "2026-02-30T00:00:00.000Z", launches: 1 }]),
      // Buckets out of order, or not one declared step apart, draw a timeline
      // the read never took.
      series([
        { at: isoFromMs(NOW - HOUR), launches: 1 },
        { at: isoFromMs(NOW - 2 * HOUR), launches: 1 },
      ]),
      series(
        [
          { at: isoFromMs(NOW - 2 * HOUR), launches: 1 },
          { at: isoFromMs(NOW - HOUR), launches: 1 },
        ],
        120,
      ),
      series([
        { at: isoFromMs(NOW - 2 * HOUR), launches: 1 },
        { at: isoFromMs(NOW - 2 * HOUR), launches: 1 },
      ]),
      series([{ at: isoFromMs(NOW - HOUR), launches: -1 }]),
      series([{ at: isoFromMs(NOW - HOUR), launches: 1.5 }]),
      series([{ at: isoFromMs(NOW - HOUR), launches: "1" }]),
      series(tooMany),
      series("none"),
      // Whether launches were left out is stated, never guessed.
      {
        stepMinutes: 60,
        buckets: [{ at: isoFromMs(NOW - HOUR), launches: 1 }],
      },
      series([{ at: isoFromMs(NOW - HOUR), launches: 1 }], 60, "yes"),
    ];
    for (const concurrencyHours of refused)
      expect({
        answer: capacityAnswer({ snapshot, concurrencyHours }),
      }).toMatchObject({
        answer: { ok: false, failure: { code: "capacity-unreadable" } },
      });
  });
});
