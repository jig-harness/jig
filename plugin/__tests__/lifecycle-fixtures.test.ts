/** A lifecycle machine lasts as long as its test (`lifecycle-fixtures.ts`). */
import { expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { jigTestTimeout, machine, SCHEDULERS } from "./lifecycle-fixtures.ts";

const onWindows = skipsOnWindows(
  "powershell",
  "the platform schedulers the jobs are written for are launchd, systemd and cron",
);

const roots: string[] = [];

test.skipIf(onWindows)(
  "a test's machines last until it ends",
  () => {
    for (const variant of SCHEDULERS) {
      const m = machine(variant);
      cpSync(m.plugin, join(m.root, "next-release"), { recursive: true });
      roots.push(m.root);
    }
    for (const root of roots) expect(existsSync(root)).toBe(true);
  },
  SCHEDULERS.length * jigTestTimeout(0),
);

test.skipIf(onWindows)("no machine is left once its test has ended", () => {
  expect(roots).toHaveLength(SCHEDULERS.length);
  expect(
    readdirSync(tmpdir()).filter((name) => name.startsWith("jig-lifecycle-")),
  ).toEqual([]);
});
