// Bun `[test] preload`: spells the search path variable `PATH` in every test
// process, so a test's own `PATH` override is the one a child reads on Windows
// (see test-env.ts). Children inherit it. Also records whether a test is
// running, which exceptOnWindows and byPlatform
// (test-helpers/windows-skip.ts) require.
//
// Removes `GITHUB_ACTIONS`, so no test runs a check as a GitHub Actions job
// because the suite itself runs in one: a check called in-process with a
// failing fixture would print its findings as workflow commands, and the
// runner would show each as an annotation of the real run. A test of the
// annotations sets the variable itself.
//
// Removes Orca's `ORCA_CLI_COMMAND` and `ORCA_CLI_BIN_DIR` for the same
// reason: a suite run in a terminal Orca opened would otherwise reach the real
// Orca from every drive a test runs, and could move a real workspace card. A
// test of the Orca calls sets the variables itself.
//
// Turns the forge's shared budget off (`JIG_FORGE_BUDGET=off`), so a
// fixture's fake refusal does not hold the forge for the tests after it and a
// fake `gh` sees the command line its test wrote. Children inherit it. A test
// of the budget supplies its own governor (`setForgeGovernor`).
//
// Removes the variables a drive, one of its passes or the agent harness
// carries from every test process: the drive's `DRIVE_PR_*` family, the
// pass's `JIG_DRIVE_PASS_*` family, the launch, turn-budget and
// outbound-caller variables, and the harness's `CLAUDE_PID` session pid. A
// test that needs one sets it itself. Inherited command shims stay on `PATH`.
// scripts/test.ts also scrubs before launching Bun: Bun's implicit child
// environment retains startup values.
//
// Then points the three drive-pr directory overrides under the per-process
// temp scope, so a test that runs drive-pr code without setting its own writes
// state, handoff files and the mailbox there instead of the real home or the
// checkout's `.context/`. A test's own override in a child's environment still
// wins. The scope is `JIG_TEST_TMPDIR`, so this runs AFTER
// `test-tmpdir-bun-preload.ts`; without a scope the overrides stay unset
// (test-env.test.ts checks every bunfig.toml that sets up a scope).
//
// Removes the repository-routing variables a git hook may export from the
// environment tests pass to children.
import { afterEach, beforeEach } from "bun:test";
import { LEAKY_GIT_ENV } from "../plugin/shared/guarded-git-spawn.ts";
import { markRunningTests } from "./test-helpers/windows-skip.ts";
import {
  deletePassEnv,
  normalizePathKey,
  scopedDrivePrDirs,
} from "./test-env.ts";

if (process.platform === "win32") normalizePathKey(process.env);
for (const key of Object.keys(process.env))
  if (LEAKY_GIT_ENV.some((name) => name === key.toUpperCase()))
    delete process.env[key];
deletePassEnv(process.env);
if (process.env.JIG_TEST_TMPDIR)
  Object.assign(process.env, scopedDrivePrDirs(process.env.JIG_TEST_TMPDIR));
delete process.env.GITHUB_ACTIONS;
delete process.env.ORCA_CLI_COMMAND;
delete process.env.ORCA_CLI_BIN_DIR;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
delete process.env.CODEX_HOME;
process.env.JIG_FORGE_BUDGET = "off";
markRunningTests(beforeEach, afterEach);
