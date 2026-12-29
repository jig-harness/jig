import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExited } from "./test-helpers/expect-spawn-exit.ts";
import {
  afterGrace,
  DRAIN_GRACE_MS,
  endWindowsTree,
  GRACE_TURN_MS,
  ownedTreeCount,
  readBounded,
  settleRooted,
  spawnRooted,
} from "./tree-root.ts";

const cwd = tmpdir();
const TREE_ROOT = join(import.meta.dir, "tree-root.ts");
const bun = (script: string) => [process.execPath, "-e", script];
/** A command that is still running when the test ends it. */
const sleeping = bun("setTimeout(() => {}, 30000)");

/** Whether a process is still alive, polled until it is gone or the deadline passes. */
async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(50);
  }
  return false;
}

/** Positive process id written to `path`, polled until present or `ms` passes. */
async function pidWithin(path: string, ms: number): Promise<number> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8").trim();
      if (/^[1-9][0-9]*$/.test(text)) return Number(text);
    }
    if (Date.now() >= deadline) return 0;
    await Bun.sleep(10);
  }
}

/** The first message the shim reports over IPC. */
function reportFrom(argv: string[]): {
  child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  reported: Promise<unknown>;
} {
  const report = Promise.withResolvers<unknown>();
  const child = Bun.spawn([process.execPath, TREE_ROOT, ...argv], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ipc: (message: unknown) => report.resolve(message),
  });
  return { child, reported: report.promise };
}

test("the shim reports the command's exit code and stays its tree's root", async () => {
  const { child, reported } = reportFrom(bun("process.exit(3)"));
  try {
    expect(await reported).toEqual({ exitCode: 3 });
    // The command has ended; the root has not, so `taskkill /T` can still
    // reach the tree it leads, and the root's pid is never another's.
    expect(await goneWithin(child.pid, 500)).toBe(false);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}, 20_000);

test("the shim passes the command's output through, and ends with it without a caller", async () => {
  // Without an IPC channel there is nobody to report to, so the shim ends
  // with the command rather than waiting to be ended.
  const shim = Bun.spawn(
    [
      process.execPath,
      TREE_ROOT,
      ...bun("console.log('shown'); process.exit(3)"),
    ],
    { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  await expectSpawnExited(shim, 3);
});

// A descendant that inherited the pipes keeps them open after the command
// ends: ending the tree is what closes them, and the read that follows only
// completes once it has.
test("a descendant holding the output is ended with the tree", async () => {
  const started = Date.now();
  const tree = spawnRooted(
    bun(
      "const c = Bun.spawn([process.execPath, '-e', 'console.log(process.pid); setTimeout(() => {}, 30000)'], { stdout: 'pipe', stderr: 'inherit' }); const { value } = await c.stdout.getReader().read(); process.stdout.write(value); process.exit(0)",
    ),
    { cwd, stdout: "pipe", stderr: "pipe", timeoutSec: 30 },
  );
  const output = readBounded(tree.child.stdout, tree.ended);
  const end = await tree.ended;
  tree.end("SIGKILL");
  const stdout = await output;
  tree.release();
  expect(end.reported).toBe(true);
  expect(Date.now() - started).toBeLessThan(10_000);
  // The read was complete: the tree ended the descendant before the grace.
  expect(stdout.complete).toBe(true);
  const pid = Number(stdout.text.trim());
  expect(pid).toBeGreaterThan(0);
  expect(await goneWithin(pid, 5_000)).toBe(true);
}, 20_000);

test("a command that is ended before it ends reports no status", async () => {
  const tree = spawnRooted(sleeping, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: 30,
  });
  tree.end("SIGKILL");
  const end = await tree.ended;
  tree.release();
  // The root was killed before the command could report its code, so no
  // caller can read its exit as a verdict.
  expect(end.reported).toBe(false);
  expect(await goneWithin(tree.child.pid, 5_000)).toBe(true);
}, 20_000);

test("the shim reports a command it cannot start", async () => {
  const tree = spawnRooted(["definitely-not-a-real-binary-xyz"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: 30,
  });
  const output = readBounded(tree.child.stdout, tree.ended);
  const end = await tree.ended;
  tree.end("SIGKILL");
  await output;
  tree.release();
  expect(end.startError?.code).toBe("ENOENT");
  expect(end.reported).toBe(false);
}, 20_000);

test("an unusable deadline is refused before the command starts", async () => {
  const marker = join(
    tmpdir(),
    `tree-root-deadline-${process.pid}-${Date.now()}`,
  );
  try {
    const command = bun(
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started"); process.exit(0)`,
    );
    for (const timeoutSec of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() =>
        spawnRooted(command, {
          cwd,
          stdout: "pipe",
          stderr: "pipe",
          timeoutSec,
        }),
      ).toThrow();
    await Bun.sleep(500);
    // No tree started, so the command never ran and the deadline was
    // validated before anything was spawned.
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(marker, { force: true });
  }
}, 20_000);

// A descendant that detaches itself leaves the tree's group: it inherits the
// pipes and outlives the command, so ending the tree does not close them,
// and the read is bounded instead of pending.
test("a descendant that detached itself holds the output no longer than the read's grace", async () => {
  const started = Date.now();
  const tree = spawnRooted(
    bun(
      "console.log('kept'); const c = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 15000)'], { stdout: 'inherit', stderr: 'inherit', detached: true }); c.unref(); process.exit(0)",
    ),
    { cwd, stdout: "pipe", stderr: "pipe", timeoutSec: 30 },
  );
  const output = readBounded(tree.child.stdout, tree.ended);
  const end = await tree.ended;
  tree.end("SIGKILL");
  const stdout = await output;
  tree.release();
  expect(end).toEqual({ code: 0, reported: true });
  expect(stdout.text).toBe("kept\n");
  // The descendant still held the pipe when the grace closed it, so the
  // output is not complete and no caller may parse it as one.
  expect(stdout.complete).toBe(false);
  expect(Date.now() - started).toBeLessThan(DRAIN_GRACE_MS + 8_000);
}, 20_000);

// The gate runner runs its repository checks on the thread that reads its
// stages' output, and one can hold it for longer than the grace. Time in
// which nothing could be read is not time the command kept the pipe open.
test("a caller that blocks past the grace still reads the output to its end", async () => {
  const tree = spawnRooted(
    bun("process.stdout.write('x'.repeat(100_000)); process.exitCode = 3"),
    { cwd, stdout: "pipe", stderr: "pipe", timeoutSec: 30 },
  );
  const output = readBounded(tree.child.stdout, tree.ended);
  const end = await tree.ended;
  tree.end("SIGKILL");
  const exited = tree.rootExited();
  // Both graces have started, and neither the pipe's end nor the root's exit
  // has been delivered yet.
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  Bun.sleepSync(DRAIN_GRACE_MS + 500);
  const stdout = await output;
  expect(await exited).toBe(true);
  tree.release();
  expect(end).toEqual({ code: 3, reported: true });
  expect(stdout).toEqual({ text: "x".repeat(100_000), complete: true });
}, 30_000);

test("a block during the grace's last turn does not end it", async () => {
  const child = Bun.spawn(
    bun("console.log('up'); setTimeout(() => {}, 30000)"),
    { cwd, stdio: ["ignore", "pipe", "ignore"] },
  );
  // Blocking from a read's delivery, as the gate runner does, puts the timers
  // ahead of the exit in the event loop's next pass.
  await child.stdout.getReader().read();
  const expired = Promise.withResolvers<string>();
  // One turn, so the first is the last.
  const stop = afterGrace(GRACE_TURN_MS, () => expired.resolve("expired"));
  child.kill("SIGKILL");
  Bun.sleepSync(GRACE_TURN_MS * 10);
  const first = await Promise.race([
    child.exited.then(() => "exited"),
    expired.promise,
  ]);
  stop();
  expect(first).toBe("exited");
}, 20_000);

test("a grace ends even when every one of its turns is blocked", async () => {
  let expired = false;
  const stop = afterGrace(GRACE_TURN_MS * 3, () => {
    expired = true;
  });
  for (let block = 0; block < 20 && !expired; block += 1) {
    Bun.sleepSync(GRACE_TURN_MS * 2.5);
    await Bun.sleep(1);
  }
  stop();
  expect(expired).toBe(true);
}, 20_000);

test.skipIf(process.platform === "win32")(
  "a root that has not exited stays owned after release, so its end still reaches it",
  async () => {
    const tree = spawnRooted(sleeping, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeoutSec: 30,
    });
    try {
      // Nothing ended the tree, so its root is still running past the grace.
      expect(await tree.rootExited()).toBe(false);
      tree.release();
      tree.end("SIGKILL");
      expect(await tree.rootExited()).toBe(true);
      expect(await goneWithin(tree.child.pid, 5_000)).toBe(true);
    } finally {
      tree.child.kill("SIGKILL");
      await tree.child.exited;
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "a root released before exit is dropped from ownership once it exits",
  async () => {
    const signalled: number[] = [];
    const before = ownedTreeCount();
    const tree = spawnRooted(sleeping, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeoutSec: 30,
      endTree: (pid) => {
        signalled.push(pid);
        return undefined;
      },
    });
    try {
      expect(ownedTreeCount()).toBe(before + 1);
      // Release while the root is still alive: ownership stays until exit.
      tree.release();
      expect(ownedTreeCount()).toBe(before + 1);
      // Root exits later on its own (after release).
      tree.child.kill("SIGKILL");
      await tree.child.exited;
      const deadline = Date.now() + 2_000;
      while (ownedTreeCount() > before && Date.now() < deadline)
        await Bun.sleep(10);
      expect(ownedTreeCount()).toBe(before);
      // A subsequent end must not signal the already-exited PID.
      tree.end("SIGKILL");
      expect(signalled).toEqual([]);
    } finally {
      tree.child.kill("SIGKILL");
      await tree.child.exited;
    }
  },
  20_000,
);

class TaskkillStartError extends Error {}

test.skipIf(process.platform === "win32")(
  "a descendant in the tree's group that ignores SIGTERM is ended by the deadline",
  async () => {
    const tree = spawnRooted(
      bun(
        "const c = Bun.spawn([process.execPath, '-e', 'process.on(\"SIGTERM\", () => {}); console.log(process.pid); setTimeout(() => {}, 30000)'], { stdout: 'pipe', stderr: 'inherit' }); const { value } = await c.stdout.getReader().read(); process.stdout.write(value); setTimeout(() => {}, 30000)",
      ),
      { cwd, stdout: "pipe", stderr: "pipe", timeoutSec: 1 },
    );
    const output = readBounded(tree.child.stdout, tree.ended);
    try {
      const end = await tree.ended;
      expect(end.reported).toBe(false);
      expect(tree.timedOut()).toBe(true);
      tree.end("SIGKILL");
      const stdout = await output;
      const pid = Number(stdout.text.trim());
      expect(pid).toBeGreaterThan(0);
      // The deadline killed the whole group at once, so a descendant that
      // ignores SIGTERM was ended with the root.
      expect(await goneWithin(pid, 5_000)).toBe(true);
      expect(await tree.rootExited()).toBe(true);
    } finally {
      tree.release();
      tree.child.kill("SIGKILL");
      await tree.child.exited;
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "a deadline whose cleanup cannot end the root settles the end unreported and keeps the root owned",
  async () => {
    const tree = spawnRooted(sleeping, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeoutSec: 0.15,
      endTree: () => "cleanup refused",
    });
    try {
      const end = await tree.ended;
      expect(end.reported).toBe(false);
      expect(tree.timedOut()).toBe(true);
      expect(tree.cleanupError()).toBe("cleanup refused");
      expect(await tree.rootExited()).toBe(false);
      const owned = ownedTreeCount();
      tree.release();
      // Still alive, so still owned: a signal to this process still ends it.
      expect(ownedTreeCount()).toBe(owned);
      tree.child.kill("SIGKILL");
      await tree.child.exited;
      expect(ownedTreeCount()).toBe(owned - 1);
    } finally {
      tree.child.kill("SIGKILL");
      await tree.child.exited;
    }
  },
  20_000,
);

test("endWindowsTree falls back to killing the shim and reports failure when taskkill throws or fails", async () => {
  const killed: number[] = [];
  expect(
    await endWindowsTree(
      42,
      () => ({ success: true, exitCode: 0, stderr: "" }),
      (pid) => killed.push(pid),
    ),
  ).toBeUndefined();
  expect(killed).toEqual([]);

  const threw = await endWindowsTree(
    43,
    () => {
      throw new TaskkillStartError("spawn ENOENT");
    },
    (pid) => killed.push(pid),
  );
  expect(threw).toContain("taskkill could not start");
  expect(threw).toContain("spawn ENOENT");
  expect(killed).toEqual([43]);

  const failed = await endWindowsTree(
    44,
    () => ({ success: false, exitCode: 128, stderr: "access denied" }),
    (pid) => killed.push(pid),
  );
  expect(failed).toContain("taskkill exited 128");
  expect(failed).toContain("access denied");
  expect(killed).toEqual([43, 44]);
});

test.skipIf(process.platform === "win32")(
  "the default taskkill runs asynchronously and preserves its stderr",
  async () => {
    const dir = mkdtempSync(join(cwd, "jig-taskkill-"));
    try {
      // The helper cannot return the expected exit code until the caller
      // resumes after starting it. Bound the wait so a blocking spawn fails.
      writeFileSync(
        join(dir, "taskkill"),
        `#!/bin/sh
exec "${process.execPath}" -e '
  const fs = require("node:fs");
  const deadline = Date.now() + 3000;
  while (!fs.existsSync("ready")) {
    if (Date.now() >= deadline) process.exit(9);
    await Bun.sleep(10);
  }
  fs.writeSync(2, "x".repeat(1024 * 1024));
  fs.writeSync(2, "diagnostic tail");
  process.exitCode = 7;
'
`,
        { mode: 0o755 },
      );
      const child = Bun.spawn(
        bun(`
          // Force a real pipe's backpressure even on Bun versions that
          // eagerly buffer a subprocess's stderr by default.
          const spawn = Bun.spawn;
          Bun.spawn = (args, options) => spawn(args, { ...options, lazy: true });
          const { endWindowsTree } = await import(${JSON.stringify(TREE_ROOT)});
          const result = endWindowsTree(42, undefined, (pid) => {
            if (pid !== 42) process.exit(2);
          });
          require("node:fs").writeFileSync("ready", "");
          const diagnostic = await result;
          if (!diagnostic?.startsWith("taskkill exited 7: ") ||
              !diagnostic.endsWith("diagnostic tail")) {
            console.error(diagnostic?.slice(0, 100));
            process.exitCode = 1;
          }
        `),
        {
          cwd: dir,
          env: {
            ...process.env,
            PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      await expectSpawnExited(child, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "caller cleanup joins the attempt already started by the deadline",
  async () => {
    const finish = Promise.withResolvers<string>();
    const pids: number[] = [];
    const tree = spawnRooted(sleeping, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeoutSec: 0.1,
      endTree: (pid) => {
        pids.push(pid);
        return finish.promise;
      },
    });
    try {
      expect((await tree.ended).reported).toBe(false);
      expect(tree.timedOut()).toBe(true);
      tree.end("SIGKILL");
      expect(pids).toEqual([tree.child.pid]);
      process.kill(-tree.child.pid, "SIGKILL");
      finish.resolve("cleanup failed");
      expect(await tree.rootExited()).toBe(true);
      expect(tree.cleanupError()).toBe("cleanup failed");
    } finally {
      finish.resolve("cleanup failed");
      tree.release();
      if (tree.child.signalCode === null && tree.child.exitCode === null)
        process.kill(-tree.child.pid, "SIGKILL");
      await tree.child.exited;
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "root exit still waits for the cleanup result after the root-exit grace",
  async () => {
    const finish = Promise.withResolvers<string | undefined>();
    const tree = spawnRooted(bun("process.exit(0)"), {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeoutSec: 30,
      endTree: (pid) => {
        process.kill(-pid, "SIGKILL");
        return finish.promise;
      },
    });
    try {
      expect((await tree.ended).code).toBe(0);
      tree.end("SIGKILL");
      await tree.child.exited;
      const outcome = tree.rootExited();
      // Keep the helper pending past the shim's two-second exit grace.
      const grace = Promise.withResolvers<void>();
      afterGrace(3_000, grace.resolve);
      await grace.promise;
      finish.resolve("late taskkill failure");
      expect(await outcome).toBe(true);
      expect(tree.cleanupError()).toBe("late taskkill failure");
    } finally {
      finish.resolve(undefined);
      tree.release();
      tree.child.kill("SIGKILL");
      await tree.child.exited;
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "deadline cleanup failure kills the shim without throwing and surfaces cleanupError separately from rootExited",
  async () => {
    const tree = spawnRooted(sleeping, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeoutSec: 0.15,
      endTree: (pid) =>
        endWindowsTree(
          pid,
          () => {
            throw new TaskkillStartError("taskkill missing");
          },
          (target) => process.kill(-target, "SIGKILL"),
        ),
    });
    try {
      const end = await tree.ended;
      expect(end.reported).toBe(false);
      expect(tree.timedOut()).toBe(true);
      expect(await tree.rootExited()).toBe(true);
      expect(tree.cleanupError()).toContain("taskkill could not start");
      expect(tree.cleanupError()).toContain("taskkill missing");
    } finally {
      tree.release();
      tree.child.kill("SIGKILL");
      await tree.child.exited;
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "a later end reaches a root left alive after an earlier asynchronous cleanup settled",
  async () => {
    let calls = 0;
    const tree = spawnRooted(sleeping, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeoutSec: 30,
      endTree: async (pid) => {
        calls += 1;
        await Bun.sleep(10);
        if (calls === 1) return "first cleanup left root alive";
        process.kill(-pid, "SIGKILL");
        return undefined;
      },
    });
    try {
      tree.end("SIGKILL");
      expect(await tree.rootExited()).toBe(false);
      expect(calls).toBe(1);
      expect(tree.cleanupError()).toBe("first cleanup left root alive");
      // The first asynchronous cleanup settled with the root still alive, so
      // a subsequent end must still reach it.
      tree.end("SIGKILL");
      expect(await tree.rootExited()).toBe(true);
      expect(calls).toBe(2);
      expect(await goneWithin(tree.child.pid, 5_000)).toBe(true);
    } finally {
      tree.release();
      if (tree.child.signalCode === null && tree.child.exitCode === null)
        process.kill(-tree.child.pid, "SIGKILL");
      await tree.child.exited;
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "repeated shutdown signals wait for asynchronous cleanup before re-raising",
  async () => {
    const dir = mkdtempSync(join(cwd, "jig-sigterm-async-"));
    const readyFile = join(dir, "ready");
    const cleanupStarted = join(dir, "cleanup-started");
    const markerFile = join(dir, "cleaned");
    let rootPid = 0;
    try {
      const child = Bun.spawn(
        bun(`
          const fs = require("node:fs");
          const { spawnRooted } = await import(${JSON.stringify(TREE_ROOT)});
          const tree = spawnRooted(
            [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
            {
              cwd: ${JSON.stringify(dir)},
              stdout: "pipe",
              stderr: "pipe",
              timeoutSec: 30,
              endTree: async (pid) => {
                fs.writeFileSync(${JSON.stringify(cleanupStarted)}, "");
                await Bun.sleep(750);
                fs.writeFileSync(${JSON.stringify(markerFile)}, "cleaned");
                process.kill(-pid, "SIGKILL");
                return undefined;
              },
            },
          );
          const readyTmp = ${JSON.stringify(`${readyFile}.tmp`)};
          fs.writeFileSync(readyTmp, String(tree.child.pid));
          fs.renameSync(readyTmp, ${JSON.stringify(readyFile)});
          setTimeout(() => {}, 30000);
        `),
        { cwd: dir, stdout: "pipe", stderr: "pipe" },
      );
      rootPid = await pidWithin(readyFile, 5_000);
      expect(existsSync(readyFile)).toBe(true);
      expect(rootPid).toBeGreaterThan(0);

      child.kill("SIGTERM");
      const cleanupDeadline = Date.now() + 5_000;
      while (!existsSync(cleanupStarted) && Date.now() < cleanupDeadline)
        await Bun.sleep(10);
      expect(existsSync(cleanupStarted)).toBe(true);
      child.kill("SIGTERM");
      await child.exited;

      expect(child.signalCode).toBe("SIGTERM");
      expect(existsSync(markerFile)).toBe(true);
      expect(readFileSync(markerFile, "utf8")).toBe("cleaned");
      expect(await goneWithin(rootPid, 5_000)).toBe(true);
    } finally {
      if (rootPid > 0) {
        try {
          process.kill(-rootPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "settleRooted keeps reading from spawn and starts the drain grace only after bounded cleanup",
  async () => {
    const payload = `${"x".repeat(128 * 1024)}123\n`;
    const tree = spawnRooted(
      bun(
        "process.stdout.write('x'.repeat(128 * 1024) + '123\\n'); process.exitCode = 0",
      ),
      {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        timeoutSec: 1,
        endTree: async (pid) => {
          await Bun.sleep(DRAIN_GRACE_MS + 300);
          process.kill(-pid, "SIGKILL");
          return undefined;
        },
      },
    );
    const settled = settleRooted(tree);
    const output = readBounded(tree.child.stdout, settled);
    try {
      const [result, stdout] = await Promise.all([settled, output]);
      expect(result).toEqual({
        end: { code: 0, reported: true },
        rootGone: true,
        cleanupError: undefined,
        timedOut: false,
      });
      expect(stdout).toEqual({ text: payload, complete: true });
    } finally {
      tree.release();
      if (tree.child.signalCode === null && tree.child.exitCode === null)
        process.kill(-tree.child.pid, "SIGKILL");
      await tree.child.exited;
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "settleRooted still bounds output when a detached descendant holds the pipe after slow cleanup",
  async () => {
    const started = Date.now();
    const tree = spawnRooted(
      bun(
        "console.log('kept'); const c = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 15000)'], { stdout: 'inherit', stderr: 'inherit', detached: true }); c.unref(); process.exit(0)",
      ),
      {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        timeoutSec: 30,
        endTree: async (pid) => {
          await Bun.sleep(300);
          process.kill(-pid, "SIGKILL");
          return undefined;
        },
      },
    );
    const settled = settleRooted(tree);
    const output = readBounded(tree.child.stdout, settled);
    try {
      const [result, stdout] = await Promise.all([settled, output]);
      expect(result).toEqual({
        end: { code: 0, reported: true },
        rootGone: true,
        cleanupError: undefined,
        timedOut: false,
      });
      expect(stdout).toEqual({ text: "kept\n", complete: false });
      expect(Date.now() - started).toBeLessThan(DRAIN_GRACE_MS + 8_000);
    } finally {
      tree.release();
      if (tree.child.signalCode === null && tree.child.exitCode === null)
        process.kill(-tree.child.pid, "SIGKILL");
      await tree.child.exited;
    }
  },
  20_000,
);
