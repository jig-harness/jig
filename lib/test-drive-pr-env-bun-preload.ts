// Bun `[test] preload`: points the three drive-pr directory overrides under the
// per-process temp scope so a test that runs drive-pr code without setting its
// own writes state, handoff files and the mailbox inside the scope instead of
// the real home or the checkout's `.context/`. A test that sets its own
// override in the child's environment still wins, and a test that exercises
// the defaults themselves keeps using a scratch HOME.
//
// Run it AFTER `test-tmpdir-bun-preload.ts`, which publishes the scope as
// `JIG_TEST_TMPDIR`, and AFTER `test-env-preload.ts`, which removes any
// `DRIVE_PR_*` variables inherited from a live drive or pass; those would
// otherwise name the real drive's directories rather than these defaults.
import { join } from "node:path";
import { Defect } from "../plugin/shared/outcome.ts";

const scope = process.env.JIG_TEST_TMPDIR;
if (scope === undefined || scope === "")
  throw new Defect(
    "test-drive-pr-env-bun-preload.ts must run after test-tmpdir-bun-preload.ts: JIG_TEST_TMPDIR is not set",
  );
for (const [name, directory] of [
  ["DRIVE_PR_STATE_DIR", "drive-pr-state"],
  ["DRIVE_PR_HANDOFF_DIR", "drive-pr-handoff"],
  ["DRIVE_PR_MAILBOX_DIR", "drive-pr-mailbox"],
] as const)
  process.env[name] ??= join(scope, directory);
