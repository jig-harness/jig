import { expect, test } from "bun:test";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { runRooted } from "./child.ts";

test.skipIf(skipsOnWindows("process-lifecycle", "needs sh and setsid"))(
  "output that was not read to its end is no result",
  async () => {
    const whole = await runRooted(["sh", "-c", "echo all"], { cwd: "." });
    expect(whole.reported).toBe(true);
    // A process in its own session keeps the pipe open after the command ends.
    const cut = await runRooted(["sh", "-c", "setsid sleep 20 & echo part"], {
      cwd: ".",
    });
    expect(cut.reported).toBe(false);
  },
  30_000,
);
