/**
 * A follow-up's own state label, written when a run a person ran ends:
 * `followed-up` when it is done, `followup-failed` when it failed, through the
 * shared projection (`shared/pr-labels/`) the drive writes with (`marker.ts`
 * `done` and `failed`).
 *
 * The setting is `dispatch.labels` on the repository's default branch, as a
 * drive reads it (`default-branch-labels.ts`). The write is best effort: its
 * forge calls run under `ghCall`'s deadline, the edit only when the labels
 * disagree, and a failure is one line the caller prints.
 */
import { failureText } from "../../../../../../plugin/shared/failure-text.ts";
import type { StateName } from "../../../../../../plugin/shared/pr-labels/projection.ts";
import {
  defectLine,
  type OwnForge,
  type OwnWrite,
  ownWriteLine,
  writeOwnState,
} from "../../../../../../plugin/shared/pr-labels/write.ts";
import { defaultBranchLabels } from "../../../../../../plugin/shared/pr-labels/default-branch.ts";
import { labelForge } from "../../../../../../plugin/shared/pr-labels/forge.ts";

/** How a follow-up ended, and so which state label it ends with. */
export type FollowupOutcome = "done" | "failed";

const END_STATE = {
  done: "followed-up",
  failed: "followup-failed",
} as const satisfies Readonly<Record<FollowupOutcome, StateName>>;

export interface FollowupEnd {
  slug: string;
  pr: number;
  outcome: FollowupOutcome;
  /** The repository's setting; by default its default branch's. */
  settings?: () => ReturnType<typeof defaultBranchLabels>;
  forge?: OwnForge;
}

/** What one follow-up label write did, and the line to print (`null` for nothing to say). */
export interface FollowupLabel {
  write:
    | OwnWrite
    | { outcome: "unreadable"; detail: string }
    | { outcome: "defect"; detail: string };
  line: string | null;
}

/** Write the follow-up's end as its state label. Never throws. */
export async function labelFollowupEnd(
  end: FollowupEnd,
): Promise<FollowupLabel> {
  try {
    const settings = await (
      end.settings ?? (() => defaultBranchLabels(process.cwd(), end.slug))
    )();
    if (!settings.ok) {
      const detail = settings.failure.reason;
      return {
        write: { outcome: "unreadable", detail },
        line: `PR #${end.pr}'s state label is not written: dispatch.labels does not read (${detail})`,
      };
    }
    const write = await writeOwnState({
      config: settings.value.config,
      pr: end.pr,
      projected: { state: END_STATE[end.outcome] },
      writer: "followup",
      forge: end.forge ?? labelForge(end.slug),
    });
    return { write, line: ownWriteLine(end.pr, write) };
  } catch (error) {
    return {
      write: { outcome: "defect", detail: failureText(error) },
      line: defectLine(`PR #${end.pr}`, error),
    };
  }
}

/** Whether a follow-up label write left nothing recorded that should have been: unread, refused, or a defect. */
export function labelFailed(label: FollowupLabel): boolean {
  const o = label.write.outcome;
  return o === "unreadable" || o === "refused" || o === "defect";
}
