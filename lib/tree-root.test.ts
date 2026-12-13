import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExited } from "./test-helpers/expect-spawn-exit.ts";
import {
  DRAIN_GRACE_MS,
  endTree,
  readBounded,
  spawnRooted,
} from "./tree-root.ts";

const cwd = tmpdir();
const TREE_ROOT = join(import.meta.dir, "tree-root.ts");
const bun = (script: string) => [process.execPath, "-e", script];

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
    // reach the tree it leads.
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
  const { child, ended } = spawnRooted(
    bun(
      "const c = Bun.spawn([process.execPath, '-e', 'console.log(process.pid); setTimeout(() => {}, 30000)'], { stdout: 'pipe', stderr: 'inherit' }); const { value } = await c.stdout.getReader().read(); process.stdout.write(value); process.exit(0)",
    ),
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  const output = new Response(child.stdout).text();
  const end = await ended;
  endTree(child.pid, "SIGKILL");
  const stdout = await output;
  expect(end.reported).toBe(true);
  expect(Date.now() - started).toBeLessThan(10_000);
  const pid = Number(stdout.trim());
  expect(pid).toBeGreaterThan(0);
  expect(await goneWithin(pid, 5_000)).toBe(true);
}, 20_000);

test("a command that is ended loses its tree", async () => {
  const { child, ended } = spawnRooted(bun("setTimeout(() => {}, 30000)"), {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  endTree(child.pid, "SIGKILL");
  const end = await ended;
  expect(end.reported).toBe(true);
  expect(await goneWithin(child.pid, 5_000)).toBe(true);
}, 20_000);

// A descendant that detaches itself leaves the tree's group: it inherits the
// pipes and outlives the command, so ending the tree does not close them,
// and the read is bounded instead of pending.
test("a descendant that detached itself holds the output no longer than the read's grace", async () => {
  const started = Date.now();
  const { child, ended } = spawnRooted(
    bun(
      "console.log('kept'); const c = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 15000)'], { stdout: 'inherit', stderr: 'inherit', detached: true }); c.unref(); process.exit(0)",
    ),
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  const output = readBounded(child.stdout, ended);
  const end = await ended;
  endTree(child.pid, "SIGKILL");
  const stdout = await output;
  expect(end).toEqual({ code: 0, reported: true });
  expect(stdout).toBe("kept\n");
  expect(Date.now() - started).toBeLessThan(DRAIN_GRACE_MS + 8_000);
}, 20_000);

// Only the tree's group is signalled: a pid whose group is gone, as the
// leader's is once it has been reaped, may be another process's, and is
// never signalled on its own.
test.skipIf(process.platform === "win32")(
  "a pid that leads no process group is not signalled",
  async () => {
    const command = Bun.spawn(
      [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
      { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    try {
      endTree(command.pid, "SIGKILL");
      expect(await goneWithin(command.pid, 500)).toBe(false);
    } finally {
      command.kill("SIGKILL");
      await command.exited;
    }
  },
  20_000,
);
