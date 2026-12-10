/**
 * A drive pass's read of its own pull request from the hub's copy
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)):
 * one `read` of one pull request target, under the host's watch credential,
 * which reads pull requests only and through to the forge within the
 * passes' own allowance.
 *
 * The answer is the copy, confirmed no earlier than the pass's bound, or why
 * the pass reads the forge instead: the hub did not answer or refused, holds
 * no copy, holds one older than the bound, held its last read at its limits
 * (`pullReadIncomplete`), the copy does not fit an answer, or the answer does
 * not read. None of these is a verdict about the pull request: each only
 * sends the pass to the forge.
 */
import { isMapping } from "../../shared/config-layers.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { failedBy } from "../../shared/outbound/failure.ts";
import {
  heldIncomplete,
  type HubHeld,
  readSlots,
  validRevision,
} from "./held.ts";
import {
  callAsWatch,
  type HubWatch,
  type WatchedPull,
  type WatchSend,
} from "./watch.ts";

/** Why a pass reads its pull request on the forge rather than from the hub's copy. */
export type PassReadCode =
  /** No usable answer: the hub did not answer in time, or not signed by its pinned key. */
  | "unanswered"
  /** The hub refused the call, with a code of its own (a hub that does not take the watch credential's reads). */
  | "refused"
  /** The hub holds no copy of the pull request. */
  | "absent"
  /** The copy was confirmed before the pass's bound, and the hub could not refresh it inside the call. */
  | "stale"
  /** The hub held its last read of the pull request at its limits. */
  | "incomplete"
  /** The copy does not fit one answer. */
  | "oversized"
  /** The answer does not read as one. */
  | "malformed";

export interface PassReadCall extends WatchSend {
  /** The oldest confirmation the pass takes, epoch milliseconds. */
  readonly notOlderThan: number;
}

/** What the answer's `failures` entry for the target says of its refresh, for the reason. */
function refreshNote(body: Record<string, unknown>): string {
  const entry = Array.isArray(body.failures) ? body.failures[0] : undefined;
  if (!isMapping(entry) || typeof entry.code !== "string") return "";
  return typeof entry.cause === "string"
    ? ` (${entry.code}: ${entry.cause})`
    : ` (${entry.code})`;
}

/**
 * Why the answer `body` gives no copy of the target confirmed since
 * `notOlderThan`: absent when the hub names no copy, malformed when the slot
 * it names does not read — a target, openness or fact map of the wrong shape
 * is a broken answer whatever its age, not an absent or merely stale copy —
 * and stale when a whole copy is confirmed older than the bound or by no
 * read at all.
 */
function unheld(
  body: Record<string, unknown>,
  notOlderThan: number,
): Outcome<never, PassReadCode> {
  const slot = Array.isArray(body.targets) ? body.targets[0] : undefined;
  const note = refreshNote(body);
  if (slot !== null && slot !== undefined) {
    if (
      !isMapping(slot) ||
      typeof slot.target !== "string" ||
      typeof slot.open !== "boolean" ||
      !isMapping(slot.facts)
    )
      return failed(
        "malformed",
        `the hub's answer for it does not read${note}`,
      );
    const confirmedAt = validRevision(slot.confirmedAt)
      ? slot.confirmedAt
      : null;
    if (confirmedAt === null)
      return failed("stale", `no read has confirmed the hub's copy${note}`);
    return confirmedAt < notOlderThan
      ? failed(
          "stale",
          `the hub's copy was confirmed ${Math.ceil((notOlderThan - confirmedAt) / 1000)}s before the pass's bound${note}`,
        )
      : failed("malformed", "the hub's copy of it does not read");
  }
  return failed("absent", `the hub holds no copy of it${note}`);
}

/**
 * Read `pull` from the hub's copy: one request to the hub, and none to the
 * forge unless the hub reads it through within the passes' allowance.
 */
export async function readPassPull(
  watch: HubWatch,
  pull: WatchedPull,
  call: PassReadCall,
): Promise<Outcome<HubHeld, PassReadCode>> {
  const answer = await callAsWatch(
    watch,
    "read",
    pull,
    { notOlderThan: call.notOlderThan, activeNotOlderThan: call.notOlderThan },
    call,
  );
  if (!answer.ok) {
    const { protocolCode } = answer.failure;
    return protocolCode === undefined
      ? failedBy("unanswered", answer.failure)
      : failedBy(
          "refused",
          answer.failure,
          `the hub refused the read (${protocolCode}): ${answer.failure.reason}`,
        );
  }
  const body = answer.value.body;
  const slots = readSlots(body, 1, call.notOlderThan);
  if (slots === null || !isMapping(body))
    return failed("malformed", "the hub's read answer is not one");
  // `readSlots` answers exactly one slot per target, so the default is for
  // the destructuring's type alone, which cannot know the array's length.
  const [slot = null] = slots;
  if (slot === "deferred" || slot === "oversized")
    return failed("oversized", "the hub's copy does not fit one answer");
  if (slot === null) return unheld(body, call.notOlderThan);
  if (slot.target !== `pull:${pull.pull}`)
    return failed("malformed", `the hub answered for ${slot.target}`);
  const hold = heldIncomplete(slot);
  return hold === null
    ? ok(slot)
    : failed("incomplete", `the hub held its last read at a limit: ${hold}`);
}
