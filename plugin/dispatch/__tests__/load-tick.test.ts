/**
 * dispatch --apply with the host's load: every tick reads the gauges under
 * the act lock and reports them, the load factor and the gauge that binds
 * on its receipt and the line. Without `load.enforce` a launch a gauge
 * refuses still starts and is reported as one the load factor would hold;
 * with it, the launch waits, and a pickup keeps room for a drive.
 */
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { lockEnv } from "../lib/runtime/orca-launch.ts";
import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { thisHost } from "../../shared/liveness.ts";
import type { LineSnapshot } from "../lib/dashboard-contract.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  assignedIssue,
  ledgerComment,
  openPr,
  SLUG,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import {
  account,
  claimed,
  earlierRecord,
  machineFile,
} from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";
import {
  claimState,
  UNCONFIRMED_CLEANUP,
  uncertainCleanupState,
} from "../lib/launch-supervision.ts";
import type { ReadRecord } from "../lib/launches.ts";
import { loadState } from "../lib/load.ts";
import { LOAD_DEFAULTS } from "../lib/load-config.ts";
import type { LoadReading } from "../lib/load-read.ts";
import { outstandingReservations, withHostOverride } from "../lib/tick-load.ts";
import { readValidationLoad } from "../lib/validation-load.ts";

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  identity: factory-bot
`;
const GIB = 1024 ** 3;
const TOTAL = 16 * GIB;
/** The 15% of memory the default line keeps free. */
const FLOOR = TOTAL * 0.15;
const BRANCH = "feature/7-parked";

let current: World | null = null;
afterEach(() => {
  if (current !== null) writeFileSync(join(current.dir, "claude-exit"), "");
  current?.close();
  current = null;
});

/** The host the tick reads: 16 GiB with `left` bytes available above the floor, idle otherwise. */
function host(w: World, left: number): Record<string, string> {
  const path = join(w.root, "load-reading.json");
  writeFileSync(
    path,
    JSON.stringify({
      load1: 1,
      cores: 8,
      totalBytes: TOTAL,
      availableBytes: FLOOR + left,
      diskFreeBytes: 500 * GIB,
      diskTotalBytes: 1000 * GIB,
      lockHolders: 0,
      lockWaiters: 0,
    }),
  );
  return { JIG_DISPATCH_LOAD_READING: path, LOCK_ROOT: w.root };
}

function git(w: World, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], {
    env: w.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0, `git ${args.join(" ")}`);
}

/** Issue #12 assigned to the factory identity, and with `rearm` PR #7 stopped and re-armable. */
function fixture(stages: string[], load: Record<string, unknown> = {}): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  w.setIssues([assignedIssue(12, "factory-bot", [])]);
  w.setAssigner(12, "maintainer", "WRITE");
  withOrigin(w);
  machineFile(
    w,
    [{ ...account(w, "a", "a@example.com"), max: 4 }],
    Object.keys(load).length === 0 ? {} : { load },
    stages,
  );
  if (stages.includes("rearm")) {
    w.setPrs("open", [openPr(7, BRANCH)]);
    w.setComments(7, [ledgerComment(701, stoppedLedger(7, 16))]);
    git(w, "-C", w.repo, "branch", BRANCH, "main");
    git(w, "-C", w.repo, "push", "-q", "origin", BRANCH);
  }
  w.setWorkspaces([]);
  return w;
}

async function tick(
  w: World,
  extra: Record<string, string>,
): Promise<TickReceipt> {
  const r = await w.dispatch(["--apply", "--json"], undefined, extra);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

const launches = (r: TickReceipt) => r.repos[0]?.launches ?? [];

function windowsReading(): LoadReading {
  return {
    host: { load1: null, cores: 8, availableBytes: TOTAL },
    totalBytes: TOTAL,
    platform: "win32",
    disk: { freeBytes: 500 * GIB, totalBytes: 1000 * GIB, path: "/ws" },
    lock: { holders: 0, waiters: 0 },
    forge: { remaining: 4000, limit: 5000 },
    sessions: null,
  };
}

describe("jig dispatch reads the host's load each tick", () => {
  it("keeps the dispatcher's host-reading override beside a filtered launch environment", () => {
    const own = { JIG_DISPATCH_LOAD_READING: "/fixture.json", LOCK_ROOT: "/a" };
    expect(withHostOverride({ LOCK_TIMEOUT: "7" }, own)).toEqual({
      LOCK_TIMEOUT: "7",
      JIG_DISPATCH_LOAD_READING: "/fixture.json",
    });
    const bare = { LOCK_TIMEOUT: "7" };
    expect(withHostOverride(bare, {})).toBe(bare);
  });

  it("gives an Orca launch every lock setting, resolved, so the terminal's own cannot replace them", () => {
    expect(lockEnv({})).toEqual([
      "LOCK_TIMEOUT=",
      `LOCK_ROOT=${resolve(tmpdir())}`,
      "LOCK_NAME=heavy",
    ]);
    expect(
      lockEnv({ LOCK_TIMEOUT: "", LOCK_ROOT: "locks", LOCK_NAME: "n" }),
    ).toEqual([
      "LOCK_TIMEOUT=",
      `LOCK_ROOT=${resolve("locks")}`,
      "LOCK_NAME=n",
    ]);
    expect(lockEnv({ TMPDIR: "/t", LOCK_TIMEOUT: "60" })).toContain(
      "LOCK_ROOT=/t",
    );
  });

  it("retains a pending Windows launch reservation until a process can represent it", () => {
    const reading = windowsReading();
    const load = loadState(
      LOAD_DEFAULTS,
      reading,
      { held: 1, capacity: 4 },
      new Map(),
    );
    const records = [
      {
        record: { action: "rearm", workspace: { id: "ws", path: "/ws" } },
        state: { kind: "pending" },
      },
    ] as ReadRecord[];
    expect(outstandingReservations(records, reading, load)).toBe(1.5 * GIB);
  });

  it("reserves the unrepresented memory of pending, live and unjudged launches", () => {
    const reading: LoadReading = {
      ...windowsReading(),
      platform: "linux",
      sessions: new Map([
        ["/alive", 0.5 * GIB],
        ["/unknown", GIB],
      ]),
    };
    const load = loadState(
      LOAD_DEFAULTS,
      reading,
      { held: 3, capacity: 4 },
      new Map(),
    );
    const process = {
      ...thisHost(),
      pid: 123,
      start: "1",
      claimedAt: "2026-10-30T20:00:00.000Z",
    };
    const cases: Array<[string, ReadRecord["state"], number]> = [
      ["/pending", { kind: "pending" }, 1.5],
      ["/alive", { kind: "alive", process }, 1],
      [
        "/unknown",
        {
          kind: "unknown",
          reason: UNCONFIRMED_CLEANUP,
          process,
          liveProcess: process,
        },
        0.5,
      ],
      ["/unread", claimState(process, null, thisHost()), 1.5],
      [
        "/handoff",
        claimState(
          {
            ...process,
            supervision: { supervisor: null, child: null },
          },
          [],
          thisHost(),
        ),
        1.5,
      ],
    ];
    for (const [path, state, expectedGiB] of cases) {
      const records = [
        {
          record: { action: "rearm", workspace: { id: path, path } },
          state,
        },
      ] as ReadRecord[];
      expect(outstandingReservations(records, reading, load)).toBe(
        expectedGiB * GIB,
      );
    }
  });

  it("keeps memory reserved for uncertain cleanup if a recorded process cannot be judged", () => {
    const reading = {
      ...windowsReading(),
      platform: "linux",
      sessions: new Map(),
    } satisfies LoadReading;
    const load = loadState(
      LOAD_DEFAULTS,
      reading,
      { held: 1, capacity: 4 },
      new Map(),
    );
    const here = thisHost();
    const process = {
      ...here,
      pid: 123,
      start: "1",
      claimedAt: "2026-10-30T20:00:00.000Z",
    };
    const state = uncertainCleanupState(
      {
        ...process,
        supervision: { supervisor: process, child: null, uncertain: true },
      },
      [],
      here,
    );
    expect(state).toMatchObject({ kind: "unknown", unjudged: true });
    const records = [
      {
        record: { action: "rearm", workspace: { id: "ws", path: "/ws" } },
        state,
      },
    ] as ReadRecord[];
    expect(outstandingReservations(records, reading, load)).toBe(1.5 * GIB);
  });

  it("keeps memory reserved when uncertain cleanup outlives recorded processes", () => {
    const reading = {
      ...windowsReading(),
      platform: "linux",
      sessions: new Map(),
    } satisfies LoadReading;
    const load = loadState(
      LOAD_DEFAULTS,
      reading,
      { held: 1, capacity: 4 },
      new Map(),
    );
    const here = thisHost();
    const process = {
      ...here,
      pid: 123,
      start: "1",
      claimedAt: "2026-10-30T20:00:00.000Z",
    };
    const state = uncertainCleanupState(
      {
        ...process,
        supervision: { supervisor: process, child: process, uncertain: true },
      },
      [],
      here,
    );
    expect(state).toMatchObject({
      kind: "unknown",
      unjudged: true,
      recordedProcessesGone: true,
    });
    const records = [
      {
        record: { action: "rearm", workspace: { id: "ws", path: "/ws" } },
        state,
      },
    ] as ReadRecord[];
    expect(outstandingReservations(records, reading, load)).toBe(1.5 * GIB);
  });

  it("keeps memory reserved when a wrapper ends before publishing cleanup", () => {
    const reading = {
      ...windowsReading(),
      platform: "linux",
      sessions: new Map(),
    } satisfies LoadReading;
    const load = loadState(
      LOAD_DEFAULTS,
      reading,
      { held: 1, capacity: 4 },
      new Map(),
    );
    const process = {
      ...thisHost(),
      pid: 123,
      start: "1",
      claimedAt: "2026-10-30T20:00:00.000Z",
    };
    const state = claimState(
      {
        ...process,
        supervision: { supervisor: process, child: process },
      },
      [],
      thisHost(),
    );
    expect(state).toMatchObject({
      kind: "unknown",
      reason: UNCONFIRMED_CLEANUP,
      unjudged: true,
    });
    const records = [
      {
        record: { action: "rearm", workspace: { id: "ws", path: "/ws" } },
        state,
      },
    ] as ReadRecord[];
    expect(outstandingReservations(records, reading, load)).toBe(1.5 * GIB);
  });

  it("carries each gauge, the load factor and the gauge that binds on the receipt and the line", async () => {
    const w = fixture(["pickup"]);
    // 1 GiB above the floor: 12.6 GiB used of 13.6 usable, 93%.
    const receipt = await tick(w, host(w, 1 * GIB));
    expect(receipt.load?.gauges.map((g) => g.gauge)).toEqual([
      "memory",
      "processors",
      "test-lock",
      "validation",
      "disk",
      "forge",
      "accounts",
    ]);
    expect(receipt.load).toMatchObject({ enforce: false, binds: "memory" });
    expect(receipt.load?.factor).toBeCloseTo(12.6 / 13.6, 3);
    const answer = await w.dispatch(["line", "--json"]);
    expectSpawnExit(answer, 0);
    const { line } = (
      JSON.parse(answer.stdout) as { value: { line: LineSnapshot } }
    ).value;
    expect(line.load).toMatchObject({
      binds: "memory",
      factor: receipt.load?.factor,
      holds: receipt.load?.holds,
    });
  });

  it("without enforcement starts the launch a gauge refuses, and reports it as one it would hold", async () => {
    const w = fixture(["pickup"]);
    const receipt = await tick(w, host(w, 1 * GIB));
    expect(launches(receipt)).toMatchObject([
      { action: "pickup", target: "#12", outcome: "launched" },
    ]);
    expect(receipt.load?.holds).toMatchObject([
      {
        repo: SLUG,
        target: "#12",
        kind: "pickup",
        gauge: "memory",
        held: false,
      },
    ]);
  });

  it("attributes a lock run from a workspace subdirectory to its pickup", () => {
    const workspace = join(process.cwd(), "pickup");
    const records = [
      {
        record: {
          action: "pickup",
          createdAt: "2026-11-14T17:00:00.000Z",
          workspace: { id: "pickup", path: workspace },
        },
        state: { kind: "pending" },
      },
    ] as ReadRecord[];
    const reading = readValidationLoad(
      records,
      {
        holders: 1,
        waiters: 1,
        runs: [
          { workspace: join(workspace, "plugin") },
          { workspace: workspace + "-other" },
        ],
      },
      0,
      90 * 60_000,
    );
    expect(reading.demand).toEqual({ atLock: 2, toArrive: 0, arrivals: [] });
  });

  it("admits a pickup on an idle host with enforcement and the default deadlines", async () => {
    const w = fixture(["pickup"], { enforce: true });
    const receipt = await tick(w, host(w, 12 * GIB));
    expect(launches(receipt)).toMatchObject([
      { action: "pickup", target: "#12", outcome: "launched" },
    ]);
    expect(receipt.load?.holds).toEqual([]);
  });

  it("admits a pickup with enforcement when older drive records have no uncertain cleanup", async () => {
    const w = fixture(["pickup"], { enforce: true });
    const dead = { ...thisHost(), pid: 2147483647, start: "1" };
    for (let i = 0; i < 9; i++) {
      const id = `20261030T200000Z-0000000${i}`;
      earlierRecord(w, {
        id,
        account: "retired",
        runtime: "process",
        pr: 20 + i,
        workspace: { id, path: join(w.root, id) },
      });
      claimed(w, id, {
        ...dead,
        claimedAt: "2026-10-30T20:00:00.000Z",
        supervision: {
          supervisor: dead,
          child: dead,
        },
      });
    }
    // Give validation enough slots so memory is the only possible hold here.
    const receipt = await tick(w, {
      ...host(w, 8 * GIB),
      LOCK_STATIC_SLOTS: "1",
      LOCK_SLOTS: "6",
    });
    expect(launches(receipt)).toMatchObject([
      { action: "pickup", target: "#12", outcome: "launched" },
    ]);
    expect(receipt.load?.holds).toEqual([]);
  });

  for (const enforce of [false, true]) {
    it(`admits an idle host without charging a run's execution to lock waiting (enforce=${enforce})`, async () => {
      const w = fixture(["pickup"], { enforce, validation: 0.4 });
      const receipt = await tick(w, {
        ...host(w, 12 * GIB),
        DRIVE_PR_PASS_TIMEOUT: "10800",
      });
      expect(launches(receipt)).toMatchObject([
        {
          action: "pickup",
          target: "#12",
          outcome: "launched",
        },
      ]);
      expect(receipt.load?.holds).toEqual([]);
    });
  }

  it("with enforcement and one drive's headroom left, admits the re-arm and holds the pickup", async () => {
    const w = fixture(["rearm", "pickup"], { enforce: true });
    const receipt = await tick(w, host(w, 1.6 * GIB));
    const byTarget = new Map(launches(receipt).map((l) => [l.target, l]));
    expect(byTarget.get("PR #7")).toMatchObject({
      action: "rearm",
      outcome: "launched",
    });
    expect(byTarget.get("#12")).toMatchObject({
      action: "pickup",
      outcome: "waits",
      detail: expect.stringContaining("the host's load holds it: memory binds"),
    });
    expect(receipt.load?.holds).toMatchObject([
      { target: "#12", kind: "pickup", gauge: "memory", held: true },
    ]);
  });

  it("reports the drive-room forecast that holds a pickup", async () => {
    const w = fixture(["rearm", "pickup"], {
      enforce: true,
      validation: 0.4,
    });
    const receipt = await tick(w, {
      ...host(w, 12 * GIB),
      LOCK_SLOTS: "1",
      LOCK_STATIC_SLOTS: "1",
      LOCK_TIMEOUT: "10800",
    });
    expect(receipt.load?.binds).toBe("validation");
    expect(
      receipt.load?.gauges.find((g) => g.gauge === "validation")?.reads,
    ).toContain("keeps room for a drive");
  });
});
