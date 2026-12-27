/** Wait out a mailbox `hold-push` that refused a pass's push, bounded like a pause. */
import type { DriveRoundContext } from "./round-context.ts";

/**
 * Wait for the `hold-push` that refused a pass's push to clear, the same
 * bounded wait a mailbox pause gets, then let the caller re-run its round.
 * A wait that outlasts the bound stops the drive with `PUSH_HOLD_TIMEOUT`.
 */
export async function waitOutPushHold(
  context: DriveRoundContext,
  round: number,
  subject = "pass's push",
): Promise<number | "continue"> {
  const outcome = await context.mailboxCheckpoint({ gate: "hold-push" });
  if (typeof outcome === "number") return outcome;
  const state = outcome === "resumed" ? "resumed" : "hold already cleared";
  console.error(
    `${subject} on round ${round} was held by a mailbox hold-push directive; ${state} — re-running the round`,
  );
  return "continue";
}
