/** Read the live round report and preview conflicts from positively measured dry-run evidence. */
import { refreshDrivePolicy } from "./policy-refresh.ts";
import type { DriveRoundContext } from "./round-context.ts";
import { backlogVerificationFlags } from "./backlog-verification.ts";

import {
  conflictFixCommands,
  conflictRepairRounds,
  fixRemote,
} from "./settings.ts";

import { limitLine, reportLimit } from "../forge-limit.ts";
import { runDriveStatus } from "../run-drive-status.ts";

import { measureUnpushed } from "./unpushed.ts";
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import { driverRuntime } from "./runtime.ts";
import { escalatedConflictNote } from "./conflict.ts";

async function previewConflictingRound(
  status: Record<string, unknown>,
  context: DriveRoundContext,
  reasonLine: string,
): Promise<number | "continue" | null> {
  const merge = (status.merge ?? {}) as Record<string, unknown>;
  const work = (status.work ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
  const unresolvedThreads = num(work.unresolvedThreads);
  const parkedThreads = num(work.parkedThreads);
  const summaryUnaddressed = num(work.summaryUnaddressed);
  const parkedSummaryFindings = num(work.parkedSummaryFindings);
  const churnParked =
    Array.isArray(work.churnParkKeys) && work.churnParkKeys.length > 0;
  if (
    merge.mergeable === "CONFLICTING" &&
    unresolvedThreads !== null &&
    parkedThreads !== null &&
    summaryUnaddressed !== null &&
    parkedSummaryFindings !== null &&
    // The drive's own churn park holds whatever work is live, and a
    // conflict is still reported first, so the preview matches it.
    (churnParked ||
      (unresolvedThreads - parkedThreads <= 0 &&
        summaryUnaddressed - parkedSummaryFindings <= 0))
  ) {
    const base = String(
      (status.base as Record<string, unknown> | undefined)?.refName ?? "",
    );
    // Mirror case 9's own budget check (`context.conflictRepairs < conflictBudget`
    // further below) instead of always previewing a repair pass: this
    // shortcut returns before `conflictRepairs` could ever be
    // incremented, so it is always comparing against a fresh 0, which
    // collapses the same comparison to "is the budget positive". Without
    // this, `DRIVE_PR_CONFLICT_REPAIR_ROUNDS=0` still previewed "would
    // run a conflict-resolution pass" even though the real,
    // non-dry-run path takes the manual exit-9 stop instead.
    const conflictBudget = conflictRepairRounds();
    if (context.escalateConflicts === true) {
      // The live path prints the escalated note before it reads the base at
      // all (`conflict.ts`), so an unreadable base must not hide it here.
      console.error(`(dry-run) ${escalatedConflictNote(context.pr)}`);
    } else if (base === "") {
      console.error(
        "(dry-run) PR is conflicting with nothing left to work, but the base ref could not be read",
      );
    } else if (conflictBudget > 0) {
      console.error(
        `(dry-run) would run a conflict-resolution pass against ${fixRemote()}/${base}`,
      );
    } else {
      console.error(
        `PR #${context.pr} conflicts with its base and has nothing left that the drive can work — stopping.`,
      );
      console.error(reasonLine);
      console.error(
        `  Fix: ${conflictFixCommands(base)}, resolve, run the gates, push. (DRIVE_PR_CONFLICT_REPAIR_ROUNDS=0 disables the automated repair pass)`,
      );
    }
    return 9;
  }

  return null;
}

/**
 * The reviewer failure a status probe's exit-7 stop witnessed, for the stop
 * event the dispatcher reads (`reviewer-failure.ts`); `null` for any other
 * stop. A neutral run is terminal here only if it said it did not complete
 * and the probe could confirm there was no review. Other exit-7 stops keep
 * their existing recovery rules.
 */
export function reviewerFailureOf(
  code: number,
  status: Record<string, unknown>,
): (typeof driverRuntime)["reviewerFailure"] {
  const apiHead = (status.head as Record<string, unknown> | undefined)?.api;
  const reviewer = status.reviewer as Record<string, unknown> | undefined;
  if (
    code !== DRIVE_EXIT.REVIEWER_FAILED ||
    status.state !== "REVIEWER_FAILED" ||
    reviewer?.conclusion !== "neutral" ||
    typeof apiHead !== "string" ||
    !/^[0-9a-f]{40}$/.test(apiHead)
  )
    return null;
  const app = reviewer.app;
  return {
    reviewerHead: apiHead,
    ...(typeof app === "string" && /^[a-z0-9-]+$/i.test(app)
      ? { reviewerApp: app }
      : {}),
    ...(reviewer.gaveUp === true ? { reviewerGaveUp: true as const } : {}),
  };
}

export async function readRoundStatus(
  context: DriveRoundContext,
  forward: string[],
  probeFlags: string[],
): Promise<
  | number
  | "continue"
  | { code: number; status: Record<string, unknown>; reasonLine: string }
> {
  // Commits a pass left unpushed, or the drive was armed over, go to the gate
  // as an inherited head rather than to a HEAD_LAG poll that cannot end.
  const stranded = await measureUnpushed(context);
  if (stranded !== null) return stranded;
  const inherited =
    context.inheritedHead === ""
      ? []
      : ["--inherited-head", context.inheritedHead];
  // Refresh the base branch policy before the gate evaluates the round. A
  // spent rate limit is answered as the gate's own (`forge-limit-stop.ts`).
  const limit = await refreshDrivePolicy(context.pr);
  if (limit !== null)
    return {
      code: DRIVE_EXIT.FORGE_RATE_LIMITED,
      status: { rateLimit: reportLimit(limit) },
      reasonLine: `  ${limitLine(limit)}`,
    };
  const statusRes = await runDriveStatus(
    [
      context.pr,
      "--json",
      ...forward,
      ...probeFlags,
      ...backlogVerificationFlags(context),
      ...inherited,
    ],
    { stderr: "inherit" },
  );
  const code = statusRes.code;
  let status: Record<string, unknown> = {};
  try {
    status = JSON.parse(statusRes.stdout) as Record<string, unknown>;
  } catch {
    status = {};
  }
  const reasonLine = `  ${String(status.reason ?? "")}`;
  // A directive may have arrived during drive-status.ts's long poll. Re-gate
  // after a resumed pause so its pre-pause snapshot cannot authorize work.
  const mailboxAfterStatus = await context.mailboxCheckpoint();
  if (typeof mailboxAfterStatus === "number") return mailboxAfterStatus;
  if (mailboxAfterStatus === "resumed") return "continue";

  driverRuntime.reviewerFailure = reviewerFailureOf(code, status);

  // A dry run can NEVER see the real `code === 9` (PR_CONFLICTING)
  // certification: `--no-count` — part of every dry-run probe's
  // `probeFlags`, unconditionally — suppresses the replied-thread
  // reconciliation sweep, and `UNRECONCILED_STOPPERS` (`drive-status.ts`)
  // withholds code 9 until that sweep has run and succeeded, degrading to
  // INDETERMINATE (1) instead regardless of `--once`. That silently made
  // case 9's own dry-run preview below dead code, contradicting
  // README.md's "`--dry-run` reports what each round would do".
  // Recognise the SAME condition `evaluate()` uses to decide
  // PR_CONFLICTING — mergeable === 'CONFLICTING' and nothing LIVE left to
  // work — directly off this already-fetched report instead: the counts
  // below come from a plain, non-mutating enumeration, not from the
  // reconciliation sweep dry-run suppresses, so reading them here mutates
  // nothing and needs no certification. Every field must be a POSITIVELY
  // measured number, never a null (unmeasured) treated as zero — an
  // uncertain read must fall through to the honest INDETERMINATE below,
  // not manufacture a preview from a guess.
  if (context.dryRun) {
    {
      const stage = await previewConflictingRound(status, context, reasonLine);
      if (stage !== null) return stage;
    }
  }

  return { code, status, reasonLine };
}
