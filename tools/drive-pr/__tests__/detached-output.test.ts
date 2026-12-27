// The console file of a detached launch stays bounded while its writers keep
// their descriptors, and keeps the start and the end of what they wrote.
import { expect, test } from "bun:test";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cutHistory,
  cutOutput,
  outputTail,
} from "../../../packages/harness/src/skills/drive-pr/lib/detached-output.ts";
import { expectSpawnExited } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { pollUntil } from "./drive-loop-harness.ts";

const MODULE = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib/detached-output.ts",
);

const file = () =>
  join(mkdtempSync(join(tmpdir(), "detached-output-")), "drive-arm-1.out");

test("a cut keeps the start and the end, and an open writer appends after them", () => {
  const path = file();
  const fd = openSync(path, "a");
  try {
    writeSync(fd, `startup refused\n${"x".repeat(5000)}\nlatest line\n`);
    cutOutput(path, 10_000, 16, 12);
    expect(statSync(path).size).toBeGreaterThan(5000);
    cutOutput(path, 1000, 16, 12);
    writeSync(fd, "after the cut\n");
  } finally {
    closeSync(fd);
  }
  expect(readFileSync(path, "utf8")).toBe(
    "startup refused\n\n[5001 bytes of output left out]\nlatest line\nafter the cut\n",
  );
});

test("a new launch keeps only the recent end of earlier output", () => {
  const path = file();
  cutHistory(path);
  writeFileSync(path, `${"x".repeat(2 * 1024 * 1024)}\nlast launch\n`);
  cutHistory(path);
  expect(statSync(path).size).toBeLessThan(300 * 1024);
  expect(readFileSync(path, "utf8")).toEndWith("last launch\n");
});

test("the tail holds only the lines written after the launch began", () => {
  const path = file();
  writeFileSync(path, "earlier launch\n");
  const from = statSync(path).size;
  writeFileSync(path, "one\ntwo\n", { flag: "a" });
  expect(outputTail(path, from)).toEqual(["one", "two"]);
});

test("a drive cuts its own output while it runs and hides the path from its children", async () => {
  const path = file();
  writeFileSync(path, "x".repeat(11 * 1024 * 1024));
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { boundOwnOutput } = await import(${JSON.stringify(MODULE)});
boundOwnOutput();
if (process.env.DRIVE_PR_ARM_OUTPUT !== undefined) process.exit(3);
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));`,
    ],
    {
      env: { ...process.env, DRIVE_PR_ARM_OUTPUT: path },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    expect(
      await pollUntil(() => statSync(path).size < 5 * 1024 * 1024, 400),
    ).toBe(true);
  } finally {
    child.stdin.end();
  }
  await expectSpawnExited(child, 0);
}, 60_000);
