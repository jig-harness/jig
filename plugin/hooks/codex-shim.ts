#!/usr/bin/env bun
/**
 * The turn-budget guard as Codex runs it: a stable entry that hands the hook's
 * payload to the installed plugin copy's `turn-budget-guard.ts`.
 *
 * The problem. Codex trusts a hook it did not ship itself by the hash of its
 * definition, and trusts a plugin's hooks by the hash of the plugin's whole
 * contents as well, so a plugin hook asks for a new approval with every
 * release. The standalone harness's `jig install` and `jig upgrade` therefore
 * register this entry in Codex's own `hooks.json` instead: its command line
 * names this file under the user's state directory and never changes, so one
 * approval stands across releases, while the guard it runs is the plugin copy
 * the harness recorded last.
 *
 * Which copy. The harness's `jig install` and `jig upgrade` copy this file to
 * `~/.local/state/jig/hooks/<home key>/` beside `turn-budget-guard.path`, one
 * line naming the installed copy's guard, and `turn-budget-guard.ts`, a module that re-exports it so the shim's
 * in-process import is a fixed literal path. The shim runs that guard with
 * the payload on standard input and exits with its status. A pointer that is
 * missing, or names a guard that is gone, exits 1 and says why on standard
 * error, which Codex shows as a hook error: a guard that is silent when it
 * cannot run reads as checked and clear.
 *
 * Inside a drive pass exit 1 is not enough: it lets the tool call run, and the
 * guard is what refuses the calls a pass may not make. There, every way the
 * guard can fail to give a verdict (it is missing, does not load, crashes, or
 * ends as a command with anything but clear or refused) exits 2, which refuses
 * the call.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The file beside the shim that names the installed copy's guard. */
export const POINTER = "turn-budget-guard.path";

/** The module beside the shim that re-exports the installed copy's guard. */
export const GUARD = "turn-budget-guard.ts";

/** The startup configuration beside the shim, read in place of a checkout's. */
export const BUNFIG = "bunfig.toml";

/**
 * The variable a drive pass sets to "1", as `turn-budget-guard.ts` names it.
 * Repeated here because this file is installed alone, without the plugin.
 */
export const PASS_GUARD_ENV = "JIG_DRIVE_PASS_GUARD";

/** Marker identifying a guard module that can be executed in-process. */
const IN_PROCESS_MARKER = "export async function runGuard(";

/** An error's own message, for the lines this script prints when it fails. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const inDrivePass = () => process.env[PASS_GUARD_ENV] === "1";

/**
 * The exit status when the guard gave no verdict: 2 inside a drive pass, which
 * refuses the tool call, and 1 elsewhere, which reports it and lets it run.
 */
function noVerdict(): number {
  if (!inDrivePass()) return 1;
  console.error(
    "drive pass guard: refusing this tool call, because the guard could not check it",
  );
  return 2;
}

/**
 * Run the guard in this process when it can be; null when it cannot be
 * loaded, so the command path below gets the chance it always had.
 */
async function inProcessExit(guard: string): Promise<number | null> {
  let mod: { runGuard?: () => Promise<number> };
  try {
    mod = await import("./turn-budget-guard.ts");
  } catch (error) {
    // A guard that is present but fails to load would die as an unhandled
    // rejection with no actionable message, so the cause and the fix are
    // named here and the command path follows.
    console.error(
      `jig turn-budget guard: cannot import ${guard} in-process (${messageOf(error)}); run \`jig doctor\`, which names the fix`,
    );
    return null;
  }
  if (typeof mod.runGuard !== "function") return null;
  try {
    return await mod.runGuard();
  } catch (error) {
    // Once the guard has started it may have read standard input, so a second
    // run as a command would judge an empty payload. No `jig doctor` here: it
    // checks that the hook is installed and current, not why a current guard
    // failed.
    console.error(
      `jig turn-budget guard: ${guard} failed while it ran (${messageOf(error)}); not run again as a command, its input is already read`,
    );
    return noVerdict();
  }
}

async function main(): Promise<number> {
  const pointer = join(dirname(import.meta.path), POINTER);
  let guard: string;
  try {
    guard = readFileSync(pointer, "utf8").trim();
  } catch (error) {
    console.error(
      `jig turn-budget guard: cannot read ${pointer} (${messageOf(error)}); run \`jig doctor\`, which names the fix`,
    );
    return noVerdict();
  }
  let source: string | null = null;
  try {
    source = readFileSync(guard, "utf8");
  } catch (error) {
    // Best effort: the command path below still runs the guard, but the
    // reason this copy cannot be considered in-process is not swallowed.
    console.error(
      `jig turn-budget guard: cannot read ${guard} (${messageOf(error)}); trying it as a command`,
    );
    source = null;
  }
  if (source?.includes(IN_PROCESS_MARKER)) {
    const exit = await inProcessExit(guard);
    if (exit !== null) return exit;
  }
  const config = join(dirname(import.meta.path), BUNFIG);
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", `--config=${config}`, guard],
    {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (result.exitCode === null) {
    console.error(
      `jig turn-budget guard: ${guard} did not run (${result.signalCode ?? "no exit status"}); run \`jig doctor\`, which names the fix`,
    );
    return noVerdict();
  }
  // A command that crashed or did not load exits 1, the status that lets the
  // call run, so a drive pass takes only clear (0) and refused (2) from it.
  if (inDrivePass() && result.exitCode !== 0 && result.exitCode !== 2)
    return noVerdict();
  return result.exitCode;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(
      `jig turn-budget guard: the shim failed (${messageOf(error)})`,
    );
    process.exitCode = noVerdict();
  }
}
