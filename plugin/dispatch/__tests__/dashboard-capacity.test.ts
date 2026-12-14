import { afterEach, expect, it } from "bun:test";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { isoFromMs } from "../../shared/time.ts";
import { serveDashboard } from "../dashboard.ts";
import { closeStateDb } from "../lib/state.ts";
import {
  DAY,
  HOUR,
  NOW,
  PROMPT,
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

async function probe(w: World, requests: string): Promise<string> {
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
  return stdout;
}

it.each(["idle", "active"])(
  "serves the local capacity report without writing records while the state database is %s",
  async (state) => {
    const w = world();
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
    write(telemetry, [recent, { ...recent, ts: isoFromMs(NOW - 8 * DAY) }]);
    const initialTelemetry = readFileSync(telemetry);
    const stdout = await probe(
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
    const body = JSON.parse(stdout);
    expect(body.statuses).toEqual([405, 403, 200, 200, 200]);
    expect(body.policy).toBe("no-store");
    expect(body.first).toMatchObject({
      ok: true,
      value: {
        schema: "capacity-snapshot/v1",
        window: { days: 7 },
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
  const stdout = await probe(
    w,
    `
    capacity.searchParams.set("token", ${JSON.stringify(TOKEN)});
    const response = await fetch(capacity);
    console.log(JSON.stringify({ status: response.status, answer: await response.json() }));
  `,
  );
  expect(stdout).not.toContain(SECRET);
  expect(stdout).not.toContain(w.home);
  expect(JSON.parse(stdout)).toMatchObject({
    status: 503,
    answer: { ok: false, failure: { code: "capacity-unreadable" } },
  });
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
  ]) {
    const dashboard = serveDashboard({
      listen: LISTEN,
      port: 0,
      root: w.root,
      token: TOKEN,
      ...source,
    });
    try {
      const response = await fetch(capacityUrl(dashboard.url));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        ok: false,
        failure: { code: "capacity-unavailable" },
      });
    } finally {
      dashboard.stop();
    }
  }
});
