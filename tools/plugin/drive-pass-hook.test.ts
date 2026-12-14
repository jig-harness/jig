import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { spawnSync } from "../../plugin/shared/guarded-git-spawn.ts";
import { writeWorkingArtifact } from "./artifact.ts";

let scratch: string;
let cache: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "jig-drive-pass-hook-"));
  const artifact = join(scratch, "artifact");
  writeWorkingArtifact(resolve(import.meta.dirname, "../.."), artifact);
  cache = join(artifact, "plugin");
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function copiedPreToolHook(): string {
  const registration = JSON.parse(
    readFileSync(join(cache, "hooks", "hooks.json"), "utf8"),
  ) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } };
  const command = registration.hooks.PreToolUse[0]?.hooks[0]?.command ?? "";
  const relative = /\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"/.exec(command)?.[1];
  expect(relative).toBeDefined();
  return join(cache, relative ?? "missing");
}

test.each([false, true])(
  "the copied drive pass hook refuses a direct push (push hold: %s)",
  (hold) => {
    const passEnv = {
      ...process.env,
      HOME: scratch,
      USERPROFILE: scratch,
      DRIVE_PR_MAILBOX_DIR: mkdtempSync(join(scratch, "pass-mailbox-")),
      DRIVE_PR_TARGET: "42",
      JIG_DRIVE_PASS_GUARD: "1",
      JIG_TURN_BUDGET: "0",
    };
    if (hold) {
      const directive = spawnSync(
        process.execPath,
        [
          join(cache, "skills", "drive-pr", "scripts", "mailbox.ts"),
          "send",
          "42",
          "--kind",
          "directive",
          "--from",
          "operator",
          "--command",
          "hold-push",
        ],
        { cwd: scratch, env: passEnv, encoding: "utf8", timeout: 10_000 },
      );
      expectSpawnExit({ ...directive, exitCode: directive.status }, 0);
    }
    const result = spawnSync(process.execPath, [copiedPreToolHook()], {
      cwd: scratch,
      env: passEnv,
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git push" },
      }),
      timeout: 10_000,
    });
    expectSpawnExit({ ...result, exitCode: result.status }, 2);
    expect(result.stderr).toContain("refusing direct git push");
  },
);
