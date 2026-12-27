import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  expectSpawnExit,
  expectSpawnExitNot,
  type SpawnResult,
} from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { cleanEnv, runScript, scratchRepo } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Reported {
  spawn: SpawnResult;
  findings: { id: string; severity: string; message: string }[];
}

/** What config-fit reports for a repository whose configuration file is `config`. */
function run(config: string): Reported {
  const dir = scratchRepo({ ".config/jig.yaml": config });
  dirs.push(dir);
  const result = runScript(
    "config-fit.ts",
    ["--offline", "--json"],
    dir,
    cleanEnv(),
  );
  const spawn: SpawnResult = {
    exitCode: result.code,
    stdout: result.out,
    stderr: result.err,
  };
  expectSpawnExitNot(spawn, 2, "config-fit");
  const { findings } = JSON.parse(result.out) as Pick<Reported, "findings">;
  return { spawn, findings };
}

/** The ids config-fit reports for a repository whose configuration file is `config`. */
function reported(config: string): string[] {
  return run(config).findings.map((f) => f.id);
}

/** The message of the dispatcher-settings notice, if config-fit gives one. */
function notice(config: string): string | undefined {
  return run(config).findings.find(
    (f) => f.id === "unchecked:dispatch-settings",
  )?.message;
}

test("it reports configured dispatcher settings", () => {
  expect(reported("dispatch:\n  overlap:\n    max_per_file: 2\n")).toContain(
    "unchecked:dispatch-settings",
  );
});

test("it refuses a misspelt dispatch key and does not call it a dispatcher setting", () => {
  const { spawn, findings } = run("dispatch:\n  stalled_aftr: 30m\n");
  expect(findings).toContainEqual(
    expect.objectContaining({
      id: "unknown:dispatch.stalled_aftr",
      severity: "error",
    }),
  );
  expectSpawnExit(spawn, 1, "config-fit");
  expect(findings.map((f) => f.id)).not.toContain(
    "unchecked:dispatch-settings",
  );
});

test("it names only the dispatcher settings the file sets", () => {
  expect(
    notice(
      [
        "dispatch:",
        "  stalled_aftr: 30m",
        "  person: octocat",
        "  epic_width: 2",
        "  stalled_after: 30m",
        "",
      ].join("\n"),
    ),
  ).toBe(
    "The configuration schema identifies dispatch.stalled_after as a dispatcher setting.",
  );
});

test("it does not count an unknown, empty or unset value under a dispatcher key", () => {
  for (const config of [
    "dispatch:\n  overlap:\n    max_per_flie: 2\n",
    "dispatch:\n  overlap: {}\n",
    "dispatch:\n  allowed_providers: null\n",
  ])
    expect(notice(config)).toBeUndefined();
});

test("it requires a nested setting to be supplied as a nested YAML key", () => {
  expect(notice('dispatch:\n  "overlap.max_per_file": 2\n')).toBeUndefined();
  expect(notice("dispatch:\n  overlap:\n    max_per_file: 2\n")).toBe(
    "The configuration schema identifies dispatch.overlap as a dispatcher setting.",
  );
});

test("it says nothing of the dispatcher where only local settings are declared", () => {
  expect(reported("dispatch:\n  labels:\n    enabled: false\n")).not.toContain(
    "unchecked:dispatch-settings",
  );
  expect(reported("issue_tracker:\n  adapter: github\n")).not.toContain(
    "unchecked:dispatch-settings",
  );
});
