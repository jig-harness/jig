/**
 * A stall whose passes all failed or waited before pushing, read from its ledger: the
 * drive's last `stop` event records the `finish-round.ts` state every
 * stalled pass ended on (`finish`), and when that is `PUSH_FAILED` the stop
 * is a person's, never a mechanical re-drive. What refused the push (a
 * pre-push gate the base branch breaks, the remote) refuses a re-drive's
 * push too, so a re-drive would only spend another stall's passes on it.
 * A CI-hold deadlock also needs intervention to get the repair pushed.
 */
import type { Ledger } from "../../../skills/drive-pr/scripts/lib/state/ledger.ts";
import {
  stopFinish,
  withoutMentions,
} from "../../../skills/drive-pr/scripts/lib/state/events.ts";
import { DRIVE_EXIT } from "../../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import {
  CI_HOLD_DEADLOCK,
  CI_HOLD_DEADLOCK_REASON,
  CI_HOLD_DEADLOCK_NEXT,
} from "../../../skills/drive-pr/scripts/lib/state/round-finish.ts";
import type { LedgerClass } from "../types.ts";
import { conflictNote } from "./ledger-probe.ts";

/** The longest part of a push failure's reason a class's `why` quotes. */
const PUSH_REASON_QUOTED = 400;

/** The start of a long reason kept (the diagnostic that names the kind); the rest of the quote is its end, where the failing line is. */
const PUSH_HEAD_QUOTED = 100;

/**
 * The class of a ledger that stopped `exit` on a stall whose every pass's
 * push failed: `needs-person`, naming why; `null` for any other stop, and
 * once the pull request's head has moved past the head the stalled rounds
 * were counted on, since a push to it is what a person's fix looks like: the
 * stall is then re-driven once for that head like any other.
 */
export function blockedPushStallClass(
  ledger: Ledger,
  exit: number,
  forge: { head: string | null; mergeable: unknown },
): { class: LedgerClass; why: string } | null {
  if (exit !== DRIVE_EXIT.STALLED) return null;
  const finish = stopFinish(ledger.events, exit);
  if (finish?.state !== "PUSH_FAILED" && finish?.state !== CI_HOLD_DEADLOCK)
    return null;
  const stalledOn = ledger.lastCountedHead;
  if (
    forge.head !== null &&
    forge.head !== "" &&
    stalledOn !== "" &&
    forge.head !== stalledOn
  )
    return null;
  if (finish.state === CI_HOLD_DEADLOCK)
    return {
      class: "needs-person",
      why: `stopped ${exit} (${CI_HOLD_DEADLOCK_REASON}). ${CI_HOLD_DEADLOCK_NEXT}${conflictNote(forge.mergeable)}`,
    };
  const reason = withoutMentions(finish.reason.replace(/\s+/g, " ").trim());
  const quoted =
    reason.length > PUSH_REASON_QUOTED
      ? `${reason.slice(0, PUSH_HEAD_QUOTED)}…${reason.slice(reason.length - (PUSH_REASON_QUOTED - PUSH_HEAD_QUOTED - 1))}`
      : reason;
  return {
    class: "needs-person",
    why: `stopped ${exit} (stalled: every stalled pass's push failed: ${quoted}); a re-drive fails the same push, so fix what refuses it (the base branch first when its gates fail there too) and push the fix or re-arm${conflictNote(forge.mergeable)}`,
  };
}
