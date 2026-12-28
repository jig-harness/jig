import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { identityOf } from "../../lib/test-reap-children.ts";
import { endWithDescendantGroups, runRooted } from "./child.ts";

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
const completed = await runRooted([process.execPath, "-e", "console.log('complete')"], { cwd: "." });
console.log(JSON.stringify({ run, completed }));`;
    const ran = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...process.env, PATH: "/nonexistent" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    expectSpawnExit(ran, 0, "deadline without ps");
    const { run, completed } = JSON.parse(ran.stdout.toString()) as {
      run: { timedOut: boolean; code: number; stderr: string };
      completed: { reported: boolean; stdout: string };
    };
    expect(completed.reported).toBe(true);
    expect(completed.stdout.trim()).toBe("complete");
    expect(run.timedOut).toBe(true);
    // The root's own exit by SIGKILL, not the grace for one that stayed alive.
    expect(run.code).toBe(137);
    expect(run.stderr).toContain(
      "processes may still be running: descendants could not be listed: ps could not start",
    );
  },
  30_000,
);

test.skipIf(skipsOnWindows("process-lifecycle", "lists processes with ps"))(
  "cleanup shares one total budget across repeated ps calls and still kills already-stopped groups",
  async () => {
    const realPs = Bun.which("ps");
    if (!realPs) throw new Error("expected ps on PATH");
    const dir = mkdtempSync(join(tmpdir(), "jig-child-slow-ps-"));
    const countFile = join(dir, "count");
    const secondCallFile = join(dir, "second-call");
    const fakePs = join(dir, "ps");
    writeFileSync(
      fakePs,
      `#!/bin/sh
n=0
if [ -f ${JSON.stringify(countFile)} ]; then
  n=$(cat ${JSON.stringify(countFile)})
fi
n=$((n + 1))
printf '%s' "$n" > ${JSON.stringify(countFile)}
if [ "$n" -eq 1 ]; then
  sleep 3
  exec ${JSON.stringify(realPs)} "$@"
fi
printf '%s' "$n" > ${JSON.stringify(secondCallFile)}
sleep 4
exec ${JSON.stringify(realPs)} "$@"
`,
    );
    chmodSync(fakePs, 0o755);
    let childPid: number | undefined;
    try {
      const detach =
        'const c=Bun.spawn(["sleep","60"],{detached:true,stdio:["ignore","inherit","inherit"]});console.log(c.pid);await c.exited';
      const script = `import { runRooted } from ${JSON.stringify(`${import.meta.dirname}/child.ts`)};
const t0 = performance.now();
const run = await runRooted([process.execPath, "-e", ${JSON.stringify(detach)}], { cwd: ".", timeoutSec: 1 });
console.log(JSON.stringify({ run, elapsedMs: performance.now() - t0 }));`;
      const ran = Bun.spawnSync([process.execPath, "-e", script], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 25_000,
      });
      expectSpawnExit(ran, 0, "bounded cleanup across repeated ps calls");
      const { run, elapsedMs } = JSON.parse(ran.stdout.toString()) as {
        run: { timedOut: boolean; stdout: string; stderr: string };
        elapsedMs: number;
      };
      childPid = Number(run.stdout.trim());
      expect(childPid).toBeGreaterThan(0);
      expect(run.timedOut).toBe(true);
      expect(existsSync(secondCallFile)).toBe(true);
      // 1 s command timeout + 5 s total cleanup budget, not 3 s + 4 s.
      expect(elapsedMs).toBeLessThan(7_000);
      expect(run.stderr).toContain(
        "processes may still be running: descendants could not be listed: ps stopped by SIGKILL",
      );
      const deadline = performance.now() + 5_000;
      while (
        (await identityOf(childPid)) !== null &&
        performance.now() < deadline
      )
        await Bun.sleep(50);
      expect(await identityOf(childPid)).toBeNull();
    } finally {
      if (childPid && childPid > 0) {
        try {
          process.kill(-childPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(skipsOnWindows("process-lifecycle", "needs sleep"))(
  "an exhausted cleanup budget skips ps and still sends the final signal to the root group",
  async () => {
    const child = Bun.spawn(["sleep", "60"], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
    });
    try {
      const failure = endWithDescendantGroups(child.pid, "SIGKILL", 0);
      expect(failure).toBe("descendant discovery timed out after 0 ms");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  },
  10_000,
);
