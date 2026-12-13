/**
 * How a stop on a conflict counts its re-drives. Such a stop is keyed on the
 * pair of its pull request's head and its base branch's head
 * (`head <head>, base <base>`), which names the change a re-drive acts on.
 * While the forge still reports the pull request conflicting, a move of its
 * base alone is no new change: the re-drives the repository allows
 * (`dispatch.redrive.conflict`) are counted at its head across every base,
 * so a conflict a re-drive could not settle goes to a person rather than
 * being re-driven each time the base branch takes another merge. Once the
 * forge no longer reports it conflicting, re-drives count at the pair again,
 * so a base that clears the conflict is re-driven. This host's launch
 * records (`actions/drive-hold.ts`), another host's claims
 * (`shared-launches.ts`, `redrive-allowance.ts`) and the conflict handoff
 * (`actions/drive-escalation.ts`) all count through here. The handoff reads
 * this host's launch records alone and counts at the head whatever the forge
 * reports, so it errs toward keeping a drive's own conflict phase.
 */
import type { StaleCause } from "./types.ts";

const PAIR = /^head (\S+), (?:base \S+|parked on a conflict)$/;

/** The start every pair change at `head` shares, whatever its base. */
function headPrefix(head: string): string {
  return `head ${head}, base `;
}

/**
 * The head a stop's re-drives are counted at across every base: a stop on a
 * conflict, keyed on a pair or on a park at a head, whose pull request the forge still reports
 * conflicting; `null` for any other stop, which counts at its change alone.
 */
export function conflictHead(
  stale: StaleCause | undefined,
  mergeable: unknown,
): string | null {
  if (stale?.conflictStop !== true || mergeable !== "CONFLICTING") return null;
  return PAIR.exec(stale.change)?.[1] ?? null;
}

/** Whether a conflict re-drive that acted on `changes` acted at `head`, against any base. */
export function redroveAtHead(
  changes: readonly string[],
  conflictStop: boolean,
  head: string,
): boolean {
  const prefix = headPrefix(head);
  return (
    conflictStop &&
    changes.some(
      (c) => c.startsWith(prefix) || c === `head ${head}, parked on a conflict`,
    )
  );
}

/**
 * Whether a re-drive that acted on `changes` (a conflict re-drive when
 * `conflictStop`) counts against the change `stale` shows now, its pull
 * request read as `mergeable`: the same change, or, at the head
 * `conflictHead` names, any base.
 */
export function redriveCounter(
  stale: StaleCause,
  mergeable: unknown,
): (changes: readonly string[], conflictStop: boolean) => boolean {
  const head = conflictHead(stale, mergeable);
  return (changes, conflictStop) =>
    changes.includes(stale.change) ||
    (head !== null && redroveAtHead(changes, conflictStop, head));
}
