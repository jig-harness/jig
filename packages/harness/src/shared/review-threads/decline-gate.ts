/**
 * The check a drive's scripts run before they decline a review finding: may
 * a `rejected` or `wont-fix` answer to it be posted, or its thread resolved?
 * `/drive-pr` answers it, from the pull request and the drive's recorded
 * rulings (`drive-state.ts admit-answer`), and this module asks it as a
 * process of its own, as `reply-to-thread.ts` asks for the lease fence.
 *
 * Only a driver pass is checked: `$DRIVE_PR_TARGET` names the driver's pull
 * request in every process it starts. Outside a drive nothing is asked. A
 * check that could not answer refuses, since a posted reply cannot be
 * withdrawn. On a thread of a merged or closed pull request the pass stops as
 * its writers do (`thread-liveness.ts`, exit 5), before anything is asked or
 * recorded; the writers read it again right before they write.
 */
import { fail, printCliErr } from "../../../../../plugin/shared/cli.ts";
import { runSibling } from "../../../../../plugin/shared/skill-program.ts";
import { isDeclineOutcome } from "../../skills/drive-pr/lib/state/severe-decline-model.ts";
import { assertThreadPrOpen } from "./thread-liveness.ts";

/** The exit code of a decline refused for want of an agreeing ruling. */
export const RULING_OWED_EXIT = 7;

/** Above the check's own reads, each under GitHub's own call deadline. */
const CHECK_TIMEOUT_SEC = 120;

const drivenPr = (): string => process.env.DRIVE_PR_TARGET ?? "";

async function assertAdmitted(
  label: string,
  args: readonly string[],
  stdin?: string,
  stage: "admit" | "confirm" | "recheck" = "admit",
): Promise<string> {
  const pr = drivenPr();
  if (pr === "") return "";
  const r = await runSibling(
    "drive-pr",
    "drive-state",
    [stage === "recheck" ? "check-answer" : "admit-answer", pr, ...args],
    {
      timeoutSec: CHECK_TIMEOUT_SEC,
      stderr: "inherit",
      ...(stdin === undefined ? {} : { stdin }),
    },
  );
  if (r.code === 0) return r.stdout.split("\n")[0] ?? "";
  if (stage === "confirm") {
    printCliErr(
      `${label}: the forge write succeeded, but recording the delivered decline failed (exit ${r.code}).`,
    );
    return "";
  }
  fail(
    r.timedOut || r.code < 0 ? 1 : r.code,
    r.code === RULING_OWED_EXIT
      ? `${label}: refused; the finding stays open.`
      : `${label}: could not establish whether this finding may be declined, so nothing was posted or resolved.`,
  );
}

export type DeclineRecheck = () => Promise<void>;

/** The final read shares the admission rule and compares the facts and ruling it saw. */
async function prepareAdmission(
  label: string,
  args: readonly string[],
  stdin?: string,
): Promise<DeclineRecheck> {
  const prior = await assertAdmitted(label, args, stdin);
  return async () => {
    const current = await assertAdmitted(label, args, stdin, "recheck");
    if (!/^[0-9a-f]{64}$/.test(prior) || current !== prior)
      fail(
        RULING_OWED_EXIT,
        `${label}: the finding or ruling changed before the write; retry from a fresh read.`,
      );
  };
}

async function assertThreadAdmitted(
  label: string,
  threadId: string,
  outcome: readonly string[],
): Promise<DeclineRecheck | undefined> {
  if (drivenPr() === "") return;
  await assertThreadPrOpen(label, threadId);
  return prepareAdmission(label, [
    "--kind",
    "thread",
    "--key",
    threadId,
    ...outcome,
  ]);
}

/** Before a reply that opens with `outcome` is posted on `threadId`. */
export async function assertReplyAdmitted(
  label: string,
  threadId: string,
  outcome: string | undefined,
): Promise<DeclineRecheck | undefined> {
  if (!isDeclineOutcome(outcome)) return;
  return assertThreadAdmitted(label, threadId, ["--outcome", outcome]);
}

/** Before `threadId` is resolved on the reply it carries. */
export async function assertResolveAdmitted(
  label: string,
  threadId: string,
): Promise<DeclineRecheck | undefined> {
  return assertThreadAdmitted(label, threadId, []);
}

/** Before one comment answers summary-only findings. */
export async function assertFindingsAdmitted(
  label: string,
  pr: string,
  answers: readonly { fingerprint: string; outcome: string }[],
  posted = false,
): Promise<DeclineRecheck | undefined> {
  if (
    drivenPr() === "" ||
    (!posted && !answers.some(({ outcome }) => isDeclineOutcome(outcome)))
  )
    return;
  if (posted && pr !== drivenPr()) return;
  if (pr !== drivenPr())
    fail(
      RULING_OWED_EXIT,
      `${label}: PR #${pr} is outside this drive of PR #${drivenPr()}.`,
    );
  const stdin = JSON.stringify({ answers });
  if (posted) {
    await assertAdmitted(label, ["--kind", "posted-finding"], stdin, "confirm");
    return;
  }
  return prepareAdmission(label, ["--kind", "finding"], stdin);
}

/** Confirm the recorded thread answer after a reply or resolution reaches the forge. */
export async function confirmThreadAnswer(
  label: string,
  threadId: string,
  outcome = "",
): Promise<void> {
  if (outcome !== "" && !isDeclineOutcome(outcome)) return;
  await assertAdmitted(
    label,
    [
      "--kind",
      "posted-thread",
      "--key",
      threadId,
      ...(outcome === "" ? [] : ["--outcome", outcome]),
    ],
    undefined,
    "confirm",
  );
}
