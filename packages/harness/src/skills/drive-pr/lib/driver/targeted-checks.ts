/**
 * A drive's opt-in to the targeted local checks (`--targeted-checks`,
 * `--no-targeted-checks`): decided once the drive's state is final, written
 * under the driver's locks, handed to every pass as `JIG_TARGETED_CHECKS` and
 * shown on the driver's claim.
 *
 * The choice is the flag when one was given, else what the drive recorded
 * (`lib/state/targeted-checks.ts`), else off. It is decided after the ledger
 * has seeded this clone's state, so a flag is never overwritten by an earlier
 * driver's recorded choice, and a restart or takeover without a flag keeps it.
 *
 * Every pass gets the variable set or removed, never left as inherited: a
 * value that reached the driver from its parent (a pass of another drive that
 * armed this one) opts in no drive nobody opted in.
 */
import { fail, sleep } from "../../../../../../../plugin/shared/drive/cli.ts";
import { helperTimeoutSeconds } from "../../../../../../../plugin/shared/drive/proc.ts";
import { TARGETED_CHECKS_VARIABLE } from "../../../../../../../plugin/shared/launched-session.ts";
import type { ClaimDiag } from "../claim.ts";
import { runDriveState } from "../state/client.ts";
import type { DriveState } from "../state/schema.ts";
import { isOptedIn } from "../state/targeted-checks.ts";
import { noteTakeover } from "./lifecycle.ts";
import { type DriveLock, renewLock } from "./locks.ts";

/** What the launch asked for: `on` for `--targeted-checks`, `off` for `--no-targeted-checks`, `undefined` for neither. */
export type TargetedFlag = "on" | "off" | undefined;

/** The choice a drive runs under, and where it came from. */
export interface TargetedChoice {
  on: boolean;
  source: "flag" | "recorded" | "off";
}

/** The flag, else what the drive recorded, else off. */
export function targetedChoice(
  flag: TargetedFlag,
  state: Pick<DriveState, "targetedChecks">,
): TargetedChoice {
  if (flag !== undefined) return { on: flag === "on", source: "flag" };
  return isOptedIn(state)
    ? { on: true, source: "recorded" }
    : { on: false, source: "off" };
}

/** The driver log's one line naming the choice and its source. */
export function targetedChecksLine(
  choice: TargetedChoice,
  flag: TargetedFlag,
): string {
  const state = choice.on ? "on" : "off";
  const source =
    choice.source === "flag"
      ? flag === "on"
        ? "--targeted-checks"
        : "--no-targeted-checks"
      : choice.source === "recorded"
        ? "recorded with the drive"
        : "not asked for";
  return `drive.ts: opt-in to the targeted local checks: ${state} (${source}); passes ${choice.on ? "carry" : "do not carry"} ${TARGETED_CHECKS_VARIABLE}`;
}

/** Set the pass variable for an opt-in, remove it otherwise. */
export function exportTargetedChecks(
  env: Record<string, string | undefined>,
  on: boolean,
): void {
  if (on) env[TARGETED_CHECKS_VARIABLE] = "1";
  else delete env[TARGETED_CHECKS_VARIABLE];
}

/** Record `on` in the drive state; a write that failed refuses the drive. */
async function record(pr: string, on: boolean): Promise<void> {
  const res = await runDriveState(
    ["set-targeted-checks", pr, "--set", on ? "on" : "off"],
    { stderr: "inherit", timeoutSec: helperTimeoutSeconds() },
  );
  if (res.code !== 0)
    fail(
      1,
      `drive.ts: could not record PR #${pr}'s choice of targeted local checks (drive-state.ts exited ${res.code}); refusing to drive on a choice that would not survive a restart`,
    );
}

/** Rewrite one held claim to carry the choice: `null` when it landed or the lock was lost to a takeover, else why it did not. */
function rewriteClaim(lock: DriveLock, on: boolean): string | null {
  if (lock.diag === undefined || lock.nonce === undefined) return null;
  const updated: ClaimDiag = { ...lock.diag, targetedChecks: on };
  try {
    if (!renewLock(lock, updated)) {
      noteTakeover(lock);
      return null;
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  lock.diag = updated;
  return null;
}

/** Show the choice on every held claim (`drives.ts`), retried a few times: it is a display, so a stuck write is told, not fatal. */
async function showOnClaims(locks: DriveLock[], on: boolean): Promise<void> {
  for (const lock of locks) {
    let why = rewriteClaim(lock, on);
    for (let attempt = 1; why !== null && attempt < 3; attempt++) {
      await sleep(0.2);
      why = rewriteClaim(lock, on);
    }
    if (why !== null)
      console.error(
        `drive.ts: could not show the targeted-checks choice on the ${lock.what} claim (${why}); drives.ts lists it as unknown`,
      );
  }
}

/**
 * Decide the choice on `state`, the drive's state after the ledger seeded it,
 * record it when the flag changed what the drive holds (never on a dry run),
 * export the pass variable, say so in the driver log and show it on `locks`,
 * the claims this driver holds. `changed` says the flag changed the recorded
 * choice, which the driver confirms the ledger published when mirroring is on.
 */
export async function applyTargetedChecks(
  pr: string,
  flag: TargetedFlag,
  state: Pick<DriveState, "targetedChecks">,
  dryRun: boolean,
  locks: DriveLock[],
): Promise<{ choice: TargetedChoice; changed: boolean }> {
  const choice = targetedChoice(flag, state);
  const changed = flag !== undefined && choice.on !== isOptedIn(state);
  if (!dryRun && changed) await record(pr, choice.on);
  exportTargetedChecks(process.env, choice.on);
  console.error(targetedChecksLine(choice, flag));
  await showOnClaims(locks, choice.on);
  return { choice, changed };
}
