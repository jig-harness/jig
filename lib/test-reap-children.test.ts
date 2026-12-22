import { expect, setSystemTime, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProcessRow } from "../plugin/shared/process-table.ts";
import {
  captureProcessTree,
  identityTargetsGone,
  signalIdentityTargets,
} from "../plugin/shared/process-tree.ts";
import { expectSpawnExit } from "./test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "./test-helpers/windows-skip.ts";
import {
  captureDescendants,
  identityOf,
  reapIdentities,
  reapOwnedIdentities,
  recordDescendants,
  reapSurvivingDescendants,
} from "./test-reap-children.ts";

/**
 * Bun spawns its children on Windows inside a job object that ends them when
 * their parent exits, so a grandchild dies with its leader and none is ever
 * orphaned for the reap to find.
 */
const orphanTest = test.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "a Bun child's children end with it on Windows, so no grandchild is orphaned",
  ),
);

function row(pid: number, ppid: number, start = `start-${pid}`): ProcessRow {
  return { pid, ppid, pgid: pid, start, stat: "S", args: `p${pid}` };
}

/** A process table a SIGKILL takes the process out of, as the kernel does. */
function killable(rows: ProcessRow[]) {
  const killed: [number, string][] = [];
  return {
    killed,
    deps: {
      table: async () => rows.map((r) => ({ ...r })),
      kill: (pid: number, signal: NodeJS.Signals) => {
        killed.push([pid, signal]);
        rows.splice(
          rows.findIndex((r) => r.pid === pid),
          1,
        );
      },
    },
  };
}

test("kills every descendant of the process, deepest first, and nothing beside them", async () => {
  const { killed, deps } = killable([
    row(1, 0),
    row(100, 1),
    row(101, 100),
    row(102, 101),
    row(200, 1),
    row(201, 200),
  ]);
  const report = await reapSurvivingDescendants(100, deps);
  expect(report).toEqual({
    signalled: [102, 101],
    unreadable: [],
    survived: [],
  });
  expect(killed).toEqual([
    [102, "SIGKILL"],
    [101, "SIGKILL"],
  ]);
});

test("an unreadable process table reaps nothing and says so", async () => {
  let killed = false;
  expect(
    await reapSurvivingDescendants(100, {
      table: async () => null,
      kill: () => {
        killed = true;
      },
    }),
  ).toBeNull();
  expect(killed).toBe(false);
});

test("a descendant whose identity cannot be read is left alone, with its own descendants, and reported", async () => {
  const { killed, deps } = killable([
    row(100, 1),
    row(101, 100, ""),
    row(102, 101),
    row(103, 100),
  ]);
  const report = await reapSurvivingDescendants(100, deps);
  expect(report).toEqual({
    signalled: [103],
    unreadable: [101, 102],
    survived: [],
  });
  expect(killed.map(([pid]) => pid)).toEqual([103]);
});

test("a captured descendant init adopted is killed with its own descendants; a reused pid is not", async () => {
  const { killed, deps } = killable([
    row(1, 0),
    row(100, 1),
    row(300, 1),
    row(301, 300),
    row(400, 1, "start-reused"),
  ]);
  const report = await reapSurvivingDescendants(100, deps, [
    { pid: 300, start: "start-300" },
    { pid: 400, start: "start-400" },
    { pid: 500, start: "start-500" },
  ]);
  expect(report).toEqual({
    signalled: [301, 300],
    unreadable: [],
    survived: [],
  });
  expect(killed.map(([pid]) => pid)).toEqual([301, 300]);
});

/** A row of process group `pgid`. */
function member(pid: number, ppid: number, pgid: number): ProcessRow {
  return { ...row(pid, ppid), pgid };
}

test("an orphan of the group the process leads is killed, wherever an ancestor adopted it; a pipeline's other commands and other groups are not", async () => {
  // 1 init; 50 a subreaper; 60 the shell; 100 the test process, leading
  // group 100. 400 is the next command of a pipeline 100 leads, and 401 what
  // that command started.
  const { killed, deps } = killable([
    row(1, 0),
    member(50, 1, 50),
    member(60, 50, 60),
    member(100, 60, 100),
    member(101, 100, 100),
    member(300, 50, 100),
    member(301, 300, 100),
    member(302, 50, 302),
    member(400, 60, 100),
    member(401, 400, 100),
    member(500, 1, 100),
  ]);
  const report = await reapSurvivingDescendants(100, deps);
  expect(report).toEqual({
    signalled: [101, 301, 300, 500],
    unreadable: [],
    survived: [],
  });
  expect(killed.map(([pid]) => pid)).toEqual([101, 301, 300, 500]);
});

test("a process that does not lead its group takes no other member of it", async () => {
  const { killed, deps } = killable([
    row(1, 0),
    member(50, 1, 50),
    member(60, 50, 60),
    member(100, 60, 60),
    member(101, 100, 60),
    member(300, 50, 60),
  ]);
  const report = await reapSurvivingDescendants(100, deps);
  expect(report).toEqual({ signalled: [101], unreadable: [], survived: [] });
  expect(killed.map(([pid]) => pid)).toEqual([101]);
});

test("a reap of named identities kills each live one with its descendants, and no process it was not named", async () => {
  const { killed, deps } = killable([
    row(1, 0),
    row(300, 1),
    row(301, 300),
    row(400, 1, "start-reused"),
    row(500, 1),
  ]);
  const report = await reapIdentities(
    [
      { pid: 300, start: "start-300" },
      { pid: 400, start: "start-400" },
    ],
    deps,
  );
  expect(report).toEqual({
    signalled: [301, 300],
    unreadable: [],
    survived: [],
  });
  expect(killed.map(([pid]) => pid)).toEqual([301, 300]);
});

for (const order of [
  [301, 300],
  [300, 301],
]) {
  test(`overlapping named identities are killed deepest first, named in the order ${order.join(", ")}`, async () => {
    const { killed, deps } = killable([
      row(1, 0),
      row(300, 1),
      row(301, 300),
      row(302, 301),
    ]);
    const report = await reapIdentities(
      order.map((pid) => ({ pid, start: `start-${pid}` })),
      deps,
    );
    expect(report).toEqual({
      signalled: [302, 301, 300],
      unreadable: [],
      survived: [],
    });
    expect(killed.map(([pid]) => pid)).toEqual([302, 301, 300]);
  });
}

test("a named identity below an unreadable named ancestor is still killed, with its descendants", async () => {
  const { killed, deps } = killable([
    row(1, 0),
    row(300, 1, ""),
    row(301, 300),
    row(302, 301),
  ]);
  const report = await reapIdentities(
    [
      { pid: 300, start: "start-300" },
      { pid: 301, start: "start-301" },
    ],
    deps,
  );
  expect(report).toEqual({
    signalled: [302, 301],
    unreadable: [300],
    survived: [],
  });
  expect(killed.map(([pid]) => pid)).toEqual([302, 301]);
});

test("an identity is read from a live row; no live row is null, and an unreadable one throws", async () => {
  const table = async () => [
    row(100, 1),
    { ...row(101, 1), stat: "Z" },
    row(102, 1, ""),
  ];
  expect(await identityOf(100, table)).toEqual({
    pid: 100,
    start: "start-100",
  });
  expect(await identityOf(101, table)).toBeNull();
  expect(await identityOf(103, table)).toBeNull();
  await expect(identityOf(102, table)).rejects.toThrow(
    "creation identity of pid 102",
  );
  await expect(identityOf(100, async () => null)).rejects.toThrow(
    "process table could not be read",
  );
});

test("a reap of owned identities fails unless every process is witnessed gone", async () => {
  const { deps } = killable([row(1, 0), row(300, 1), row(301, 300)]);
  expect(
    await reapOwnedIdentities([{ pid: 300, start: "start-300" }], deps),
  ).toEqual({ signalled: [301, 300], unreadable: [], survived: [] });
  await expect(
    reapOwnedIdentities([{ pid: 300, start: "start-300" }], {
      table: async () => null,
    }),
  ).rejects.toThrow("process table could not be read");
  const unreadable = killable([row(1, 0), row(300, 1), row(301, 300, "")]);
  await expect(
    reapOwnedIdentities([{ pid: 300, start: "start-300" }], unreadable.deps),
  ).rejects.toThrow("unreadable [301]");
  const rows = [row(1, 0), row(300, 1)];
  await expect(
    reapOwnedIdentities([{ pid: 300, start: "start-300" }], {
      table: async () => rows,
      kill: () => undefined,
      timeoutMs: 50,
      pause: async () => undefined,
    }),
  ).rejects.toThrow("survived [300]");
});

test("a captured identity whose row has become unreadable is reported, not dropped, and not signalled", async () => {
  const { killed, deps } = killable([
    row(1, 0),
    row(100, 1),
    row(300, 1, ""),
    row(301, 300),
  ]);
  const report = await reapSurvivingDescendants(100, deps, [
    { pid: 300, start: "start-300" },
  ]);
  expect(report).toEqual({
    signalled: [],
    unreadable: [300, 301],
    survived: [],
  });
  expect(killed).toEqual([]);
});

test("every process-table read is bounded by what is left of the deadline, and none starts after it", async () => {
  const start = Temporal.Instant.from("2026-01-01T00:00:00Z").epochMilliseconds;
  let clock = 0;
  const timeouts: (number | undefined)[] = [];
  const rows = [row(100, 1), row(101, 100)];
  setSystemTime(start);
  try {
    const report = await reapSurvivingDescendants(100, {
      table: async (timeoutSec) => {
        timeouts.push(timeoutSec);
        clock += 1_500;
        setSystemTime(start + clock);
        return rows;
      },
      kill: () => undefined,
      timeoutMs: 4_000,
      pause: async () => undefined,
    });
    expect(report?.survived).toEqual([101]);
  } finally {
    setSystemTime();
  }
  expect(clock).toBeLessThanOrEqual(4_000 + 1_500);
  expect(timeouts[0]).toBe(4);
  for (const [i, timeout] of timeouts.entries())
    expect(timeout).toBeLessThanOrEqual(Math.max(0, 4 - i * 1.5));
  for (const timeout of timeouts) expect(timeout).toBeGreaterThan(0);
});

test("a record drops the identities a table shows gone and keeps unreadable ones", async () => {
  const captured = new Map([
    ["200:start-200", { pid: 200, start: "start-200" }],
    ["201:start-201", { pid: 201, start: "start-201" }],
    ["202:start-202", { pid: 202, start: "start-202" }],
    ["203:start-203", { pid: 203, start: "start-203" }],
    ["204:start-204", { pid: 204, start: "start-204" }],
  ]);
  const rows = [
    row(100, 1),
    row(101, 100),
    row(200, 1),
    row(201, 1, "start-reused"),
    { ...row(202, 1), stat: "Z" },
    row(203, 1, ""),
  ];
  expect(await recordDescendants(100, captured, async () => rows)).toBe(true);
  expect([...captured.keys()].sort()).toEqual([
    "101:start-101",
    "200:start-200",
    "203:start-203",
  ]);
  expect(await recordDescendants(100, captured, async () => null)).toBe(false);
  expect(captured.size).toBe(3);
});

test("a target still alive at the deadline is reported, not passed over", async () => {
  const rows = [row(100, 1), row(101, 100)];
  const report = await reapSurvivingDescendants(100, {
    table: async () => rows,
    kill: () => undefined,
    timeoutMs: 50,
    pause: async () => undefined,
  });
  expect(report).toEqual({ signalled: [101], unreadable: [], survived: [101] });
});

test("a killed target left as a zombie counts as gone", async () => {
  const rows = [row(100, 1), row(101, 100)];
  const report = await reapSurvivingDescendants(100, {
    table: async () => rows.map((r) => ({ ...r })),
    kill: (pid) => {
      const target = rows.find((r) => r.pid === pid);
      if (target) target.stat = "Z";
    },
    timeoutMs: 5_000,
  });
  expect(report).toEqual({ signalled: [101], unreadable: [], survived: [] });
});

test("the capture names readable descendants only, not the process itself", async () => {
  const rows = [row(100, 1), row(101, 100), row(102, 100, ""), row(103, 102)];
  expect(await captureDescendants(100, async () => rows)).toEqual([
    { pid: 101, start: "start-101" },
  ]);
  expect(await captureDescendants(100, async () => null)).toBeNull();
});

const module = fileURLToPath(
  new URL("./test-reap-children.ts", import.meta.url),
);
const treeModule = fileURLToPath(
  new URL("../plugin/shared/process-tree.ts", import.meta.url),
);
const tableModule = fileURLToPath(
  new URL("../plugin/shared/process-table.ts", import.meta.url),
);
const idle = "setInterval(() => {}, 1000)";

/**
 * In a child process of its own, so the reap can take that child's whole tree
 * without touching anything else this test process has running: a fixture
 * child that starts a grandchild, both idling. With `orphan`, the fixture
 * child is killed first, so init adopts the grandchild and only the capture
 * taken while the tree was whole still names it. Whether the tree is gone is
 * observed right after the reap, before the fixture's own cleanup runs, so
 * the cleanup can neither stand in for the reap nor leave the tree behind.
 */
async function reapRealTree(orphan: boolean) {
  const childSource = `Bun.spawn([process.execPath, '-e', '${idle}'], { stdout: 'ignore', stderr: 'ignore' }); ${idle}`;
  const result = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
      import { captureDescendants, reapSurvivingDescendants } from ${JSON.stringify(module)};
      import { identityTargetsGone, signalIdentityTargets } from ${JSON.stringify(treeModule)};
      const child = Bun.spawn(
        [process.execPath, "-e", ${JSON.stringify(childSource)}],
        { stdout: "ignore", stderr: "ignore" },
      );
      const deadline = Date.now() + 15_000;
      let tree = [];
      while (tree.length < 2 && Date.now() < deadline) {
        tree = (await captureDescendants(process.pid)) ?? [];
        if (tree.length < 2) await Bun.sleep(50);
      }
      try {
        if (${orphan}) {
          child.kill("SIGKILL");
          await child.exited;
        }
        const report = await reapSurvivingDescendants(process.pid, {}, tree);
        const goneBy = Date.now() + 5_000;
        let gone = await identityTargetsGone(tree);
        while (!gone && Date.now() < goneBy) {
          await Bun.sleep(50);
          gone = await identityTargetsGone(tree);
        }
        console.log(JSON.stringify({ child: child.pid, tree, report, gone }));
      } finally {
        await signalIdentityTargets(tree, "SIGKILL");
      }
    `,
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 60_000, killSignal: "SIGKILL" },
  );
  expectSpawnExit(result, 0);
  const lines = result.stdout.toString().trim().split("\n");
  return JSON.parse(lines.at(-1) ?? "") as {
    child: number;
    tree: { pid: number; start: string }[];
    report: { signalled: number[]; unreadable: number[]; survived: number[] };
    gone: boolean;
  };
}

test("a real tree a test left behind is gone after the reap", async () => {
  const { child, tree, report, gone } = await reapRealTree(false);
  expect(tree.length).toBe(2);
  expect(report.signalled).toContain(child);
  expect(report.signalled.length).toBe(2);
  expect(report.survived).toEqual([]);
  expect(gone).toBe(true);
});

orphanTest(
  "a real grandchild init adopted after its leader died is reaped through the capture",
  async () => {
    const { child, tree, report, gone } = await reapRealTree(true);
    expect(tree.length).toBe(2);
    const grandchild = tree.find((identity) => identity.pid !== child);
    expect(report.signalled).toEqual([grandchild?.pid ?? -1]);
    expect(report.survived).toEqual([]);
    expect(gone).toBe(true);
  },
);

type Identity = { pid: number; start: string };

const REPOSITORY_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REAP_PRELOAD_SUITES = [
  { label: "the repository's preloads", dir: REPOSITORY_ROOT },
  {
    label: "plugin/shared/__tests__'s preloads",
    dir: join(REPOSITORY_ROOT, "plugin/shared/__tests__"),
  },
  {
    label: "tools/drive-pr/__tests__'s preloads",
    dir: join(REPOSITORY_ROOT, "tools/drive-pr/__tests__"),
  },
] as const;

/**
 * Run `bun test` on one probe file with the `bunfig.toml` in `cwd` (defaulting
 * to the repository root), so the preload's registration is what is tested, not
 * the function it calls. The probe writes the identity of the process it leaves
 * behind to the file it is given. Every process the probe run had is also owned
 * here, whatever the preload under test did: the identities the probe writes to
 * the owned file before it relies on the preload, and those captured from
 * outside while the run lasts. All of them are killed by identity afterwards,
 * never by bare pid, so a pid the system has since reused is left alone. With
 * `parallel`, the probe runs beside a second, empty file under `--parallel`, so
 * each runs in a worker process of its own, as the repository's suite does.
 */
async function withProbe(
  source: (identityFile: string, dir: string, ownedFile: string) => string,
  check: (stderr: string, identity: Identity) => Promise<void>,
  { parallel = false, cwd = REPOSITORY_ROOT } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "jig-test-reap-"));
  const identityFile = join(dir, "identity.json");
  const ownedFile = join(dir, "owned.json");
  const probe = join(dir, "probe.test.ts");
  writeFileSync(probe, source(identityFile, dir, ownedFile));
  const files = [probe];
  if (parallel) {
    const companion = join(dir, "companion.test.ts");
    writeFileSync(
      companion,
      `import { test } from "bun:test";\ntest("runs beside the probe", () => {});\n`,
    );
    files.push(companion);
  }
  const owned = new Map<string, Identity>();
  let identity: Identity | undefined;
  const command = parallel
    ? [process.execPath, "test", `--parallel=${files.length}`, ...files]
    : [process.execPath, "test", probe];
  const run = Bun.spawn(command, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  const output = Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  try {
    // The run's pid names the run only while its handle is unreaped; a
    // snapshot read later may find a process that reused it. The run's
    // creation identity is bound from a snapshot that finished while the
    // handle was still live, and a snapshot is owned only when its root
    // carries that identity.
    const live = () => run.exitCode === null && run.signalCode === null;
    const done = run.exited;
    let rootStart: string | undefined;
    while (live()) {
      const rows = await captureProcessTree(run.pid);
      const root = rows?.find((row) => row.pid === run.pid);
      if (rootStart === undefined && root?.start && live())
        rootStart = root.start;
      if (rows && root && root.start === rootStart)
        for (const row of rows)
          owned.set(`${row.pid}:${row.start}`, {
            pid: row.pid,
            start: row.start,
          });
      await Promise.race([done, Bun.sleep(100)]);
    }
    await done;
    const [stdout, stderr] = await output;
    if (existsSync(identityFile))
      identity = JSON.parse(readFileSync(identityFile, "utf8")) as Identity;
    expectSpawnExit({ exitCode: run.exitCode, stdout, stderr }, 0);
    if (!identity) throw new Error("the probe recorded no identity");
    await check(stderr, identity);
  } finally {
    run.kill("SIGKILL");
    await run.exited;
    const recorded = existsSync(ownedFile)
      ? (JSON.parse(readFileSync(ownedFile, "utf8")) as Identity[])
      : [];
    for (const target of [...recorded, ...(identity ? [identity] : [])])
      owned.set(`${target.pid}:${target.start}`, target);
    await signalIdentityTargets([...owned.values()], "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const suite of REAP_PRELOAD_SUITES) {
  test(`a test process run with ${suite.label} reaps the child its test leaked`, async () => {
    await withProbe(
      (identityFile) => `import { test } from "bun:test";
import { writeFileSync } from "node:fs";
import { processTable } from ${JSON.stringify(tableModule)};
test("leaks an idle child", async () => {
  const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(idle)}], { stdout: "ignore", stderr: "ignore" });
  const deadline = Date.now() + 15_000;
  let start = "";
  while (start === "" && Date.now() < deadline) {
    start = (await processTable())?.find((r) => r.pid === child.pid)?.start ?? "";
    if (start === "") await Bun.sleep(50);
  }
  if (start === "") throw new Error("the leaked child's identity could not be read");
  writeFileSync(${JSON.stringify(identityFile)}, JSON.stringify({ pid: child.pid, start }));
}, 30_000);
`,
      async (stderr, identity) => {
        expect(stderr).toContain(
          `test-reap: killed 1 process(es) a test left running (pid ${identity.pid})`,
        );
        const deadline = Date.now() + 15_000;
        let gone = await identityTargetsGone([identity]);
        while (!gone && Date.now() < deadline) {
          await Bun.sleep(50);
          gone = await identityTargetsGone([identity]);
        }
        expect(gone).toBe(true);
      },
      { cwd: suite.dir },
    );
  }, 90_000);
}

// A worker a test created launches after the capture interval, where polling
// for this realm's own launch has stopped: only the worker's own lifetime
// keeps it running. The launch starts a launcher that outlives two intervals,
// which a capture then names together with the grandchild it starts; the
// launcher exits, the grandchild is adopted out of the test process's tree
// and out of the realm's observation, so only its captured identity can find
// it. The preload runs in the test's main thread alone, so the worker's own
// globals are what the test realm cannot observe.
orphanTest(
  "a worker's delayed launch and orphan is captured and reaped by identity",
  async () => {
    await withProbe(
      (identityFile, dir, ownedFile) => {
        const workerFile = join(dir, "worker.js");
        const launcherPidFile = join(dir, "launcher.pid");
        const grandchildPidFile = join(dir, "grandchild.pid");
        const launcher =
          `const fs = require('node:fs');` +
          `fs.writeFileSync(${JSON.stringify(launcherPidFile)}, String(process.pid));` +
          `const g = Bun.spawn([process.execPath, '-e', ${JSON.stringify(idle)}], { stdout: 'ignore', stderr: 'ignore' });` +
          `fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(g.pid));` +
          `setTimeout(() => process.exit(0), 6000);`;
        const worker = `setTimeout(() => { Bun.spawn([process.execPath, '-e', ${JSON.stringify(launcher)}], { stdout: 'ignore', stderr: 'ignore' }); }, 3000);`;
        return `import { test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { processTable } from ${JSON.stringify(tableModule)};
writeFileSync(${JSON.stringify(workerFile)}, ${JSON.stringify(worker)});
test("a worker starts a launcher that orphans its grandchild", async () => {
  const worker = new Worker(${JSON.stringify(workerFile)});
  const deadline = Date.now() + 40_000;
  const pidIn = (file) =>
    existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  const identityOf = async (pid) => {
    const row = (await processTable())?.find(
      (r) => r.pid === pid && r.start !== "",
    );
    return row ? { pid: row.pid, start: row.start } : null;
  };
  let launcher = 0;
  let grandchild = 0;
  while (!grandchild && Date.now() < deadline) {
    launcher = pidIn(${JSON.stringify(launcherPidFile)});
    grandchild = pidIn(${JSON.stringify(grandchildPidFile)});
    if (!grandchild) await Bun.sleep(50);
  }
  if (!grandchild) throw new Error("the worker's launcher never started its grandchild");
  let owned = [];
  while (owned.length < 2 && Date.now() < deadline) {
    owned = [await identityOf(launcher), await identityOf(grandchild)].filter(Boolean);
    if (owned.length < 2) await Bun.sleep(50);
  }
  writeFileSync(${JSON.stringify(ownedFile)}, JSON.stringify(owned));
  if (owned.length < 2) throw new Error("the fixtures' identities could not be read");
  // The launcher exits two capture intervals after it starts, which adopts
  // the grandchild out of the test process's tree; only then does the test
  // return, so the teardown scan is the only reader left.
  while (Date.now() < deadline) {
    const rows = await processTable();
    if (!rows || !rows.some((r) => r.pid === launcher)) break;
    await Bun.sleep(100);
  }
  await worker.terminate();
  const target = owned.find((fixture) => fixture.pid === grandchild);
  if (!target) throw new Error("the grandchild's identity could not be read");
  writeFileSync(${JSON.stringify(identityFile)}, JSON.stringify(target));
}, 60_000);
`;
      },
      async (stderr, identity) => {
        expect(stderr).toContain(
          `test-reap: killed 1 process(es) a test left running (pid ${identity.pid})`,
        );
        const deadline = Date.now() + 15_000;
        let gone = await identityTargetsGone([identity]);
        while (!gone && Date.now() < deadline) {
          await Bun.sleep(50);
          gone = await identityTargetsGone([identity]);
        }
        expect(gone).toBe(true);
      },
    );
  },
  90_000,
);

// A worker that launches a longer-lived launcher and lets its own loop end at
// once, after its initial capture interval but before the next sample: the
// sampler stops a capture interval after the worker exits right after that
// launch, so the drain the exit buys is the only capture that names the
// launcher. The launcher starts a grandchild and exits later, adopting it out
// of the test process's tree, so only the launcher's captured identity finds
// it. The preload runs in the test's main thread alone, so the worker's own
// globals are what the test realm cannot observe.
orphanTest(
  "a worker that exits at once after launching is captured across its exit",
  async () => {
    await withProbe(
      (identityFile, dir, ownedFile) => {
        const workerFile = join(dir, "worker.js");
        const launcherPidFile = join(dir, "launcher.pid");
        const grandchildPidFile = join(dir, "grandchild.pid");
        const launcher =
          `const fs = require('node:fs');` +
          `fs.writeFileSync(${JSON.stringify(launcherPidFile)}, String(process.pid));` +
          `const g = Bun.spawn([process.execPath, '-e', ${JSON.stringify(idle)}], { stdout: 'ignore', stderr: 'ignore' });` +
          `fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(g.pid));` +
          `setTimeout(() => process.exit(0), 8000);`;
        const worker = `setTimeout(() => { const c = Bun.spawn([process.execPath, '-e', ${JSON.stringify(launcher)}], { stdout: 'ignore', stderr: 'ignore' }); c.unref(); }, 3000);`;
        return `import { test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { processTable } from ${JSON.stringify(tableModule)};
writeFileSync(${JSON.stringify(workerFile)}, ${JSON.stringify(worker)});
test("a worker exits at once after launching a launcher", async () => {
  const worker = new Worker(${JSON.stringify(workerFile)});
  const deadline = Date.now() + 40_000;
  const pidIn = (file) =>
    existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
  const identityOf = async (pid) => {
    const row = (await processTable())?.find(
      (r) => r.pid === pid && r.start !== "",
    );
    return row ? { pid: row.pid, start: row.start } : null;
  };
  let launcher = 0;
  let grandchild = 0;
  while (!grandchild && Date.now() < deadline) {
    launcher = pidIn(${JSON.stringify(launcherPidFile)});
    grandchild = pidIn(${JSON.stringify(grandchildPidFile)});
    if (!grandchild) await Bun.sleep(50);
  }
  if (!grandchild) throw new Error("the worker's launcher never started its grandchild");
  let owned = [];
  while (owned.length < 2 && Date.now() < deadline) {
    owned = [await identityOf(launcher), await identityOf(grandchild)].filter(Boolean);
    if (owned.length < 2) await Bun.sleep(50);
  }
  writeFileSync(${JSON.stringify(ownedFile)}, JSON.stringify(owned));
  if (owned.length < 2) throw new Error("the fixtures' identities could not be read");
  // The launcher exits a few capture intervals after the worker did, which
  // adopts the grandchild out of the test process's tree; only then does
  // the test return, so the teardown scan is the only reader left. The
  // exited launcher stays a zombie under the test process, since nothing
  // reaps the handle its exited worker thread held.
  while (Date.now() < deadline) {
    const rows = await processTable();
    const row = rows?.find((r) => r.pid === launcher);
    if (!row || row.stat.startsWith("Z")) break;
    await Bun.sleep(100);
  }
  await worker.terminate();
  const target = owned.find((fixture) => fixture.pid === grandchild);
  if (!target) throw new Error("the grandchild's identity could not be read");
  writeFileSync(${JSON.stringify(identityFile)}, JSON.stringify(target));
}, 60_000);
`;
      },
      async (stderr, identity) => {
        // The exited launcher is a zombie the teardown scan still signals;
        // the grandchild is the process only its captured identity finds.
        expect(stderr).toMatch(
          new RegExp(
            `killed \\d+ process\\(es\\) a test left running \\(pid [^)]*\\b${identity.pid}\\b`,
          ),
        );
        const deadline = Date.now() + 15_000;
        let gone = await identityTargetsGone([identity]);
        while (!gone && Date.now() < deadline) {
          await Bun.sleep(50);
          gone = await identityTargetsGone([identity]);
        }
        expect(gone).toBe(true);
      },
    );
  },
  90_000,
);

// A tree that outlives the capture interval inside one test, whose leader the
// test kills before returning: only a capture taken while the test ran still
// names the grandchild init adopted. The probe kills the leader once the
// preload's own record names the grandchild, which its interval capture does
// while the test waits. It records both fixtures' identities from the process
// table first, so they are cleaned up even when the preload is missing.
orphanTest(
  "a test process run with the repository's preloads reaps a grandchild orphaned before its test returned",
  async () => {
    await withProbe(
      (identityFile, dir, ownedFile) => {
        const pidFile = join(dir, "grandchild");
        const childSource = `const g = Bun.spawn([process.execPath, '-e', '${idle}'], { stdout: 'ignore', stderr: 'ignore' }); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); ${idle}`;
        return `import { test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { processTable } from ${JSON.stringify(tableModule)};
test("orphans a grandchild", async () => {
  const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(childSource)}], { stdout: "ignore", stderr: "ignore" });
  const deadline = Date.now() + 20_000;
  let pid = 0;
  let owned = [];
  while (owned.length < 2 && Date.now() < deadline) {
    pid = existsSync(${JSON.stringify(pidFile)}) ? Number(readFileSync(${JSON.stringify(pidFile)}, "utf8")) : 0;
    owned = ((await processTable()) ?? [])
      .filter((r) => (r.pid === child.pid || (pid > 0 && r.pid === pid)) && r.start !== "")
      .map((r) => ({ pid: r.pid, start: r.start }));
    if (owned.length < 2) await Bun.sleep(50);
  }
  writeFileSync(${JSON.stringify(ownedFile)}, JSON.stringify(owned));
  if (owned.length < 2) throw new Error("the fixtures' identities could not be read");
  const captured = globalThis[Symbol.for("jig.test-reap.captured")];
  let identity;
  while (!identity && Date.now() < deadline) {
    identity = captured().find((captured) => captured.pid === pid);
    if (!identity) await Bun.sleep(50);
  }
  if (!identity) throw new Error("no capture named the grandchild");
  writeFileSync(${JSON.stringify(identityFile)}, JSON.stringify(identity));
  child.kill("SIGKILL");
  await child.exited;
}, 30_000);
`;
      },
      async (stderr, identity) => {
        expect(stderr).toContain(
          `test-reap: killed 1 process(es) a test left running (pid ${identity.pid})`,
        );
      },
    );
  },
  90_000,
);

// A launcher that starts a supervisor and exits at once, as a command a test
// runs often does: the grandchild is orphaned within one capture interval, so
// no capture names it. A `--parallel` worker leads its own process group,
// which the orphan keeps, so the reap still finds it there.
orphanTest(
  "a parallel worker run with the repository's preloads reaps a grandchild orphaned before any capture",
  async () => {
    await withProbe(
      (identityFile, dir, ownedFile) => {
        const pidFile = join(dir, "grandchild");
        const childSource = `const g = Bun.spawn([process.execPath, '-e', '${idle}'], { stdout: 'ignore', stderr: 'ignore' }); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); process.exit(0)`;
        return `import { test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { processTable } from ${JSON.stringify(tableModule)};
test("orphans a grandchild at once", async () => {
  const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(childSource)}], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  const pid = Number(readFileSync(${JSON.stringify(pidFile)}, "utf8"));
  const deadline = Date.now() + 20_000;
  let identity;
  while (!identity && Date.now() < deadline) {
    const row = (await processTable())?.find((r) => r.pid === pid && r.start !== "");
    identity = row && { pid: row.pid, start: row.start };
    if (!identity) await Bun.sleep(50);
  }
  if (!identity) throw new Error("the grandchild's identity could not be read");
  // A sampling tick before the launcher exited may have named it, which would
  // reap it by identity rather than by group: forget that, so only the group can.
  await globalThis[Symbol.for("jig.test-reap.forget")](pid);
  writeFileSync(${JSON.stringify(ownedFile)}, JSON.stringify([identity]));
  writeFileSync(${JSON.stringify(identityFile)}, JSON.stringify(identity));
}, 30_000);
`;
      },
      async (stderr, identity) => {
        expect(stderr).toContain(
          `test-reap: killed 1 process(es) a test left running (pid ${identity.pid})`,
        );
        const deadline = Date.now() + 15_000;
        let gone = await identityTargetsGone([identity]);
        while (!gone && Date.now() < deadline) {
          await Bun.sleep(50);
          gone = await identityTargetsGone([identity]);
        }
        expect(gone).toBe(true);
      },
      { parallel: true },
    );
  },
  90_000,
);

test("a test process that spawns no children skips idle process-table polling", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "jig-test-reap-idle-"));
  const statsFile = join(dir, "stats.json");
  const probe = join(dir, "idle.test.ts");
  writeFileSync(
    probe,
    `import { expect, test } from "bun:test";
const stats = () => globalThis[Symbol.for("jig.test-reap.stats")]();
test("runs pure JS past the capture interval without polling ps", async () => {
  await Bun.sleep(2_300);
  expect(stats().hasSpawned).toBe(false);
  expect(stats().captureCalls).toBe(0);
}, 15_000);
`,
  );
  try {
    // JIG_TEST_REAP_STATS makes the preload write the final telemetry from
    // its teardown reap, so the test observes that read rather than assuming it.
    const run = Bun.spawnSync([process.execPath, "test", probe], {
      cwd: root,
      env: { ...process.env, JIG_TEST_REAP_STATS: statsFile },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expectSpawnExit(run, 0);
    const stats = JSON.parse(readFileSync(statsFile, "utf8")) as {
      hasSpawned: boolean;
      captureCalls: number;
      reapCalls: number;
    };
    // No idle polling and no teardown process-table read when nothing was started.
    expect(stats).toMatchObject({
      hasSpawned: false,
      captureCalls: 0,
      reapCalls: 0,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 45_000);
