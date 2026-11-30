/**
 * The local loop, `jig dispatch local --apply`: it reads this host alone,
 * writes the local view the dashboard shows beside the tick's line, and
 * wakes a repository's tick once for what a tick would act on (a run whose
 * processes are gone with no end recorded, a session that ended while its
 * launch record is open, a launch held for load the gauges would now let
 * start), naming `local` as the tick's starter. It calls nothing outside
 * the host and writes no launch record, receipt or ledger row, and a tick
 * under the act lock reads the gauges itself whatever the view says.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dump } from "js-yaml";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { captureIdentity } from "../../shared/liveness.ts";
import { currentIso } from "../../shared/time.ts";
import type { LocalView, StateAnswer } from "../lib/dashboard-contract.ts";
import type { TickReceipt } from "../receipts.ts";
import { assignedIssue, SLUG, type World, world } from "./fixtures.ts";
import {
  account,
  claimed,
  dispatchState,
  earlierRecord,
  machineFile,
} from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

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

let current: World | null = null;
const children: Array<ReturnType<typeof Bun.spawn>> = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  current?.close();
  current = null;
});

function fresh(): World {
  const w = world();
  current = w;
  return w;
}

/** The host the gauges read: 16 GiB with `left` bytes available above the floor, idle otherwise. */
function host(w: World, left: number): Record<string, string> {
  const path = join(w.root, `load-reading-${left}.json`);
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
  return { JIG_DISPATCH_LOAD_READING: path };
}

/** The command the wake waiter runs in place of a tick: it writes what started it and its arguments to `woken.log`. */
function wakeCommand(w: World): Record<string, string> {
  const script = join(w.root, "woken.ts");
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(w.root, "woken.log"))}, \`\${process.env.JIG_STARTED_BY} \${process.argv.slice(2).join(" ")}\\n\`);
`,
  );
  return { JIG_WAKE_COMMAND: JSON.stringify([process.execPath, script]) };
}

/** The ticks the loop woke: one line each, its starter and its arguments. */
function woken(w: World): string[] {
  const path = join(w.root, "woken.log");
  return existsSync(path)
    ? readFileSync(path, "utf8").split("\n").filter(Boolean)
    : [];
}

async function local(
  w: World,
  extra: Record<string, string> = {},
  args = ["--apply"],
): Promise<LocalView> {
  const r = await w.dispatch(["local", ...args, "--json"], undefined, {
    ...wakeCommand(w),
    ...extra,
  });
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as LocalView;
}

/** A process that runs until the test kills it, as a recorded run's wrapper. */
async function liveProcess(): Promise<{
  child: ReturnType<typeof Bun.spawn>;
  claim: Parameters<typeof claimed>[2];
}> {
  const child = Bun.spawn(["sleep", "120"], { stdout: "ignore" });
  children.push(child);
  const identity = await captureIdentity(child.pid);
  if (!identity.ok) throw new Error(identity.failure.reason);
  return { child, claim: { ...identity.value, claimedAt: currentIso() } };
}

/** The rows of `table` in the dispatcher's state database. */
function rows(w: World, table: string): number {
  const db = new Database(join(dispatchState(w), "state.sqlite"), {
    readonly: true,
  });
  try {
    return (
      db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }
    ).n;
  } finally {
    db.close();
  }
}

/** The outbound cost ledger's rows: every call a transport records. */
function ledgerRows(w: World): number {
  const path = join(
    w.home,
    ".local",
    "state",
    "jig",
    "tracker",
    "budget.sqlite",
  );
  if (!existsSync(path)) return 0;
  const db = new Database(path, { readonly: true });
  try {
    const table = db
      .query("SELECT 1 FROM sqlite_master WHERE name = 'outbound_cost'")
      .get();
    return table === null
      ? 0
      : (
          db.query("SELECT count(*) AS n FROM outbound_cost").get() as {
            n: number;
          }
        ).n;
  } finally {
    db.close();
  }
}

describe("the local loop's view and wakes", () => {
  it("shows a killed run as gone at its next run and wakes its repository once", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")]);
    const id = "20261130T100000Z-aaaaaaaa";
    earlierRecord(w, { id, account: "a", createdAt: currentIso() });
    const { child, claim } = await liveProcess();
    claimed(w, id, claim);

    const before = await local(w);
    expect(before.runs).toMatchObject([
      { id, target: "PR #7", processes: "alive" },
    ]);
    expect(before.wakes).toEqual([]);

    child.kill();
    await child.exited;
    const killedAt = currentIso();
    const after = await local(w);
    expect(after.runs).toMatchObject([{ id, processes: "gone" }]);
    expect(Date.parse(after.runs[0]?.readAt ?? "")).toBeGreaterThanOrEqual(
      Date.parse(killedAt),
    );
    expect(after.wakes).toMatchObject([{ repo: w.repo, outcome: "woken" }]);
    expect(after.woke).toHaveProperty(`run:${id}`);
    expect(woken(w)).toEqual([`local dispatch --apply --repo ${w.repo}`]);

    const again = await local(w);
    expect(again.runs).toMatchObject([{ id, processes: "gone" }]);
    expect(again.wakes).toEqual([]);
    expect(woken(w)).toHaveLength(1);
  });

  it("wakes the repository of a session that ended while its launch record stays open", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["pickup"]);
    const id = "20261130T100000Z-bbbbbbbb";
    earlierRecord(w, {
      id,
      account: "a",
      action: "pickup",
      pr: null,
      item: "#12",
      agentId: "pane-0-0",
      createdAt: currentIso(),
    });
    const { claim } = await liveProcess();
    claimed(w, id, claim);
    w.setWorkspaces([
      { branch: "feature/12-item", agents: [{ state: "working" }] },
    ]);
    const working = await local(w);
    expect(working.sessions).toMatchObject([
      {
        repo: w.repo,
        agents: [{ agent: "pane-0-0", state: "working" }],
      },
    ]);
    expect(working.wakes).toEqual([]);

    w.setWorkspaces([
      { branch: "feature/12-item", agents: [{ state: "done" }] },
    ]);
    const ended = await local(w);
    expect(ended.runs).toMatchObject([{ id, processes: "alive" }]);
    expect(ended.wakes).toMatchObject([
      {
        repo: w.repo,
        why: expect.stringContaining("session ended (done)"),
        outcome: "woken",
      },
    ]);
    expect(woken(w)).toEqual([`local dispatch --apply --repo ${w.repo}`]);
  });

  it("wakes, when a gauge is back under its line, only the repository with a launch waiting on it", async () => {
    const w = fresh();
    w.setConfig(CONFIG);
    w.setIssues([assignedIssue(12, "factory-bot", [])]);
    w.setAssigner(12, "maintainer", "WRITE");
    withOrigin(w);
    w.setWorkspaces([]);
    const accounts = [{ ...account(w, "a", "a@example.com"), max: 4 }];
    machineFile(w, accounts, { load: { enforce: true } }, ["pickup"]);
    // 1 GiB above the floor holds the pickup on memory under enforcement.
    const tick = await w.dispatch(
      ["--apply", "--json"],
      undefined,
      host(w, 1 * GIB),
    );
    expectSpawnExit(tick, 0);
    expect((JSON.parse(tick.stdout) as TickReceipt).load?.holds).toMatchObject([
      { target: "#12", gauge: "memory", held: true },
    ]);

    // A second repository, with nothing waiting on the host's load.
    const other = `${w.repo}-other`;
    mkdirSync(other, { recursive: true });
    machineFile(
      w,
      accounts,
      {
        load: { enforce: true },
        repositories: [
          { path: w.repo, stages: ["pickup"] },
          { path: other, stages: ["pickup"] },
        ],
      },
      ["pickup"],
    );
    const full = await local(w, host(w, 1 * GIB));
    expect(full.wakes).toEqual([]);
    expect(woken(w)).toEqual([]);

    const roomy = await local(w, host(w, 12 * GIB));
    expect(roomy.wakes).toMatchObject([
      {
        repo: w.repo,
        why: expect.stringContaining("#12 waits on the memory gauge"),
        outcome: "woken",
      },
    ]);
    expect(woken(w)).toEqual([`local dispatch --apply --repo ${w.repo}`]);
    // The tick it woke has not held it again since: no second wake.
    await local(w, host(w, 12 * GIB));
    expect(woken(w)).toHaveLength(1);
  });

  it("without --apply reports what it would wake and writes nothing", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")]);
    const id = "20261130T100000Z-cccccccc";
    earlierRecord(w, { id, account: "a", createdAt: currentIso() });
    const { child, claim } = await liveProcess();
    claimed(w, id, claim);
    child.kill();
    await child.exited;
    const view = await local(w, {}, []);
    expect(view.wakes).toMatchObject([{ repo: w.repo, outcome: "would wake" }]);
    expect(woken(w)).toEqual([]);
    expect(rows(w, "local_view")).toBe(0);
  });
});

describe("the local loop while it waits", () => {
  it("keeps writing the view every interval until the tick it woke ends", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")]);
    const id = "20261130T100000Z-eeeeeeee";
    earlierRecord(w, { id, account: "a", createdAt: currentIso() });
    const { child, claim } = await liveProcess();
    claimed(w, id, claim);
    child.kill();
    await child.exited;
    const dir = resolve(import.meta.dir, "..");
    // A short interval, which the machine file would refuse, and a wake that returns only once a later view is written.
    const source = `
const { localMain } = await import(${JSON.stringify(join(dir, "local-command.ts"))});
const { readMachineConfig } = await import(${JSON.stringify(join(dir, "lib", "machine-config.ts"))});
const { readLocalView } = await import(${JSON.stringify(join(dir, "lib", "local-view-store.ts"))});
const read = readMachineConfig();
if (!read.ok || read.value === null) throw new Error("no machine file");
const machine = { ...read.value, localLoop: { enabled: true, intervalMs: 50 } };
const runtime = { name: "stub", interactiveBinding: { ok: true }, sessions: async () => ({ ok: true, source: "stub", workspaces: [] }) };
let refreshes = 0;
const wake = async () => {
  const first = readLocalView();
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await Bun.sleep(20);
    const now = readLocalView();
    if (now.ok && first.ok && now.value?.readAt !== first.value?.readAt) {
      refreshes += 1;
      if (now.value?.wakes[0]?.outcome === "asked") return { ok: true, value: "woken" };
    }
  }
  return { ok: false, failure: { code: "failed", reason: "no later view was written" } };
};
const code = await localMain({ apply: true, json: true }, machine, { runtime, wake });
console.error(JSON.stringify({ refreshes }));
process.exit(code);
`;
    const r = Bun.spawnSync([process.execPath, "-e", source], {
      cwd: w.repo,
      env: w.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    expectSpawnExit(r, 0);
    const view = JSON.parse(r.stdout.toString()) as LocalView;
    expect(view.wakes).toMatchObject([{ repo: w.repo, outcome: "woken" }]);
    expect(view.woke).toHaveProperty(`run:${id}`);
  });
});

describe("the local loop's switch and output", () => {
  it("with local_loop: false and --apply reads, writes and wakes nothing, and says so in one line", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")], { local_loop: false });
    const id = "20261130T100000Z-ffffffff";
    earlierRecord(w, { id, account: "a", createdAt: currentIso() });
    const { child, claim } = await liveProcess();
    claimed(w, id, claim);
    child.kill();
    await child.exited;
    const r = await w.dispatch(["local", "--apply"], undefined, wakeCommand(w));
    expectSpawnExit(r, 0);
    expect(r.stdout.trim().split("\n")).toEqual([
      `the local loop is off: local_loop is false in ${join(w.home, ".jig", "dispatch.yaml")}`,
    ]);
    expect(rows(w, "local_view")).toBe(0);
    expect(woken(w)).toEqual([]);
    // A run without --apply still reads and shows the host.
    const shown = await local(w, {}, []);
    expect(shown.runs).toMatchObject([{ id, processes: "gone" }]);
  });

  it("prints nothing from an applying run with nothing to wake, and the wakes when there are some", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")]);
    const quiet = await w.dispatch(
      ["local", "--apply"],
      undefined,
      wakeCommand(w),
    );
    expectSpawnExit(quiet, 0);
    expect(quiet.stdout).toBe("");
    expect(rows(w, "local_view")).toBe(1);
    const id = "20261130T100000Z-abababab";
    earlierRecord(w, { id, account: "a", createdAt: currentIso() });
    const { child, claim } = await liveProcess();
    claimed(w, id, claim);
    child.kill();
    await child.exited;
    const woke = await w.dispatch(
      ["local", "--apply"],
      undefined,
      wakeCommand(w),
    );
    expectSpawnExit(woke, 0);
    expect(woke.stdout).toContain(`wake ${w.repo}:`);
  });
});

describe("the local loop's view while it waits, unwritten", () => {
  it("says a view it could not write while the woken ticks ran, and exits 1", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")]);
    const id = "20261130T100000Z-efefefef";
    earlierRecord(w, { id, account: "a", createdAt: currentIso() });
    const { child, claim } = await liveProcess();
    claimed(w, id, claim);
    child.kill();
    await child.exited;
    const dir = resolve(import.meta.dir, "..");
    const state = join(dispatchState(w), "state.sqlite");
    // The wake takes the table away, then waits out two intervals so the loop tries to write while it waits.
    const source = `
const { Database } = await import("bun:sqlite");
const { localMain } = await import(${JSON.stringify(join(dir, "local-command.ts"))});
const { readMachineConfig } = await import(${JSON.stringify(join(dir, "lib", "machine-config.ts"))});
const read = readMachineConfig();
if (!read.ok || read.value === null) throw new Error("no machine file");
const machine = { ...read.value, localLoop: { enabled: true, intervalMs: 50 } };
const runtime = { name: "stub", interactiveBinding: { ok: true }, sessions: async () => ({ ok: true, source: "stub", workspaces: [] }) };
const wake = async () => {
  const db = new Database(${JSON.stringify(state)});
  db.run("DROP TABLE local_view");
  db.close();
  await Bun.sleep(300);
  return { ok: true, value: "woken" };
};
process.exit(await localMain({ apply: true, json: false }, machine, { runtime, wake }));
`;
    const r = Bun.spawnSync([process.execPath, "-e", source], {
      cwd: w.repo,
      env: w.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    expectSpawnExit(r, 1);
    expect(r.stderr.toString()).toContain(
      "jig dispatch local: the local view was not written while the woken ticks ran: no such table: local_view",
    );
  });
});

describe("the local loop after a wake", () => {
  it("writes the host as read after the woken tick, not as read before it", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")]);
    const id = "20261130T100000Z-cdcdcdcd";
    earlierRecord(w, { id, account: "a", createdAt: currentIso() });
    const { child, claim } = await liveProcess();
    claimed(w, id, claim);
    child.kill();
    await child.exited;
    const dir = resolve(import.meta.dir, "..");
    // The wake stands in for the tick it starts: it records the run's end, as the tick would.
    const source = `
const { localMain } = await import(${JSON.stringify(join(dir, "local-command.ts"))});
const { readMachineConfig } = await import(${JSON.stringify(join(dir, "lib", "machine-config.ts"))});
const { recordExit, readRecord, writeRecord } = await import(${JSON.stringify(join(dir, "lib", "launches.ts"))});
const read = readMachineConfig();
if (!read.ok || read.value === null) throw new Error("no machine file");
const runtime = { name: "stub", interactiveBinding: { ok: true }, sessions: async () => ({ ok: true, source: "stub", workspaces: [] }) };
const wake = async () => {
  const at = new Date().toISOString();
  recordExit(${JSON.stringify(id)}, { at, code: 0, signal: null });
  writeRecord({ ...readRecord(${JSON.stringify(id)}), endedAt: at });
  return { ok: true, value: "woken" };
};
process.exit(await localMain({ apply: true, json: true }, read.value, { runtime, wake }));
`;
    const r = Bun.spawnSync([process.execPath, "-e", source], {
      cwd: w.repo,
      env: w.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    expectSpawnExit(r, 0);
    const printed = JSON.parse(r.stdout.toString()) as LocalView;
    expect(printed.wakes).toMatchObject([{ repo: w.repo, outcome: "woken" }]);
    expect(printed.runs).toEqual([]);
    expect(printed.woke).toEqual({});
    const after = await w.dispatch(["line", "--json"]);
    expectSpawnExit(after, 0);
    const stored = (JSON.parse(after.stdout) as { value: StateAnswer }).value
      .local;
    expect(stored?.runs).toEqual([]);
    expect(stored?.wakes).toMatchObject([{ outcome: "woken" }]);
  });
});

/** Run `sql` on the dispatcher's state database, as a damaged or older one would hold it. */
function damage(w: World, sql: string): void {
  const db = new Database(join(dispatchState(w), "state.sqlite"));
  try {
    db.run(sql);
  } finally {
    db.close();
  }
}

describe("the local loop's failures", () => {
  it("says why the view was not written, apart from a wake that did not record, and exits 1", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")]);
    await local(w);
    damage(w, "DROP TABLE local_view");
    const r = await w.dispatch(["local", "--apply"], undefined, wakeCommand(w));
    expectSpawnExit(r, 1);
    expect(r.stderr).toContain(
      "jig dispatch local: the local view was not written: no such table: local_view",
    );
    expect(r.stderr).not.toContain("did not record");
  });

  it("names a tick line that does not read, which no held launch is woken from", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")]);
    await local(w);
    damage(
      w,
      "INSERT INTO tick_line (id, run_id, line, receipt) VALUES (1, 'r', 'not json', '{}')",
    );
    const view = await local(w, {}, []);
    expect(view.lineUnread).toContain("the newest tick's line is not JSON");
    const r = await w.dispatch(["local"], undefined, wakeCommand(w));
    expectSpawnExit(r, 0);
    expect(r.stdout).toContain(
      "the tick's line did not read, so no launch held for load is woken:",
    );
  });

  it("says when the view the last run wrote does not read, and the dashboard tells it from none", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")]);
    await local(w);
    damage(w, "UPDATE local_view SET view = '{}' WHERE id = 1");
    const answer = await w.dispatch(["line", "--json"]);
    expectSpawnExit(answer, 0);
    const value = (JSON.parse(answer.stdout) as { value: StateAnswer }).value;
    expect(value.local).toBeNull();
    expect(value.localUnread).toContain("not in a form this plugin reads");
    const r = await w.dispatch(["local", "--apply"], undefined, wakeCommand(w));
    expectSpawnExit(r, 0);
    expect(r.stderr).toContain(
      "jig dispatch local: the last run's view does not read, so every condition wakes again:",
    );
  });
});

describe("the local loop stays on this host", () => {
  it("makes no forge or tracker call and writes no launch record, receipt or ledger row", async () => {
    const w = fresh();
    w.setConfig(CONFIG);
    w.setIssues([assignedIssue(12, "factory-bot", [])]);
    w.setWorkspaces([
      { branch: "feature/12-item", agents: [{ state: "working" }] },
    ]);
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["pickup"]);
    const id = "20261130T100000Z-dddddddd";
    earlierRecord(w, {
      id,
      account: "a",
      action: "pickup",
      pr: null,
      item: "#12",
      agentId: "pane-0-0",
      createdAt: currentIso(),
    });
    const { child, claim } = await liveProcess();
    claimed(w, id, claim);
    const forgeLog = join(w.dir, "gh-calls.log");
    const forgeBefore = existsSync(forgeLog)
      ? readFileSync(forgeLog, "utf8")
      : "";
    const tables = ["launches", "log", "failures", "tick_line"];
    const counts = tables.map((t) => rows(w, t));
    const ledgerBefore = ledgerRows(w);

    await local(w, host(w, 12 * GIB));
    child.kill();
    await child.exited;
    const view = await local(w, host(w, 12 * GIB));
    expect(view.wakes.length).toBeGreaterThan(0);

    const forgeAfter = existsSync(forgeLog)
      ? readFileSync(forgeLog, "utf8")
      : "";
    expect(forgeAfter).toBe(forgeBefore);
    expect(w.trackerOps()).toEqual([]);
    expect(tables.map((t) => rows(w, t))).toEqual(counts);
    expect(rows(w, "local_view")).toBe(1);
    expect(existsSync(join(dispatchState(w), "receipts"))).toBe(false);
    expect(ledgerRows(w)).toBe(ledgerBefore);
  });

  it("leaves admission to the tick, which reads the gauges itself whatever the view says", async () => {
    const w = fresh();
    w.setConfig(CONFIG);
    w.setIssues([assignedIssue(12, "factory-bot", [])]);
    w.setAssigner(12, "maintainer", "WRITE");
    withOrigin(w);
    w.setWorkspaces([]);
    machineFile(
      w,
      [{ ...account(w, "a", "a@example.com"), max: 4 }],
      { load: { enforce: true } },
      ["pickup"],
    );
    // The view says the host has room; the tick's own reading has none.
    const roomy = await local(w, host(w, 12 * GIB));
    expect("factor" in roomy.load && roomy.load.factor).toBeLessThan(1);
    const r = await w.dispatch(
      ["--apply", "--json"],
      undefined,
      host(w, 1 * GIB),
    );
    expectSpawnExit(r, 0);
    const receipt = JSON.parse(r.stdout) as TickReceipt;
    expect(receipt.load?.factor).toBeCloseTo(12.6 / 13.6, 3);
    expect(receipt.repos[0]?.launches ?? []).toMatchObject([
      { target: "#12", outcome: "waits" },
    ]);

    // The view says the host is full; the tick's own reading has room.
    const full = await local(w, host(w, 1 * GIB));
    expect("factor" in full.load && full.load.factor).toBeGreaterThan(0.9);
    const next = await w.dispatch(
      ["--apply", "--json"],
      undefined,
      host(w, 12 * GIB),
    );
    expectSpawnExit(next, 0);
    const admitted = JSON.parse(next.stdout) as TickReceipt;
    expect(admitted.repos[0]?.launches ?? []).toMatchObject([
      { target: "#12", outcome: "launched" },
    ]);
  });
});

describe("the dashboard's state answer", () => {
  it("carries the local view beside the line, with when each part was read", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")]);
    const before = await w.dispatch(["line", "--json"]);
    expectSpawnExit(before, 0);
    expect(
      (JSON.parse(before.stdout) as { value: StateAnswer }).value.local,
    ).toBeNull();
    const view = await local(w, host(w, 12 * GIB));
    const after = await w.dispatch(["line", "--json"]);
    expectSpawnExit(after, 0);
    const answer = (JSON.parse(after.stdout) as { value: StateAnswer }).value;
    expect(answer.local).toEqual(view);
    expect(answer.local?.load.readAt).toBe(view.load.readAt);
    expect(answer.local?.intervalMs).toBe(30_000);
  });
});

describe("the machine file's local_loop", () => {
  it("sets the interval the view reports, and refuses one under the minimum", async () => {
    const w = fresh();
    machineFile(w, [account(w, "a", "a@example.com")], {
      local_loop: { interval: "45s" },
    });
    expect((await local(w)).intervalMs).toBe(45_000);
    writeFileSync(
      join(w.home, ".jig", "dispatch.yaml"),
      dump({
        repositories: [{ path: w.repo, stages: ["rearm"] }],
        accounts: [],
        local_loop: { interval: "5s" },
      }),
    );
    const refused = await w.dispatch(["local", "--json"]);
    expectSpawnExit(refused, 2);
    expect(refused.stderr).toContain(
      "local_loop.interval must be at least 10s",
    );
  });
});
