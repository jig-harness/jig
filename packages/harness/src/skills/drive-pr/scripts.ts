// Scope: the `drive-pr` scripts the skills in this harness run: the round
// count, the lease fence and release, and the reads of a reviewer's summary.
import type { Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "assert-post-allowed": async () =>
    (
      await import(
        "../../../../../plugin/skills/drive-pr/scripts/assert-post-allowed.ts"
      )
    ).main,
  "drive-state": async () => {
    const { executeDriveState } = await import(
      "../../../../../plugin/skills/drive-pr/scripts/lib/state/dispatch.ts"
    );
    return {
      label: "drive-state.ts",
      run: () => executeDriveState(process.argv.slice(2)),
    };
  },
  "release-sessionless-lease": async () =>
    (
      await import(
        "../../../../../plugin/skills/drive-pr/scripts/release-sessionless-lease.ts"
      )
    ).main,
  "review-head": async () =>
    (
      await import(
        "../../../../../plugin/skills/drive-pr/scripts/review-head.ts"
      )
    ).main,
  "self-inflicted": async () =>
    (
      await import(
        "../../../../../plugin/skills/drive-pr/scripts/self-inflicted.ts"
      )
    ).main,
  "summary-findings": async () => {
    const { executeSummaryFindings } = await import(
      "../../../../../plugin/skills/drive-pr/scripts/summary-findings.ts"
    );
    return () => executeSummaryFindings();
  },
};
