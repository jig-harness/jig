import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExited } from "./test-helpers/expect-spawn-exit.ts";
import { endTree, spawnRooted } from "./tree-root.ts";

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
