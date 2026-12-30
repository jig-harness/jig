/**
 * consumer-config.ts: the gate command is the one value the procedure needs.
 * Each case builds a scratch repository and runs the script in it.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { scratchPolicyCommit } from "../../../drive-pr/__tests__/scratch-policy-commit.ts";

const SCRIPT = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/resolve-review-comments/consumer-config.ts",
);

let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "rrc-consumer-config-"));
});
afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

function runConfig(overlay: string, base?: string) {
  mkdirSync(join(repo, ".config"), { recursive: true });
  writeFileSync(join(repo, ".config", "jig.yaml"), overlay);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && k !== "JIG_OVERLAY" && !k.startsWith("JIG__"))
      env[k] = v;
  env.JIG_CONSUMER_ROOT = repo;
  env.JIG_USER_LAYER = "off";
  for (const name of Object.keys(env))
    if (name.startsWith("DRIVE_PR_") || name.startsWith("GIT_"))
      delete env[name];
  if (base !== undefined) {
    expectSpawnExit(
      Bun.spawnSync(["git", "init", "-q", repo], { env, stderr: "pipe" }),
      0,
    );
    env.DRIVE_PR_TARGET = "999";
    env.DRIVE_PR_POLICY_BASE = scratchPolicyCommit(repo, env, base);
  }
  const r = spawnSync(process.execPath, [SCRIPT], {
    cwd: repo,
    env,
    encoding: "utf8",
  });
  return { ...r, exitCode: r.status };
}

test("the gate command alone is a usable configuration", () => {
  // Any reviewer's threads are worked without a reviewer list, and the
  // deferral team is needed only when a finding is deferred.
  const result = runConfig("gates:\n  command: make check\n");
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("gates.command: make check\n");
  expect(result.stdout).toContain("review.bots: (not set: any reviewer)\n");
  expect(result.stdout).toContain(
    "review.deferral_team: (not set: needed only to defer; pass --team)\n",
  );
});

test("a known reviewer app supplies the effective bot identity", () => {
  const result = runConfig(
    "gates:\n  command: make check\nreview:\n  reviewer_app: coderabbitai\n",
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("review.bots: coderabbitai[bot]\n");
});

test("a configuration without the gate command is refused", () => {
  const result = runConfig('review:\n  bots: ["example-review[bot]"]\n');
  expectSpawnExit(result, 2);
  expect(result.stderr).toContain("lacks required values: gates.command\n");
});

const GATES = "gates:\n  command: make check\n";

test("a drive pass uses the base's bots while the pull request proposes a malformed list", () => {
  const result = runConfig(
    `${GATES}review:\n  bots: 7\n`,
    `${GATES}review:\n  bots: ["example-review[bot]"]\n`,
  );
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("review.bots: example-review[bot]\n");
});

test("a drive pass refuses a malformed bots list on the base", () => {
  const result = runConfig(
    `${GATES}review:\n  bots: ["example-review[bot]"]\n`,
    `${GATES}review:\n  bots: 7\n`,
  );
  expectSpawnExit(result, 2);
  expect(result.stderr).toContain("review.bots must be a list");
});

test("a drive pass still refuses a malformed field that it reads from the checkout", () => {
  const result = runConfig(
    `${GATES}review:\n  bots: 7\n  required_checks: 7\n`,
    GATES,
  );
  expectSpawnExit(result, 2);
  expect(result.stderr).toContain("review.required_checks");
});

test("an interactive session refuses a malformed bots list in the checkout", () => {
  const result = runConfig(`${GATES}review:\n  bots: 7\n`);
  expectSpawnExit(result, 2);
  expect(result.stderr).toContain("review.bots must be a list");
});
