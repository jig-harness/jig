/**
 * drive-pr suite: on Windows, what a pass left running is found in the
 * process tree followed from its spawn, never ended by the driver, and called
 * gone only when nothing that may be the pass's is left.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { run } from "../../../plugin/shared/drive/proc.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  forgetWindowsPass,
  scanWindowsPass,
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
    expect(pass.see(6, [row(102, 101, 2.5)])).toEqual({
      tasks: [],
      uncertain: [102],
    });
  });

  it("withholds the answer for an undated orphan whose creator no look saw", () => {
    const pass = follow();
    pass.see(2, [root]);
    // A helper came and went between the looks and left 300 without a date.
    pass.exit(5);
    expect(pass.see(6, [row(300, 299, null)])).toEqual({
      tasks: [],
      uncertain: [300],
    });
    // With the pass gone, a later one cannot be its.
    pass.see(8, []);
    expect(pass.see(10, [row(301, 299, null)])).toEqual({
      tasks: [],
      uncertain: [],
    });
  });

  it("rules out an undated process while another one is seen to have started it", () => {
    const pass = follow();
    const launcher = row(60, 1, -30, "explorer.exe");
    // The system's own process has no creator; 61 has one older than the pass.
    const undated = [row(4, 0, null), row(61, 60, null)];
    pass.see(2, [root, launcher, ...undated]);
    expect(pass.see(4, [root, launcher, ...undated])).toEqual({
      tasks: [ROOT],
      uncertain: [],
    });
    // Its creator has gone: a pass process may have had both pids since.
    expect(pass.see(6, [root, ...undated])).toEqual({
      tasks: [ROOT],
      uncertain: [61],
    });
  });

  it("rules out what the undated system process starts while the pass runs", () => {
    const pass = follow();
    const system = row(4, 0, null);
    pass.see(2, [root, system]);
    // A dated and an undated one.
    expect(
      pass.see(4, [root, system, row(61, 4, 3), row(62, 4, null)]),
    ).toEqual({ tasks: [ROOT], uncertain: [] });
  });

  it("never rules out an undated orphan while the pass could have started it", () => {
    const pass = follow();
    // It may have run before the pass, or have got a pid that did.
    expect(pass.see(2, [root, row(5, 3, null)])).toEqual({
      tasks: [ROOT],
      uncertain: [5],
    });
    pass.exit(3);
    expect(pass.see(4, [row(5, 3, null)])).toEqual({
      tasks: [],
      uncertain: [5],
    });
  });

  it("does not carry an undated process's owner to the next one at its pid", () => {
    for (const seconds of [4, null]) {
      const pass = follow();
      pass.see(2, [root, row(4, 0, null)]);
      pass.exit(5);
      const next = pass.see(6, [row(4, ROOT, seconds)]);
      expect(next).toEqual(
        seconds === null
          ? { tasks: [], uncertain: [4] }
          : { tasks: [4], uncertain: [] },
      );
    }
  });

  it("does not trust a creator that got its pid while the pass ran", () => {
    const pass = follow();
    pass.see(2, [root, row(101, ROOT, 1)]);
    // 101 ended and a stranger took its pid: either can have started 200.
    expect(
      pass.see(6, [root, driver, row(101, 50, 5), row(200, 101, null)])
        .uncertain,
    ).toContain(200);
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

describe("scanning a Windows pass", () => {
  afterEach(forgetWindowsPass);
  /** The pass spawned just now, its root gone, `rows` left. */
  function leftovers(): { now: (seconds: number) => string } {
    const spawned = Date.now() - 10_000;
    trackWindowsPass(ROOT, spawned, () => spawned + 5_000);
    return {
      now: (seconds) =>
        new Date(spawned + seconds * 1000).toISOString().replace("Z", "0000Z"),
    };
  }

  it("lists the pass's own and says which others it cannot rule out", async () => {
    const { now } = leftovers();
    const task = { ...row(101, ROOT, 0), start: now(1) };
    const stray = { ...row(300, 299, 0, "C:\\t\\stray.exe -x"), start: now(4) };
    expect(await scanWindowsPass(ROOT, async () => [task])).toEqual({
      tasks: [task],
    });
    expect(await scanWindowsPass(ROOT, async () => [task, stray])).toEqual({
      unknown:
        "possible pass processes could not be ruled out: pid 300 (stray.exe)",
    });
    expect(await scanWindowsPass(ROOT, async () => null)).toEqual({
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

it.skipIf(skipsOnWindows("git-bash", "the fixture is a POSIX shell program"))(
  "waits for what a pass left on Windows and never signals it",
  () => {
    expect(
      onWindows([
        'const held = await import(lib + "/driver/held-pass-tasks.ts");',
        'const { driverRuntime } = await import(lib + "/driver/runtime.ts");',
        'const { acquire, inspectLock } = await import(lib + "/driver/locks.ts");',
        'const windows = await import(lib + "/driver/pass-windows-tasks.ts");',
        AS_WINDOWS,
        "const pass = { token: '', pgid: 7, start: undefined };",
        "const unobserved = await held.stopHeldPassTasks(pass, 'conflict-resolve');",
        // A pass that never spawned has nothing to look for.
        "const unspawned = await held.stopHeldPassTasks({ ...pass, pgid: undefined }, 'ci-repair');",
        "const spawned = Date.now();",
        "windows.trackWindowsPass(7, spawned, () => spawned + 60_000);",
        // One leftover, listed until the test ends it.
        "const system = await Bun.file('table.json').text();",
        "const dated = (pid, ppid, ms) => ({ ProcessId: pid, ParentProcessId: ppid, CreationDate: new Date(ms).toISOString().replace('Z', '0000Z'), CommandLine: 'helper' });",
        "const list = (...rows) => Bun.write('table.json', JSON.stringify([...JSON.parse(system), dated(process.pid, 1, spawned - 60_000), ...rows]));",
        "await list(dated(2147483000, 7, spawned));",
        "const locks = ['pr-drive-9', 'pr-drive-worktree-x'].map((name) => ({ stateDir: process.cwd() + '/state/clone', name, what: name }));",
        "for (const lock of locks) acquire(lock, '9');",
        "const recorded = () => locks.map((l) => inspectLock(l.stateDir, l.name).pendingPassReason);",
        "const dates = locks.map((l) => inspectLock(l.stateDir, l.name).start === dated(1, 1, spawned - 60_000).CreationDate);",
        "const killed = [];",
        "process.kill = (pid) => { killed.push(pid); return true; };",
        "const left = await held.stopHeldPassTasks(pass, 'conflict-resolve');",
        "let settled = false;",
        // Recorded or not, only the witness ends the wait on Windows.
        "const retaining = held.retainHeldPass(locks, pass, 'unwitnessed').then((r) => { settled = true; return r; });",
        "await Bun.sleep(1500);",
        "const waited = !settled && recorded();",
        "const stopped = await driverRuntime.activePass.stop();",
        // The leftover ends and a stranger gets its pid.
        "await list(dated(2147483000, 1, Date.now()));",
        "const retained = await retaining;",
        "console.log(JSON.stringify({ unobserved, unspawned, dates, left, waited, stopped, killed, retained, after: recorded() }));",
      ]),
    ).toEqual({
      unobserved: "the pass's process tree was not observed while it ran",
      unspawned: null,
      left: "the driver ends no process on Windows; end them there",
      // The holder's creation date tells a later process at its pid apart.
      dates: [true, true],
      waited: ["unwitnessed", "unwitnessed"],
      stopped: false,
      killed: [],
      retained: "gone",
      after: [null, null],
    });
  },
  70_000,
);

it.skipIf(skipsOnWindows("git-bash", "the fixture is a POSIX shell program"))(
  "follows a pass from its spawn on a Windows host",
  () => {
    expect(
      onWindows([
        'const observation = await import(lib + "/driver-observation.ts");',
        'const windows = await import(lib + "/driver/pass-windows-tasks.ts");',
        "let pid;",
        AS_WINDOWS,
        // The system's own process, which has no creator and no date.
        "await Bun.write('table.json', JSON.stringify([{ ProcessId: 4, ParentProcessId: 0, CreationDate: null, CommandLine: null }]));",
        "await observation.startDriverObservation(process.cwd(), '9', 'now', null, 'nonce');",
        "const result = await observation.runObservedPass([process.execPath, '-e', ''], { onSpawn: (handle) => { pid = handle.pid; } });",
        "const scan = await windows.scanWindowsPass(pid);",
        "console.log(JSON.stringify({ code: result.code, scan }));",
      ]),
    ).toEqual({ code: 0, scan: { tasks: [] } });
  },
  70_000,
);

it.skipIf(skipsOnWindows("git-bash", "the fixture is a POSIX shell program"))(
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

it.skipIf(skipsOnWindows("git-bash", "the fixture is a POSIX shell program"))(
  "judges an aged Windows lock by its holder's creation date",
  () => {
    expect(
      onWindows([
        'const { recordedHolderLive } = await import(lib + "/claim.ts");',
        `const { lockIdentity, ownIdentity } = await import(${JSON.stringify(join(import.meta.dir, "../../../plugin/shared/liveness.ts"))});`,
        AS_WINDOWS,
        "const list = (start) => Bun.write('table.json', JSON.stringify([{ ProcessId: process.pid, ParentProcessId: 1, CreationDate: start, CommandLine: 'bun' }]));",
        "await list('2026-01-01T00:00:00.0000000Z');",
        "const own = ownIdentity();",
        "const aged = new Date(Date.now() - 8 * 86_400_000).toISOString();",
        "const live = (start) => recordedHolderLive({ ...own, start, platform: 'win32', renewedAt: aged });",
        "const holder = live(own.start);",
        // The same pid, held by a process created at another time.
        "const reused = live('2025-12-31T23:59:00.0000000Z');",
        "const undated = live('');",
        "await Bun.write('table.json', 'unreadable');",
        "const unread = live('2025-12-31T23:58:00.0000000Z');",
        "console.log(JSON.stringify({ start: own.start, quick: lockIdentity().start, holder, reused, undated, unread }));",
      ]),
    ).toEqual({
      start: "2026-01-01T00:00:00.0000000Z",
      quick: "",
      holder: true,
      reused: false,
      undated: false,
      unread: true,
    });
  },
  70_000,
);

it.skipIf(skipsOnWindows("git-bash", "the fixture is a POSIX shell program"))(
  "keeps the locks of an ended Windows driver until the host has restarted",
  () => {
    expect(
      onWindows([
        'const { acquire, inspectLock } = await import(lib + "/driver/locks.ts");',
        'const record = await import(lib + "/driver/pending-pass-record.ts");',
        'const { driveDb } = await import(lib + "/state/db.ts");',
        'const { readLockRow } = await import(lib + "/state/lock.ts");',
        AS_WINDOWS,
        "const system = JSON.parse(await Bun.file('table.json').text());",
        "const dated = (pid, ms) => ({ ProcessId: pid, ParentProcessId: 1, CreationDate: ms === null ? null : new Date(ms).toISOString().replace('Z', '0000Z'), CommandLine: 'helper' });",
        "const list = (...rows) => Bun.write('table.json', JSON.stringify([...system, ...rows]));",
        "await list(dated(process.pid, Date.now() - 60_000));",
        "const locks = ['pr-drive-9', 'pr-drive-worktree-x'].map((name) => ({ stateDir: process.cwd() + '/state/clone', name, what: name }));",
        "for (const lock of locks) acquire(lock, '9');",
        "record.rememberPendingPass(locks, { token: '', pgid: 7, start: undefined }, 'unwitnessed');",
        "const fault = () => record.pendingPassFault(readLockRow(driveDb(locks[0].stateDir), locks[0].name), locks[0].stateDir);",
        "const before = await fault();",
        "const later = Date.now() + 60_000;",
        "await list(dated(700, later), dated(701, null));",
        "const undated = await fault();",
        "await Bun.write('table.json', 'unreadable');",
        "const unread = await fault();",
        "await list(dated(700, later), dated(701, later));",
        // Only younger processes are listed, and none that starts with the host.
        "const unwitnessed = await fault();",
        "const sessionManager = (ms) => ({ ...dated(500, ms), ParentProcessId: 4 });",
        "await list(sessionManager(Date.now() - 3_600_000), dated(700, later));",
        "const running = await fault();",
        "await list(sessionManager(later), dated(700, later));",
        "console.log(JSON.stringify({ before, undated, unread, unwitnessed, running, restarted: await fault() }));",
      ]),
    ).toEqual({
      before: expect.stringContaining("until the host has restarted"),
      undated: expect.stringContaining("until the host has restarted"),
      unread: expect.stringContaining("until the host has restarted"),
      unwitnessed: expect.stringContaining("until the host has restarted"),
      running: expect.stringContaining("until the host has restarted"),
      restarted: null,
    });
  },
  70_000,
);
