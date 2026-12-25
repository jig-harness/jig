#!/usr/bin/env bun
/**
 * Starts the turn-budget guard as `hooks/hooks.json` runs it, before every
 * tool call. The guard's path is the argument, so that the registered command
 * still names the hook it runs.
 *
 * The problem. Inside a drive pass the guard also refuses the calls a pass
 * may not make, and the runtime runs the call on every exit status but 2. A
 * guard that does not load or crashes ends with 1, so the call would run
 * unchecked. The guard cannot catch that itself: a static import that fails
 * ends the process before the first line of the importing file runs.
 *
 * So this file imports no other file before it has set the refusal up. Inside a
 * drive pass it exits 2 with one line when the guard is missing, does not
 * parse, throws, or leaves an error nobody handles. The guard's own 1 (a
 * budget it cannot check, after it allowed the call) stays a report. Outside
 * a drive pass nothing is caught: a guard that fails ends the process with 1.
 *
 * Codex starts the guard through `hooks/codex-shim.ts` instead.
 */
import { pathToFileURL } from "node:url";

/**
 * The variable a drive pass sets to "1", as `turn-budget-guard.ts` names it.
 * Repeated here because this file imports no other file; a test pins the two
 * equal.
 */
export const PASS_GUARD_ENV = "JIG_DRIVE_PASS_GUARD";

let refused = false;

/** Refuse the call, whatever the guard still does after its failure. */
function refuse(error: unknown): void {
  if (refused) return;
  refused = true;
  process.exitCode = 2;
  try {
    const message = String(error instanceof Error ? error.message : error);
    const cause = message.replace(/[\s\p{Cc}]+/gu, " ");
    console.error(
      `drive pass guard: refusing this tool call, because the guard could not check it (${cause})`,
    );
  } catch {
    // The reason cannot be written; the status alone refuses the call.
  }
}

async function start(): Promise<void> {
  const inDrivePass = process.env[PASS_GUARD_ENV] === "1";
  if (inDrivePass) {
    // The status of a guard that never answers.
    process.exitCode = 2;
    process.on("uncaughtException", refuse);
    process.on("unhandledRejection", refuse);
  }
  try {
    const { href } = pathToFileURL(process.argv[2] ?? "");
    const guard = (await import(href)) as { runGuard(): Promise<number> };
    const status = await guard.runGuard();
    if (!refused) process.exitCode = status;
  } catch (error) {
    if (!inDrivePass) throw error;
    refuse(error);
  }
}

if (import.meta.main) await start();
