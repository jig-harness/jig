/**
 * At every round boundary, before the gate: read each standing provisional
 * decision's thread (or, for a provisional `decide` ruling, the pull
 * request's conversation) for a person's comment after it. A comment by an
 * verified repository writer reverses the decision: the reversal is
 * recorded in the drive state (`reverse-decision`) and the item is parked
 * under `human-thread` with a framed decision record (a reversed reply's
 * thread is unresolved first, so it is open again), so the round never
 * decides it again and the drive stops for the person once only parked
 * items remain. An unresolve alone is not a reversal and changes nothing.
 *
 * A thread that cannot be read ends the round as INDETERMINATE (exit 1):
 * a resolved thread whose reversal went unread would otherwise let the
 * drive converge over a person's comment.
 */
import { type CommentLike, readDriveState } from "./rearm.ts";
import { helperTimeoutSeconds } from "../../../../../../../plugin/shared/drive/proc.ts";
import { readReversals } from "../provisional.ts";
import {
  standingProvisional,
  type UnattendedDecision,
} from "../state/decisions.ts";
import { runUnresolveThread } from "../rrc-scripts.ts";
import { runDriveState } from "../state/client.ts";
import type { ParkedDecision } from "../../../../../../../plugin/shared/decisions/park.ts";

/** The class a reversed provisional decision is parked under. */
const REVERSAL_CLASS = "human-thread";

/** The checked JSON decision a reversal is parked with. */
function reversalRecord(d: UnattendedDecision, by: CommentLike): string {
  const what =
    d.class === "provisional-reply"
      ? `the provisional \`${d.outcome ?? "reply"}\` on thread \`${d.key}\``
      : `the provisional ruling \`${d.key}\``;
  const decision: ParkedDecision = {
    schema: "parked-decision/v1",
    class: REVERSAL_CLASS,
    call: {
      id: "a",
      question: `Should ${what} stand, now that ${by.author || "a collaborator"} has commented on it?`,
      options: [
        {
          id: "follow",
          name: "Follow the comment",
          summary:
            "The next round acts on the comment as a person's verdict, and replies with the outcome it leads to.",
          pay: ["The work the comment asks for, if it asks for a fix."],
        },
        {
          id: "keep",
          name: "Keep the provisional outcome",
          summary: "Nothing on the branch; the provisional decision stands.",
          pay: ["The comment goes unanswered unless a person answers it."],
        },
      ],
      recommended: "follow",
      why: "A person's comment on a provisional decision reverses it, and the drive never decides it again.",
    },
    steps: [
      `Answer on ${d.class === "provisional-reply" ? "the thread" : `the pull request with a line \`answer ${d.key}: …\``} (${by.url}) with what the drive should do, then re-arm the drive.`,
    ],
    alreadyDone: `Decided ${what} at the \`${d.level}\` autonomy level (${d.record || "no record"}), and recorded the comment ${by.url} as its reversal.`,
  };
  return JSON.stringify(decision);
}

async function reverse(
  pr: string,
  d: UnattendedDecision,
  by: CommentLike,
): Promise<boolean> {
  // A person's comment makes the thread theirs: it is open again, and the
  // arbiter's `escalated` ruling gives way to `human-thread`, which `park`
  // then admits.
  if (d.class === "provisional-reply") {
    const reopened = await runUnresolveThread([d.key ?? ""], {
      stderr: "inherit",
      timeoutSec: helperTimeoutSeconds(),
    });
    if (reopened.code !== 0) return false;
    const ruled = await runDriveState(["rule", pr], {
      stdin: JSON.stringify({
        key: d.key,
        verdict: "escalate",
        class: REVERSAL_CLASS,
      }),
      stderr: "inherit",
      timeoutSec: helperTimeoutSeconds(),
    });
    if (ruled.code !== 0) return false;
  }
  // Parked first: a park that lands before a failed record is parked again,
  // whole, by the next sweep, which still finds the decision standing.
  const parked = await runDriveState(
    [
      "park",
      pr,
      "--key",
      d.key ?? "",
      "--kind",
      d.class === "provisional-reply" ? "thread" : "finding",
      "--class",
      REVERSAL_CLASS,
    ],
    {
      stdin: reversalRecord(d, by),
      stderr: "inherit",
      timeoutSec: helperTimeoutSeconds(),
    },
  );
  if (parked.code !== 0) return false;
  const recorded = await runDriveState(["reverse-decision", pr], {
    stdin: JSON.stringify({
      key: d.key,
      by: by.author,
      url: by.url,
      at: by.at,
    }),
    stderr: "inherit",
    timeoutSec: helperTimeoutSeconds(),
  });
  return recorded.code === 0;
}

/**
 * Record and park every reversed provisional decision; `null` to go on with
 * the round, `1` when a thread could not be read or a reversal not parked.
 */
export async function sweepProvisional(pr: string): Promise<number | null> {
  const state = await readDriveState(pr);
  if (state === null) {
    console.error(
      `provisional: cannot read PR #${pr}'s drive state, so whether a person reversed a provisional decision is unknown.`,
    );
    return 1;
  }
  const standing = standingProvisional(state.decisions ?? []);
  if (standing.length === 0) return null;
  let failed = 0;
  for (const [d, read] of await readReversals(pr, standing)) {
    if (!read.ok) {
      console.error(
        `provisional: could not read the comments on ${d.key} (${read.failure.reason}), so whether a person reversed its provisional decision is unknown.`,
      );
      failed += 1;
      continue;
    }
    const by = read.value;
    if (by === null) continue;
    if (await reverse(pr, d, by)) {
      console.error(
        `provisional: ${by.author} reversed the provisional decision on ${d.key} (${by.url}); parked under ${REVERSAL_CLASS} for them.`,
      );
    } else {
      console.error(
        `provisional: ${by.author} reversed the provisional decision on ${d.key} (${by.url}), but recording or parking it failed; the park class ${REVERSAL_CLASS} must be among autonomy.park_classes.`,
      );
      failed += 1;
    }
  }
  return failed === 0 ? null : 1;
}
