/** Wait for mailbox directives without ignoring lock takeover or the wait deadline. */
import { driverRuntime } from "./runtime.ts";

import { foldGateState } from "../state/mailbox.ts";

import { ackDirective, stopFor } from "../state/mailbox-stop.ts";

import {
  isDigits,
  sleep,
} from "../../../../../../../plugin/shared/drive/cli.ts";

import {
  MAILBOX_POLL_SECONDS,
  MAILBOX_PAUSE_TIMEOUT_EXIT,
  MAILBOX_STOPPED_EXIT,
  PUSH_HOLD_TIMEOUT_EXIT,
  SINGLE_INSTANCE_LOCK_EXIT,
  TAKEN_OVER_EXIT,
} from "./settings.ts";

type MailboxCheckpoint =
  | "clear"
  | "resumed"
  | "stopped"
  | "pause-timeout"
  | "unreadable"
  | "compromised"
  | "taken-over";

/** The mailbox a driver reads, and the generation an addressed `stop` must name to end it. */
export interface MailboxWatch {
  readonly dir: string;
  readonly pr: string;
  readonly generation: number;
}

/** Which resumable directive this wait holds the driver for: a `pause`, or a `hold-push` after a refused push. */
export type MailboxGate = "pause" | "hold-push";

/**
 * Keep the driver and its heartbeat alive while a pause or a push hold is
 * active: the lock timer refreshes the locks, and `renew` (the ledger's
 * `ledgerRenewal`) is called on every poll while held, since a wait may last
 * past the ledger's lease window. A renewal that names an exit (another
 * clone's newer claim) ends the wait as `taken-over`.
 *
 * The driver acknowledges the directive it acts on in the outbox: the
 * `stop` that ends it, and the `pause` or `hold-push` it starts holding at.
 */
export async function waitAtMailboxCheckpoint(
  watch: MailboxWatch,
  pauseMaxSec: number,
  renew: () => Promise<number | null> = async () => null,
  gate: MailboxGate = "pause",
): Promise<MailboxCheckpoint> {
  let pausedAt: number | null = null;
  for (;;) {
    if (driverRuntime.compromised !== "") return "compromised";
    const directive = await readMailboxDirective(watch, gate);
    if (directive === "clear") return pausedAt === null ? "clear" : "resumed";
    if (directive !== "paused") return directive;
    pausedAt ??= waitStarted(watch.pr, gate);
    const ended = await whilePaused(
      watch.pr,
      pausedAt,
      pauseMaxSec,
      renew,
      gate,
    );
    if (ended !== null) return ended;
  }
}

/** `DRIVE_PR_PAUSE_MAX_SEC`: how long a mailbox pause or push hold is waited for, 1800 seconds unless it names 1 to 86400. */
function pauseMaxSeconds(): number {
  const raw = process.env.DRIVE_PR_PAUSE_MAX_SEC ?? "1800";
  return isDigits(raw) && Number(raw) >= 1 && Number(raw) <= 86400
    ? Number(raw)
    : 1800;
}

/**
 * The mailbox checkpoint as the exit a driver stops with, or `clear` /
 * `resumed` when it goes on: the ordinary stop, pause and compromised-lock
 * semantics every wait of the drive shares, the attach's wait included.
 */
export async function mailboxCheckpointOrExit(
  watch: MailboxWatch,
  renew: () => Promise<number | null> = async () => null,
): Promise<"clear" | "resumed" | number> {
  return checkpointOrExit(
    await waitAtMailboxCheckpoint(watch, pauseMaxSeconds(), renew),
    MAILBOX_PAUSE_TIMEOUT_EXIT,
  );
}

/**
 * Wait for a `hold-push` directive to clear after a pass's push was refused
 * with `PUSH_HELD`, reusing the pause wait and its bound. A timeout ends with
 * `PUSH_HOLD_TIMEOUT_EXIT`, never the pause timeout's code, since a wait for a
 * push hold is not a pause.
 */
export async function pushHoldCheckpointOrExit(
  watch: MailboxWatch,
  renew: () => Promise<number | null> = async () => null,
): Promise<"clear" | "resumed" | number> {
  return checkpointOrExit(
    await waitAtMailboxCheckpoint(watch, pauseMaxSeconds(), renew, "hold-push"),
    PUSH_HOLD_TIMEOUT_EXIT,
  );
}

/** Map a mailbox wait's outcome to the drive's pass-through or exit code. */
function checkpointOrExit(
  outcome: MailboxCheckpoint,
  timeoutExit: number,
): "clear" | "resumed" | number {
  switch (outcome) {
    case "clear":
    case "resumed":
      return outcome;
    case "stopped":
      return MAILBOX_STOPPED_EXIT;
    case "pause-timeout":
      return timeoutExit;
    case "compromised":
      console.error(
        `drive.ts: the ${driverRuntime.compromised} lock was recovered by another driver at a mailbox checkpoint — stopping.`,
      );
      return SINGLE_INSTANCE_LOCK_EXIT;
    case "unreadable":
      return 1;
    case "taken-over":
      return TAKEN_OVER_EXIT;
  }
}

function waitStarted(pr: string, gate: MailboxGate): number {
  console.error(
    gate === "hold-push"
      ? `drive.ts: PR #${pr} push held by mailbox directive; waiting for resume --target hold-push (stop also ends the wait).`
      : `drive.ts: PR #${pr} paused by mailbox directive; waiting for resume --target pause (stop also ends the wait).`,
  );
  return performance.now();
}

/** One poll of an active pause or push hold: how it ended, or `null` once slept. */
async function whilePaused(
  pr: string,
  pausedAt: number,
  pauseMaxSec: number,
  renew: () => Promise<number | null>,
  gate: MailboxGate,
): Promise<"pause-timeout" | "taken-over" | null> {
  if (performance.now() - pausedAt >= pauseMaxSec * 1000) {
    console.error(
      gate === "hold-push"
        ? `drive.ts: PR #${pr} push remained held for ${pauseMaxSec}s; releasing the drive locks. Resume the hold-push directive and re-arm.`
        : `drive.ts: PR #${pr} remained paused for ${pauseMaxSec}s; releasing the drive locks. Re-arm after resuming.`,
    );
    return "pause-timeout";
  }
  if ((await renew()) !== null) return "taken-over";
  await sleep(Math.min(MAILBOX_POLL_SECONDS, pauseMaxSec));
  return null;
}

/** The directives each driver generation already acknowledged, so a pause polled again is acknowledged once. */
const acknowledged = new Set<string>();

/**
 * Acknowledge `id` once the append is durable; a failed append is said, not
 * remembered, so the next poll tries again, and does not stop the drive.
 * Whether `id` is acknowledged by now.
 */
async function acknowledge(watch: MailboxWatch, id: string): Promise<boolean> {
  const key = `${watch.generation}:${id}`;
  if (acknowledged.has(key)) return true;
  try {
    await ackDirective(watch.dir, watch.pr, id, watch.generation);
    acknowledged.add(key);
    return true;
  } catch (error) {
    console.error(
      `drive.ts: could not acknowledge mailbox directive ${id}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/** Tries a stop's acknowledgement gets before the drive ends without it. */
const STOP_ACK_ATTEMPTS = 3;

async function readMailboxDirective(
  watch: MailboxWatch,
  gateName: MailboxGate = "pause",
): Promise<"paused" | "clear" | "stopped" | "unreadable"> {
  const gate = foldGateState(watch.dir, watch.pr);
  if (!gate.ok) {
    console.error(`drive.ts: mailbox gate state unreadable: ${gate.why}`);
    return "unreadable";
  }
  const stop = stopFor(gate.state, watch.generation, false);
  if (stop !== null) {
    console.error(
      `drive.ts: stop requested for PR #${watch.pr} (${stop}); ending at a safe round boundary.`,
    );
    for (let attempt = 1; attempt <= STOP_ACK_ATTEMPTS; attempt++) {
      if (await acknowledge(watch, stop)) break;
      if (attempt === STOP_ACK_ATTEMPTS)
        console.error(
          `drive.ts: ending for stop ${stop} WITHOUT its acknowledgement in the outbox after ${STOP_ACK_ATTEMPTS} attempts.`,
        );
      else await sleep(1);
    }
    return "stopped";
  }
  const held =
    gateName === "hold-push" ? gate.state["hold-push"] : gate.state.pause;
  if (!held.active) return "clear";
  if (held.by !== null) await acknowledge(watch, held.by);
  return "paused";
}
