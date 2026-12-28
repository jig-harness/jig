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
import { expectSpawnExited } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";

const posixTest = test.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "cancellation is witnessed through POSIX shell shims and process signals",
  ),
);

const pausedCommand = String.raw`#!/bin/sh
printf '%s\n' "$*" > "$JIG_TEST_READ_PID.args"
printf '%s\n' "$$" > "$JIG_TEST_READ_PID"
exec sleep 20
`;

async function cancelRead(binding: string, stage: string) {
  const dir = mkdtempSync(join(tmpdir(), "jig-read-cancel-"));
  const pidFile = join(dir, "child.pid");
  const ghFile = join(dir, "gh");
  const gitFile = join(dir, "git");
  writeFileSync(ghFile, pausedCommand, { mode: 0o755 });
  writeFileSync(gitFile, pausedCommand, { mode: 0o755 });
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures/gh-conditional-cancel.ts"),
      binding,
      stage,
      dir,
    ],
    {
      cwd: dir,
      env: {
        PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
        GH_CONFIG_DIR: join(dir, "gh-config"),
        JIG_TEST_READ_PID: pidFile,
        JIG_GH_CACHE_DIR: join(dir, "cache"),
        JIG_GH_CACHE: stage.startsWith("whole") ? "off" : "on",
        JIG_GH_DIRECT_FETCH: "off",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    },
  );
  try {
    await expectSpawnExited(child, 0);
    const output = JSON.parse(await new Response(child.stdout).text());
    expect(output.cancelled).toBe(true);
    expect(output.elapsedMs).toBeLessThan(4_000);
    if (stage === "admission") expect(existsSync(pidFile)).toBe(false);
    else {
      expect(output.childWasRunning).toBe(true);
      expect(output.childGone).toBe(true);
    }
    if (stage === "owner")
      expect(readFileSync(`${pidFile}.args`, "utf8")).toMatch(/^api user\b/);
    if (stage.endsWith("-scope"))
      expect(readFileSync(`${pidFile}.args`, "utf8")).toMatch(/^-C .+ config /);
  } finally {
    child.kill();
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const binding of ["shared", "drive-pr"]) {
  for (const stage of ["admission", "page", "whole", "conditional"]) {
    posixTest(
      `${binding} read cancels during ${stage}`,
      () => cancelRead(binding, stage),
      20_000,
    );
  }
}

posixTest(
  "drive-pr read cancels a running repository scope probe",
  () => cancelRead("drive-pr", "scope"),
  20_000,
);

posixTest(
  "a read cancels its cold quota owner discovery",
  () => cancelRead("shared", "owner"),
  20_000,
);

for (const stage of ["transport-scope", "whole-scope"]) {
  posixTest(
    `drive-pr read cancels ${stage} resolution`,
    () => cancelRead("drive-pr", stage),
    20_000,
  );
}
