import { expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { identityOf } from "../../lib/test-reap-children.ts";
import { runRooted } from "./child.ts";

test.skipIf(skipsOnWindows("process-lifecycle", "needs sh and sleep"))(
  "output that was not read to its end is no result",
  async () => {
    const whole = await runRooted(["sh", "-c", "echo all"], { cwd: "." });
    expect(whole.reported).toBe(true);
    // A process in its own session keeps the pipe open after the command ends.
    const detach =
      'Bun.spawn(["sleep","20"],{detached:true,stdio:["ignore","inherit","inherit"]}).unref();console.log("part")';
    const cut = await runRooted([process.execPath, "-e", detach], {
      cwd: ".",
    });
    expect(cut.reported).toBe(false);
  },
  30_000,
);

test.skipIf(skipsOnWindows("process-lifecycle", "needs sleep"))(
  "the deadline ends a descendant in a process group of its own",
  async () => {
    const detach =
      'const c=Bun.spawn(["sleep","60"],{detached:true,stdio:["ignore","inherit","inherit"]});console.log(c.pid);await c.exited';
    const run = await runRooted([process.execPath, "-e", detach], {
      cwd: ".",
      timeoutSec: 3,
    });
    expect(run.timedOut).toBe(true);
    const pid = Number(run.stdout);
    expect(pid).toBeGreaterThan(0);
    const deadline = performance.now() + 5_000;
    while ((await identityOf(pid)) !== null && performance.now() < deadline)
      await Bun.sleep(50);
    expect(await identityOf(pid)).toBeNull();
  },
  30_000,
);

test.skipIf(skipsOnWindows("process-lifecycle", "lists processes with ps"))(
  "a deadline without a process listing still ends the root's group and says so",
  () => {
    const script = `import { runRooted } from ${JSON.stringify(`${import.meta.dirname}/child.ts`)};
const run = await runRooted([process.execPath, "-e", "await Bun.sleep(20_000)"], { cwd: ".", timeoutSec: 1 });
console.log(JSON.stringify(run));`;
    const ran = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...process.env, PATH: "/nonexistent" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    expectSpawnExit(ran, 0, "deadline without ps");
    const run = JSON.parse(ran.stdout.toString()) as {
      timedOut: boolean;
      code: number;
      stderr: string;
    };
    expect(run.timedOut).toBe(true);
    // The root's own exit by SIGKILL, not the grace for one that stayed alive.
    expect(run.code).toBe(137);
    expect(run.stderr).toContain(
      "processes may still be running: descendants could not be listed: ps could not start",
    );
  },
  30_000,
);
