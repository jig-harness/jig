#!/usr/bin/env bun
/**
 * The LAST step of the `pre-push` hook chain: re-read the `hold-push`
 * directive and re-prove publication authority (`OP-ID-11`) for the push's
 * destination at the latest point this repository can reach before git
 * transfers objects.
 *
 * `guarded-push.ts` checks both before it calls `git push`, but that one
 * call runs the whole pre-push chain first — the heavy build+test phase can
 * take tens of minutes — so a `hold-push` sent or a repository that becomes
 * managed DURING validation never reached the push already underway. The
 * boundary between "the hook passes" and "git starts transferring" lives
 * inside git; the only place outside it that runs after every other gate is
 * the hook chain itself, so the recheck lives here, ordered after every
 * other `pre-push` command (the ordering contract, and the test that pins
 * it, are documented at the `lefthook.yml` entry).
 *
 * Opt-in by the environment, never by guessing: `guarded-push.ts` exports
 * `$DRIVE_PR_HOLD_RECHECK_PR` (and `$DRIVE_PR_MAILBOX_DIR`) to the `git push`
 * it spawns, plus `$DRIVE_PR_HOLD_RECHECK_ABORT_FILE`, which this script writes
 * only when it aborts the push for a hold, and
 * `$DRIVE_PR_HOLD_RECHECK_DESTINATION`, the destination that push names. A
 * push nobody wrapped — a developer's own — leaves the PR variable unset.
 * The documented hook starts Bun for every push; this script then exits
 * before reading the mailbox when that variable is unset.
 *
 * The authority proof is the guard of the process (`guardPublications`),
 * installed by the harness's `skill` command the documented hook starts;
 * the recheck asks it for the destination `guarded-push.ts` named. A hook
 * that git runs without the harness has no guard installed, so it asks
 * nothing and only the hold is checked there.
 *
 * Fail-closed like every other reader of the directive log: a hold, or a
 * directive log this cannot read, aborts the push (exit 17 — the hook's
 * non-zero status is what makes git abort). A malformed `$DRIVE_PR_HOLD_RECHECK_PR`
 * refuses too, an empty one included: the variable being set means a guarded push asked for this
 * check, so "cannot tell which PR" must not read as "no hold". A refusal of
 * the publication guard aborts the push (exit 1) with its reason.
 *
 * Exit codes: 0 no hold and an unmanaged destination (push proceeds); 17 a
 * hold is active, or the state could not be read; 1 the publication guard
 * refused the destination; 2 the PR variable is set but not a PR number, or
 * the destination variable is set but empty.
 */

import { driveScript, scriptCommand } from "./lib/scripts.ts";
import { writeFileSync } from "node:fs";
import {
  fail,
  isDigits,
  runMain,
} from "../../../../../plugin/shared/drive/cli.ts";
import { publicationRefusal } from "../../../../../plugin/shared/outbound/publication.ts";
import {
  holdAbortUnmarkedSentinel,
  PUSH_HELD_EXIT,
  readPushHoldUnderLock,
  resolveMailboxDir,
} from "./lib/state/mailbox.ts";

/** Aborts the push for a hold, marking it in the file `guarded-push.ts` named. */
function abortForHold(pr: string, reason: string): never {
  // Tell the wrapping `guarded-push.ts` THIS abort is why the push failed.
  // It cannot infer that from the mailbox afterwards: a failed gate or a
  // remote rejection followed by a hold sent later reads identically.
  const abortFile = process.env.DRIVE_PR_HOLD_RECHECK_ABORT_FILE;
  if (abortFile) {
    try {
      writeFileSync(abortFile, reason);
    } catch {
      // The abort itself (exit 17) still stops the push; the wrapper's
      // marker is lost, so say so in-band, where it reads git's relayed
      // hook output.
      const nonce = process.env.DRIVE_PR_HOLD_RECHECK_NONCE;
      if (nonce) console.error(holdAbortUnmarkedSentinel(nonce));
    }
  }
  fail(
    PUSH_HELD_EXIT,
    `push-hold-recheck: ${reason}.`,
    "The push was aborted before any objects were transferred. Clear it with:",
    `  ${scriptCommand(driveScript("mailbox"))} send ${pr} --kind directive --from <you> --command resume --target hold-push`,
    "then re-run the push.",
  );
}

/**
 * Re-proves the effective destination the push names is still unmanaged, and
 * aborts when the guard refuses. The early proof in `guarded-push.ts` ran
 * before the pre-push chain started, which can run for tens of minutes —
 * long enough for the repository to become managed. The guard was installed
 * by the harness's `skill` command; without one no proof is asked, and the
 * hold check still ran.
 */
async function recheckAuthority(): Promise<void> {
  const destination = process.env.DRIVE_PR_HOLD_RECHECK_DESTINATION;
  if (destination === undefined) return;
  if (destination === "") {
    fail(
      2,
      "push-hold-recheck: $DRIVE_PR_HOLD_RECHECK_DESTINATION is empty —",
      "refusing to push when the destination cannot be attributed.",
    );
  }
  const refusal = await publicationRefusal({
    system: "git",
    act: "git push",
    repositories: [],
    nodes: [],
    destination,
  });
  if (refusal !== null) {
    fail(
      1,
      `push-hold-recheck: ${refusal.code}: ${refusal.reason}.`,
      "The push was aborted before any objects were transferred.",
    );
  }
}

export async function main(): Promise<number> {
  const raw = process.env.DRIVE_PR_HOLD_RECHECK_PR;
  // Unset: not a guarded push; return before reading the mailbox. SET but
  // empty is not "unset" — it falls through to the malformed refusal below.
  if (raw === undefined) return 0;
  if (!isDigits(raw)) {
    fail(
      2,
      `push-hold-recheck: $DRIVE_PR_HOLD_RECHECK_PR is '${raw}', not a PR number —`,
      "refusing to push when the hold state cannot be attributed to a PR.",
    );
  }
  // Canonical form, matching what `mailbox.ts send` wrote (leading zeros
  // stripped) — the fold compares PR strings for plain equality.
  const pr = BigInt(raw).toString();
  // A read that THROWS (mailbox dir unresolvable, lock not acquirable) is an
  // unknown hold state: fail closed through the same marked-abort path as a
  // live hold, so the wrapper reports the recoverable exit 17 rather than a
  // generic push failure.
  let held: { blocked: boolean; reason: string };
  try {
    held = await readPushHoldUnderLock(
      await resolveMailboxDir(),
      pr,
      "push-hold-recheck.ts (pre-push)",
    );
  } catch (e) {
    held = {
      blocked: true,
      reason: `hold-push state could not be read (${e instanceof Error ? e.message : String(e)})`,
    };
  }
  if (held.blocked) abortForHold(pr, held.reason);
  await recheckAuthority();
  return 0;
}

if (import.meta.main) runMain("push-hold-recheck.ts", main);
