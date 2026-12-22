/** Record a quota park, and stop the drive on a wall it cannot sleep through: the review and repair passes' shared ending. */
import { helperTimeoutSeconds } from "../../../../../../../plugin/shared/drive/proc.ts";
import { reportPassLeftovers } from "./restart.ts";
import { QUOTA_PARKED_EXIT } from "./settings.ts";
import { driveState, driveTs } from "./paths.ts";
import { runDriveState } from "../state/client.ts";
import { armCommand, passBotsOnly } from "./rearm.ts";
import {
  type AccountIdentity,
  accountHash,
  formatAccountIdentity,
} from "../identity.ts";
import type { QuotaBlock } from "../quota/index.ts";
import { isoOf } from "../../../../../../../plugin/shared/time.ts";

/** What a wall the drive cannot sleep through needs of the drive. */
export interface WallStop {
  pr: string;
  /** The pass command, for the re-arm the stop prints. */
  agent: string[];
  /** Explicit `--pass-model` override, carried before `--` in printed re-arms. */
  passModel?: string | undefined;
  /** The account the pass that met the wall billed, resolved as it was spawned. */
  identity: AccountIdentity;
  mailboxCheckpoint: () => Promise<number | "resumed" | "clear">;
}

/** Whether `block` is the account's refused sign-in (or a provider's refused credential), not a usage wall. */
export function refusedSignIn(block: QuotaBlock): boolean {
  return block.window === "unauthorized";
}

/** The first line of the stop a pass's wall reports. */
export function wallHeadline(block: QuotaBlock, pass: string): string {
  return refusedSignIn(block)
    ? `${pass} was refused its account's sign-in.`
    : `${pass} hit a quota wall.`;
}

/**
 * Stop the drive on `block`, which `why` says it cannot sleep through: say
 * whose wall it is and how to re-arm elsewhere, record the park, and honour
 * a directive sent while the pass ran. Returns the exit the drive stops with.
 */
export async function parkOnWall(
  block: QuotaBlock,
  why: string,
  stop: WallStop,
): Promise<number> {
  console.error(`  NOT sleeping: ${why}.`);
  console.error(
    "  Stopping rather than holding this PR's locks through a wall nothing here can",
  );
  if (refusedSignIn(block)) {
    console.error(
      "  wait out. Sign that account in again, then re-arm; nothing about the PR, the",
    );
  } else {
    console.error(
      "  wait out. Re-arm the drive once the window reopens; nothing about the PR, the",
    );
  }
  console.error("  tree or the pass needs fixing first.");
  await reportPassLeftovers("What the killed pass left in the tree:");
  const account = accountHash(stop.identity);
  console.error(
    `  The wall belongs to ${formatAccountIdentity(stop.identity)}${account === null ? "" : ` (${account})`}.`,
  );
  console.error(
    refusedSignIn(block)
      ? "  Do not re-arm on that account before it is signed in again; a pass billing ANOTHER account may pick it up now:"
      : "  Do not re-arm on that account before the reset; a pass billing ANOTHER account may pick it up now:",
  );
  console.error(
    `    ${armCommand(driveTs, stop.pr, passBotsOnly(stop.agent), "", stop.agent, stop.passModel)}`,
  );
  // Record the park BEFORE this process exits: once this
  // returns, nothing refreshes this drive's claim any further, and
  // `release()` (`process.on('exit')`) `rmdir`s the lock slot on the
  // way out — a NORMAL exit, not a crash, so a later `--doctor` sweep
  // finds NO lock here at all. Without this record it would
  // therefore see NOTHING for this PR — not even a stale claim to
  // report — and could not tell a drive that parked ON PURPOSE from one
  // that never existed. `listStateOnlyRows` (`drives.ts`) is what makes
  // the record findable despite the missing lock: it sweeps the PR
  // states directly, so this write is what `--doctor`
  // actually reads to draw the `QUOTA_PARKED` distinction
  // (`lib/doctor.ts`). Best-effort: the wall itself is the fact worth
  // acting on, and refusing to park cleanly over a bookkeeping failure
  // would strand the drive here instead.
  await recordQuotaPark(driveState, stop.pr, block, account);
  // A directive sent WHILE the killed pass ran must still be honored.
  // `clear`/`resumed` both fall through to parking — this wall cannot
  // be slept through either way — while `stopped`/`pause-timeout`/
  // `unreadable` return their own exit code in its place.
  const mailboxAtQuotaPark = await stop.mailboxCheckpoint();
  if (typeof mailboxAtQuotaPark === "number") return mailboxAtQuotaPark;
  return QUOTA_PARKED_EXIT;
}

/**
 * Record the quota wall this drive is parking on.
 *
 * Called on BOTH quota paths, which is the whole point: the `stop` path
 * exits and lets the claim age toward `stale`, while the `sleep` path holds
 * its locks and keeps refreshing them for up to `maxSleepMs` (six hours by
 * default) with no pass running and no progress to stamp. Without a record,
 * `--doctor` reads that second case as a live driver with hours-stale
 * progress and no pass child — the exact shape of `WEDGED` — and reports a
 * drive that is doing precisely what it was designed to do as stuck.
 * `QUOTA_PARKED` outranks `WEDGED` in `lib/doctor.ts`'s precedence order, so
 * recording it here is what makes the sleeping case classify honestly.
 *
 * Best-effort by design: a failure to record must not fail the wall handling
 * itself. Losing the record costs a `--doctor` verdict — `WEDGED` on the
 * sleeping path, `UNKNOWN` on the exiting one — never a false `HEALTHY`, and
 * never the drive.
 */
export async function recordQuotaPark(
  driveStatePath: string,
  pr: string,
  block: { vendor: string; window: string; resetAt: Temporal.Instant | null },
  account: string | null,
): Promise<void> {
  const park = await runDriveState(
    [
      "quota-park",
      pr,
      "--vendor",
      block.vendor,
      "--window",
      block.window,
      ...(block.resetAt !== null ? ["--reset-at", isoOf(block.resetAt)] : []),
      // Whose wall it is: a re-arm from another account may pass it.
      ...(account !== null ? ["--account", account] : []),
    ],
    // Deadlined per `references/consistency.md` — on the exiting
    // path an undeadlined hang would hold the drive's locks open
    // indefinitely at the one moment whose whole job is to release them.
    {
      stderr: "inherit",
      timeoutSec: helperTimeoutSeconds(),
      scriptPath: driveStatePath,
    },
  );
  if (park.code !== 0) {
    console.error(
      `drive.ts: could not record the quota park for PR #${pr} (drive-state.ts exited ${park.code}) — continuing anyway.`,
    );
  }
}
