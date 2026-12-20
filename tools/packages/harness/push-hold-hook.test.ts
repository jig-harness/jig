// Scope: this repository's own last pre-push command, as `lefthook.yml` holds
// it: it starts the harness from the checkout, so it must start in a session
// whose terminal set a variable the harness refuses, and still stop a held push.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";

const ROOT = resolve(import.meta.dir, "..", "..", "..");

test.skipIf(skipsOnWindows("file-system", "the hook is a POSIX shell line"))(
  "the push-hold hook runs whatever Bun and Node variables its session sets",
  async () => {
    const config = Bun.YAML.parse(
      readFileSync(join(ROOT, "lefthook.yml"), "utf8"),
    ) as {
      "pre-push": { commands: { "push-hold-recheck": { run: string } } };
    };
    const { run } = config["pre-push"].commands["push-hold-recheck"];
    const mailbox = mkdtempSync(join(tmpdir(), "push-hold-hook-"));
    const hook = (session: Record<string, string>) =>
      Bun.spawnSync(["sh", "-c", run], {
        cwd: ROOT,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          DRIVE_PR_HOLD_RECHECK_PR: "999",
          DRIVE_PR_MAILBOX_DIR: mailbox,
          ...session,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
    const set = {
      BUN_ENABLE_CRASH_REPORTING: "0",
      BUN_CONFIG_VERBOSE_FETCH: "curl",
      NODE_OPTIONS: "--max-old-space-size=4096",
    };
    try {
      expectSpawnExit(hook({}), 0);
      expectSpawnExit(hook(set), 0);
      await appendDirective(mailbox, "999", "orchestrator", "hold-push");
      const held = hook(set);
      expectSpawnExit(held, 17);
      expect(held.stderr.toString()).toContain("hold-push");
    } finally {
      rmSync(mailbox, { recursive: true, force: true });
    }
  },
  30_000,
);
