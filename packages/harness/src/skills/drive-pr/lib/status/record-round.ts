/**
 * Recording a counted `ROUND_READY` gate's finding anchors and churn facts
 * against the exact round `bump-round` returned.
 */
import { writeCliStderr } from "../../../../../../../plugin/shared/drive/cli.ts";
import { runDriveState } from "../state/client.ts";
import {
  DRIVE_HELD_ELSEWHERE_EXIT,
  SESSION_LEASE_HELD_EXIT,
} from "../state/lease-model.ts";
import { outOfBand } from "./terminal-states.ts";
import { normalizeRoundPaths } from "../state/round-paths.ts";
import { churnRoundsSetting } from "./churn-brake.ts";
import type { StatusReport } from "./evaluate.ts";
import { readRoundBlobs } from "./round-blobs.ts";
import { roundObservation } from "./round-observation.ts";
import { roundObservationOf } from "./status-report.ts";

/** Strictly parse the positive integer round printed by `bump-round`. */
function parseCountedRound(stdout: string): number | undefined {
  const trimmed = stdout.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

/**
 * Count the reviewed head, preserving the lease-specific exits the drive
 * uses to distinguish a competing resolver from a failed state write.
 */
export async function countReadyRound(
  ctx: RoundStateContext,
  report: StatusReport,
): Promise<{ round: number } | { exit: number }> {
  const bump = await runDriveState(
    ["bump-round", ctx.pr, "--head", report.apiHead],
    {
      stderr: "pipe",
      timeoutSec: ctx.helperTimeoutSec,
      scriptPath: ctx.driveStateScript,
    },
  );
  if (bump.code !== 0 && bump.stderr) writeCliStderr(bump.stderr);
  if (bump.code === SESSION_LEASE_HELD_EXIT)
    return {
      exit: outOfBand(
        report,
        "SESSION_LEASE_HELD",
        "another live session in this working tree holds the drive lease for this PR",
      ),
    };
  if (bump.code === DRIVE_HELD_ELSEWHERE_EXIT)
    return {
      exit: outOfBand(
        report,
        "DRIVE_HELD_BY_OTHER_WORKTREE",
        "another live working tree is driving this PR — refusing to be the second resolver",
      ),
    };
  const round = bump.code === 0 ? parseCountedRound(bump.stdout) : undefined;
  if (round !== undefined) return { round };
  report.state = "INDETERMINATE";
  report.reason =
    bump.code === 0
      ? `bump-round for ${report.apiHead} printed no counted round`
      : `could not record the round for ${report.apiHead} — the durable round budget would not survive a restart`;
  return { exit: 1 };
}

interface RoundStateContext {
  pr: string;
  driveStateScript: string;
  helperTimeoutSec: number;
}

export interface RecordedRound {
  ok: boolean;
  publishFacts?: () => Promise<boolean>;
  withdrawFacts?: (moved: boolean) => Promise<boolean>;
}

async function writePaths(
  ctx: RoundStateContext,
  input: Record<string, unknown>,
): Promise<boolean> {
  const r = await runDriveState(["record-paths", ctx.pr, "--stdin-json"], {
    stderr: "inherit",
    timeoutSec: ctx.helperTimeoutSec,
    scriptPath: ctx.driveStateScript,
    stdin: JSON.stringify(input),
  });
  if (input.withdraw === true) return r.code === 4;
  if (input.judged !== undefined) return r.code === 4 || r.code === 5;
  if (r.code !== 0) {
    writeCliStderr(
      `drive-status: could not record this round's finding anchors for #${ctx.pr} (record-paths exited ${r.code}) — the structural-churn brake cannot judge this round\n`,
    );
  }
  return r.code === 0;
}

/**
 * Record the anchors and keep the brake's measurement in memory. Until the
 * brake certifies the head/base and calls publishFacts, state carries just
 * the anchor observation, even if the gate is interrupted or cannot reread it.
 */
export async function persistRoundPaths(
  ctx: RoundStateContext,
  report: StatusReport,
  countedRound: number,
  sweepReconciled: boolean,
): Promise<RecordedRound> {
  const paths = report.openThreadPaths;
  if (paths === null) return { ok: true };
  const ok = await writePaths(ctx, {
    paths,
    round: countedRound,
    evidence: roundObservation(report),
    roundEvidence: roundObservationOf(report),
  });
  if (!ok) return { ok };
  const setting = churnRoundsSetting();
  if (
    !setting.ok ||
    setting.value === 0 ||
    !sweepReconciled ||
    report.reviewedSha !== report.apiHead
  )
    return { ok };
  const normalized = normalizeRoundPaths(paths);
  const read = await readRoundBlobs(
    report.apiHead,
    normalized,
    ctx.helperTimeoutSec,
  );
  if (read.failed) {
    writeCliStderr(
      `drive-status: the structural-churn brake has no file contents for #${ctx.pr}'s round, so it cannot judge it\n`,
    );
    return { ok: false };
  }
  const facts = {
    blobs: read.blobs,
    ...(report.roundSevere === null ? {} : { severe: report.roundSevere }),
  };
  const entry = { paths: normalized, round: countedRound };
  return {
    ok,
    publishFacts: () => writePaths(ctx, { ...entry, ...facts }),
    withdrawFacts: (moved) =>
      writePaths(ctx, {
        ...entry,
        ...(moved ? { withdraw: true } : { judged: facts }),
      }),
  };
}
