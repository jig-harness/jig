import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { expectSpawnExitNot } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { cleanEnv, runScript, scratchRepo } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** The ids config-fit reports for a repository whose configuration file is `config`. */
function reported(config: string): string[] {
  const dir = scratchRepo({ ".config/jig.yaml": config });
  dirs.push(dir);
  const run = runScript(
    "config-fit.ts",
    ["--offline", "--json"],
    dir,
    cleanEnv(),
  );
  expectSpawnExitNot(
    { exitCode: run.code, stdout: run.out, stderr: run.err },
    2,
    "config-fit",
  );
  const { findings } = JSON.parse(run.out) as { findings: { id: string }[] };
  return findings.map((f) => f.id);
}

test("it says the dispatcher's own settings are left to the dispatcher", () => {
  expect(reported("dispatch:\n  overlap:\n    max_per_file: 2\n")).toContain(
    "unchecked:dispatch-settings",
  );
});

test("it does not call a misspelt dispatch key a dispatcher setting", () => {
  const findings = reported("dispatch:\n  stalled_aftr: 30m\n");
  expect(findings).toContain("unknown:dispatch.stalled_aftr");
  expect(findings).not.toContain("unchecked:dispatch-settings");
});

test("it says nothing of the dispatcher where only local settings are declared", () => {
  expect(reported("dispatch:\n  labels:\n    enabled: false\n")).not.toContain(
    "unchecked:dispatch-settings",
  );
  expect(reported("issue_tracker:\n  adapter: github\n")).not.toContain(
    "unchecked:dispatch-settings",
  );
});
