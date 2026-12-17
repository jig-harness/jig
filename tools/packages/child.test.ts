import { expect, test } from "bun:test";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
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
