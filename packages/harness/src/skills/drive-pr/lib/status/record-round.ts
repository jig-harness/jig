/**
 * Recording a counted `ROUND_READY` gate's finding anchors and churn facts
 * against the exact round `bump-round` returned.
 */
import { writeCliStderr } from "../../../../../../../plugin/shared/drive/cli.ts";
import { runDriveState } from "../state/client.ts";
import { normalizeRoundPaths } from "../state/round-paths.ts";
import { churnRoundsSetting } from "./churn-brake.ts";
import type { StatusReport } from "./evaluate.ts";
import { readRoundBlobs } from "./round-blobs.ts";
import { roundObservation } from "./round-observation.ts";
import { roundObservationOf } from "./status-report.ts";

/** Strictly parse the positive integer round printed by `bump-round`. */
export function parseCountedRound(stdout: string): number | undefined {
  const trimmed = stdout.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

/**
 * File this round's finding anchors and structural-churn facts into durable
 * state, bound to `countedRound` when provided. Returns whether the write
 * landed (`true` when none was owed).
 */
export async function persistRoundPaths(opts: {
  pr: string;
  driveStateScript: string;
  helperTimeoutSec: number;
  report: StatusReport;
  noCount: boolean;
  sweepReconciled: boolean;
  countedRound?: number;
}): Promise<boolean> {
  const { pr, report, noCount, sweepReconciled, countedRound } = opts;
  if (noCount) return true;
  const paths = report.openThreadPaths;
  if (paths === null) return true;
  const setting = churnRoundsSetting();
  const brakeOn = !setting.ok || setting.value > 0;
  // A round the replied-thread sweep did not reconcile carries no facts, nor
  // does a head the reviewer has not reviewed.
  const withFacts =
    brakeOn && sweepReconciled && report.reviewedSha === report.apiHead;
  const read = withFacts
    ? await readRoundBlobs(
        report.apiHead,
        normalizeRoundPaths(paths),
        opts.helperTimeoutSec,
      )
    : { blobs: {}, failed: false };
  const r = await runDriveState(["record-paths", pr, "--stdin-json"], {
    stderr: "inherit",
    timeoutSec: opts.helperTimeoutSec,
    scriptPath: opts.driveStateScript,
    stdin: JSON.stringify({
      paths,
      blobs: read.blobs,
      evidence: roundObservation(report),
      roundEvidence: roundObservationOf(report),
      ...(countedRound === undefined ? {} : { round: countedRound }),
      ...(!withFacts || read.failed || report.roundSevere === null
        ? {}
        : { severe: report.roundSevere }),
    }),
  });
  if (r.code !== 0) {
    writeCliStderr(
      `drive-status: could not record this round's finding anchors for #${pr} (record-paths exited ${r.code}) — structuralEscalationDue is reporting the previous round's durable state, not this one, and the structural-churn brake cannot judge this round\n`,
    );
  }
  if (r.code === 0 && read.failed) {
    writeCliStderr(
      `drive-status: the structural-churn brake has no file contents for #${pr}'s round, so it cannot judge it\n`,
    );
    return false;
  }
  return r.code === 0;
}
