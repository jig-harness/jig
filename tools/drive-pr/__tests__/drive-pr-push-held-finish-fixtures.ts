/**
 * Run by a test's pass as a script: leaves the finish record finish-round.ts
 * writes when `guarded-push.ts` refused the push for a mailbox `hold-push`
 * directive, through its own writer, for the pull request and round the
 * driver hands the pass. The record is bound to the launch named as the
 * first argument, else to the pass's own (`JIG_LAUNCH`).
 */
import type { Report } from "../../../packages/harness/src/skills/drive-pr/lib/finish-round-report.ts";
import { writePassFinish } from "../../../packages/harness/src/skills/drive-pr/lib/state/pass-finish.ts";

/** The reason `finish-round.ts` records for a held push. */
export const PUSH_HELD_REASON =
  "guarded-push.ts refused the push with exit 17: a 'hold-push' mailbox directive is active — nothing was pushed.";

if (import.meta.main) {
  const env = process.env;
  const report: Report = {
    pr: Number(env.DRIVE_PR_TARGET),
    head: "",
    state: "PUSH_HELD",
    reason: PUSH_HELD_REASON,
    pushed: false,
    stamped: false,
    headSynced: false,
    items: [],
  };
  writePassFinish(
    env.DRIVE_PR_STATE_DIR ?? "",
    Number(env.DRIVE_PR_TARGET),
    process.argv[2] ?? env.JIG_LAUNCH ?? "",
    Number(env.DRIVE_PR_ROUND),
    report,
  );
}
