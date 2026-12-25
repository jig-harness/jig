/**
 * drive-pr suite: on Windows, what a pass left running is found in the
 * process tree followed from its spawn, ended by identity, and called gone
 * only when nothing that may be the pass's is left.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { run } from "../../../plugin/shared/drive/proc.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  forgetWindowsPass,
  scanWindowsPass,
  stopWindowsPass,
  trackWindowsPass,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-windows-tasks.ts";
import {
  followWindowsPass,
  type WindowsPassLeft,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/windows-pass-tree.ts";
import {
  parseWindowsProcessTable,
  type ProcessRow,
} from "../../../plugin/shared/process-table.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
/** `seconds` after the spawn, as Windows writes a creation date. */
const at = (seconds: number): string =>
  new Date(T0 + seconds * 1000).toISOString().replace("Z", "0000Z");
const ms = (seconds: number): number => T0 + seconds * 1000;

const ROOT = 100;
const row = (
  pid: number,
  ppid: number,
  seconds: number | null,
  args = "helper --flag",
): ProcessRow => ({
  pid,
  ppid,
  pgid: 0,
  start: seconds === null ? "" : at(seconds),
  stat: "R",
  args,
});
const root = row(ROOT, 50, 0.1, "claude.exe");
const driver = row(50, 1, -60, "bun.exe");
const pids = (left: WindowsPassLeft) => ({
  tasks: left.tasks.map((r) => r.pid).sort((a, b) => a - b),
  uncertain: left.uncertain.map((r) => r.pid).sort((a, b) => a - b),
});

function follow() {
  let exited: number | null = null;
  const tree = followWindowsPass(ROOT, T0, () => exited);
  return {
    exit: (seconds: number) => {
      exited = ms(seconds);
    },
    see: (seconds: number, rows: ProcessRow[]) =>
      pids(tree.observe([driver, ...rows], ms(seconds))),
  };
}

describe("the process tree of a Windows pass", () => {
  it("keeps a descendant whose parents have exited, whatever order the rows come in", () => {
    const pass = follow();
    // Created within one clock tick, the child listed first.
    pass.see(2, [row(102, 101, 1), row(101, ROOT, 1), root]);
    pass.exit(3);
    expect(pass.see(4, [row(102, 101, 1)])).toEqual({
      tasks: [102],
      uncertain: [],
    });
  });

  it("finds what the root started after the last look, up to its exit", () => {
    const pass = follow();
    pass.see(1, [root]);
    pass.exit(5);
    expect(pass.see(6, [row(101, ROOT, 4)])).toEqual({
      tasks: [101],
      uncertain: [],
    });
  });

  it("finds what a leftover starts between two scans", () => {
    const pass = follow();
    pass.see(2, [root, row(101, ROOT, 1)]);
    pass.exit(3);
    pass.see(4, [row(101, ROOT, 1)]);
    expect(pass.see(6, [row(101, ROOT, 1), row(102, 101, 5)])).toEqual({
      tasks: [101, 102],
      uncertain: [],
    });
  });

  it("never claims the child of a stranger that got an exited pass process's pid", () => {
    const pass = follow();
    pass.see(2, [root, row(101, ROOT, 1)]);
    // 101 ends; a stranger takes the pid, starts 200 and ends too. Whether 101
    // or the stranger started 200 cannot be told: not ended, not called gone.
    expect(pass.see(10, [root, row(200, 101, 8)])).toEqual({
      tasks: [ROOT],
      uncertain: [200],
    });
  });

  it("does not take a child created after the root's exit for the root's", () => {
    const pass = follow();
    pass.see(1, [root]);
    pass.exit(3);
    pass.see(4, []);
    expect(pass.see(10, [row(200, ROOT, 8)])).toEqual({
      tasks: [],
      uncertain: [],
    });
  });

  it("withholds the answer for an orphan whose creator no look saw while the pass ran", () => {
    const pass = follow();
    pass.see(2, [root]);
    pass.exit(5);
    expect(pass.see(6, [row(300, 299, 4)])).toEqual({
      tasks: [],
      uncertain: [300],
    });
    // It stays so, and so does what it starts.
    expect(pass.see(8, [row(300, 299, 4), row(301, 300, 7)])).toEqual({
      tasks: [],
      uncertain: [300, 301],
    });
  });

  it("rules out orphans that other processes of the host started", () => {
    const pass = follow();
    const launcher = row(60, 1, -30, "explorer.exe");
    pass.see(2, [
      root,
      launcher,
      row(61, 60, 1, "updater.exe"),
      row(62, 61, 1.5),
    ]);
    pass.exit(5);
    // 61 was seen after it started 62; 63 predates the pass.
    expect(pass.see(6, [launcher, row(62, 61, 1.5), row(63, 59, -10)])).toEqual(
      {
        tasks: [],
        uncertain: [],
      },
    );
    // With the pass gone, an orphan of an unseen creator cannot be its.
    expect(pass.see(9, [launcher, row(300, 299, 8)])).toEqual({
      tasks: [],
      uncertain: [],
    });
  });

  it("keeps a linked process without a creation date uncertain, also once it reads", () => {
    const pass = follow();
    pass.see(2, [root, row(101, ROOT, 1)]);
    pass.exit(3);
    expect(pass.see(4, [row(102, 101, null), row(103, 102, null)])).toEqual({
      tasks: [],
      uncertain: [102, 103],
    });
    expect(pass.see(6, [row(102, 101, 2.5), row(400, 1, null)])).toEqual({
      tasks: [],
      uncertain: [102],
    });
  });

  it("sees a parent link that a younger process at the parent's pid hides", () => {
    const table = parseWindowsProcessTable(
      JSON.stringify(
        [row(101, 1, 5, "stranger.exe"), row(102, 101, 2)].map((r) => ({
          ProcessId: r.pid,
          ParentProcessId: r.ppid,
          CreationDate: r.start,
          CommandLine: r.args,
        })),
      ),
    );
    if (table === null) throw new Error("the fixture table did not parse");
    const pass = follow();
    pass.see(1, [root]);
    pass.exit(3);
    expect(pass.see(6, table)).toEqual({ tasks: [], uncertain: [101, 102] });
  });
});

describe("scanning and stopping a Windows pass", () => {
  afterEach(forgetWindowsPass);
  const quiet = { pause: async () => undefined };
  /** The pass spawned just now, its root gone, `rows` left. */
  function leftovers(): {
    now: (seconds: number) => string;
    clock: () => number;
  } {
    const spawned = Date.now() - 10_000;
    trackWindowsPass(ROOT, spawned, () => spawned + 5_000);
    return {
      clock: () => (Date.now() - spawned) / 1000,
      now: (seconds) =>
        new Date(spawned + seconds * 1000).toISOString().replace("Z", "0000Z"),
    };
  }

  it("ends a process that a leftover starts while it is being stopped", async () => {
    const { now, clock } = leftovers();
    const live = new Map([[101, { ...row(101, ROOT, 0), start: now(1) }]]);
    const killed: number[] = [];
    let reads = 0;
    const stopped = await stopWindowsPass(ROOT, {
      ...quiet,
      table: async () => {
        // The scan has listed 101 alone; the check before its kill sees 102.
        if (++reads === 2) {
          await Bun.sleep(20);
          live.set(102, { ...row(102, 101, 0), start: now(clock()) });
        }
        return [...live.values()];
      },
      kill: (pid) => {
        killed.push(pid);
        live.delete(pid);
      },
    });
    expect({ stopped, killed }).toEqual({ stopped: null, killed: [101, 102] });
  });

  it("ends only the pass's own and says which others it cannot rule out", async () => {
    const { now } = leftovers();
    const stray = { ...row(300, 299, 0, "C:\\t\\stray.exe -x"), start: now(4) };
    const killed: number[] = [];
    const deps = {
      ...quiet,
      timeoutMs: 50,
      table: async () => [stray],
      kill: (pid: number) => killed.push(pid),
    };
    const unknown =
      "possible pass processes could not be ruled out: pid 300 (stray.exe)";
    expect(await scanWindowsPass(ROOT, deps)).toEqual({ unknown });
    expect(await stopWindowsPass(ROOT, deps)).toEqual({ unknown });
    expect(killed).toEqual([]);
  });

  it("does not call a task gone that outlives its kill, nor an unread table clear", async () => {
    const { now } = leftovers();
    const task = { ...row(101, ROOT, 0), start: now(1) };
    expect(
      await stopWindowsPass(ROOT, {
        ...quiet,
        timeoutMs: 50,
        table: async () => [task],
        kill: () => undefined,
      }),
    ).toBe("they could not be witnessed gone after termination");
    expect(await scanWindowsPass(ROOT, { table: async () => null })).toEqual({
      unknown: "the process listing failed",
    });
  });

  it("answers only for the pass it followed", async () => {
    const unknown = "the pass's process tree was not observed while it ran";
    leftovers();
    expect(await scanWindowsPass(7)).toEqual({ unknown });
    forgetWindowsPass();
    expect(await scanWindowsPass(ROOT)).toEqual({ unknown });
  });
});

/**
 * Run `body` in a child that reads itself as a Windows host with no process
 * but the system's own; its last line, parsed.
 */
function onWindows(body: string[]): unknown {
  const dir = mkdtempSync(join(tmpdir(), "windows-pass-scan-"));
  try {
    const script = join(dir, "probe.ts");
    writeFileSync(
      script,
      [
        `const lib = ${JSON.stringify(join(import.meta.dir, "../../../packages/harness/src/skills/drive-pr/lib"))};`,
        ...body,
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "table.json"),
      '[{"ProcessId":1,"ParentProcessId":0,"CreationDate":null,"CommandLine":null}]',
    );
    writeFakeProgram(
      join(dir, "powershell.exe"),
      `#!/bin/sh\ncat '${join(dir, "table.json")}'\n`,
    );
    const probe = Bun.spawnSync([process.execPath, script], {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const stdout = probe.stdout.toString();
    expectSpawnExit(
      { exitCode: probe.exitCode, stdout, stderr: probe.stderr.toString() },
      0,
    );
    return JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const AS_WINDOWS =
  'Object.defineProperty(process, "platform", { value: "win32" });';

it.skipIf(process.platform === "win32")(
  "scans, stops and retains a repair pass on Windows through its followed tree",
  () => {
    expect(
      onWindows([
        'const held = await import(lib + "/driver/held-pass-tasks.ts");',
        'const windows = await import(lib + "/driver/pass-windows-tasks.ts");',
        AS_WINDOWS,
        "const pass = { token: '', pgid: 7, start: undefined };",
        "const unobserved = await held.stopHeldPassTasks(pass, 'conflict-resolve');",
        // A pass that never spawned has nothing to look for.
        "const unspawned = await held.stopHeldPassTasks({ ...pass, pgid: undefined }, 'ci-repair');",
        "const spawned = Date.now();",
        "windows.trackWindowsPass(7, spawned, () => spawned + 60_000);",
        // One leftover, listed until it is ended.
        "const system = await Bun.file('table.json').text();",
        "const task = { ProcessId: 2147483000, ParentProcessId: 7, CreationDate: new Date(spawned).toISOString().replace('Z', '0000Z'), CommandLine: 'helper' };",
        "await Bun.write('table.json', JSON.stringify([...JSON.parse(system), task]));",
        "const killed = [];",
        "process.kill = (pid) => { killed.push(pid); require('node:fs').writeFileSync('table.json', system); return true; };",
        "const clear = await held.stopHeldPassTasks(pass, 'conflict-resolve');",
        // Nothing can be recorded without locks, so only the witness ends the wait.
        "const retained = await held.retainHeldPass([], pass, 'unwitnessed');",
        "console.log(JSON.stringify({ unobserved, unspawned, clear, killed, retained }));",
      ]),
    ).toEqual({
      unobserved: "the pass's process tree was not observed while it ran",
      unspawned: null,
      clear: null,
      killed: [2147483000],
      retained: "gone",
    });
  },
  70_000,
);

it.skipIf(process.platform === "win32")(
  "follows a pass from its spawn on a Windows host",
  () => {
    expect(
      onWindows([
        'const observation = await import(lib + "/driver-observation.ts");',
        'const windows = await import(lib + "/driver/pass-windows-tasks.ts");',
        "let pid;",
        AS_WINDOWS,
        "const result = await observation.runObservedPass([process.execPath, '-e', ''], { onSpawn: (handle) => { pid = handle.pid; } });",
        "const scan = await windows.scanWindowsPass(pid);",
        "console.log(JSON.stringify({ code: result.code, scan }));",
      ]),
    ).toEqual({ code: 0, scan: { tasks: [] } });
  },
  70_000,
);

it.skipIf(process.platform === "win32")(
  "notes the pass's own exit although a leftover keeps its output open",
  async () => {
    let leaderExitedMs: (() => number | null) | undefined;
    let atSpawn: number | null | undefined;
    const result = await run(["sh", "-c", "sleep 1.5 & exit 0"], {
      stdout: "pipe",
      stderr: "pipe",
      onSpawn: (handle) => {
        leaderExitedMs = handle.leaderExitedMs;
        atSpawn = leaderExitedMs?.();
      },
    });
    const settledMs = Date.now();
    expectSpawnExit(
      { exitCode: result.code, stdout: result.stdout, stderr: result.stderr },
      0,
    );
    expect(atSpawn).toBeNull();
    // Its pid is free from then on, long before the run settles.
    expect(settledMs - (leaderExitedMs?.() ?? settledMs)).toBeGreaterThan(500);
  },
  30_000,
);
