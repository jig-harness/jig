/** A lifecycle machine lasts as long as its test (`lifecycle-fixtures.ts`). */
import { expect, onTestFinished, test } from "bun:test";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { jigTestTimeout, machine, SCHEDULERS } from "./lifecycle-fixtures.ts";

const onWindows = skipsOnWindows(
  "powershell",
  "the platform schedulers the jobs are written for are launchd, systemd and cron",
);

test.skipIf(onWindows)(
  "a test's machines last until it ends, and are removed when it does",
  () => {
    const roots: string[] = [];
    for (const variant of SCHEDULERS) {
      const m = machine(variant);
      cpSync(m.plugin, join(m.root, "next-release"), { recursive: true });
      roots.push(m.root);
    }
    for (const root of roots) expect(existsSync(root)).toBe(true);
    // `onTestFinished` callbacks run in registration order, so this runs after
    // the removal hooks `machine()` registered for each root.
    onTestFinished(() => {
      for (const root of roots) expect(existsSync(root)).toBe(false);
    });
  },
  SCHEDULERS.length * jigTestTimeout(0),
);
