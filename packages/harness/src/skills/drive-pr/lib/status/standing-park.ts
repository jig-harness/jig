/**
 * The standing structural-churn park in `evaluate.ts`: it holds whatever
 * work is live and takes precedence over every reviewer gate, while a
 * conflicting pull request is still reported first so conflict repair runs
 * while the decision waits.
 */
import { churnParkReason } from "./churn-brake.ts";
import { unresolvedThreads } from "./evidence.ts";
import { openThreadFacts } from "./round-observation.ts";
import {
  actionableParkKeys,
  readParkedSets,
  standingProvisionalKeys,
} from "../provisional.ts";
import { readFailure } from "./probe-stop.ts";
import { terminal } from "./terminal-states.ts";
import type { StatusReport } from "./status-report.ts";
import type { EvaluateContext } from "./evaluate.ts";

export interface StandingParkGate {
  parked: NonNullable<Awaited<ReturnType<typeof readParkedSets>>> | null;
  stop: number | null;
}

export async function standingParkGate(
  ctx: EvaluateContext,
  report: StatusReport,
  conflicting: boolean,
  stillOnHead: () => Promise<number>,
): Promise<StandingParkGate> {
  const parked = await readParkedSets(ctx);
  if (parked === null) {
    return {
      parked: null,
      stop: terminal(
        report,
        "INDETERMINATE",
        `cannot read the parked set for #${ctx.pr} — an unreadable parked set would re-arm work a human parked`,
      ),
    };
  }
  const parkedKeys = parked.keys;
  const braked = churnParkReason(parked.selfParked);
  if (braked === null) return { parked, stop: null };
  report.parkedItemKeys = [...parkedKeys].sort();
  report.churnParkKeys = [...parked.selfParked].sort((a, b) =>
    a.localeCompare(b),
  );
  const conflictText = `PR #${ctx.pr} conflicts with its base (mergeable=${report.mergeable}${report.mergeStateStatus !== "" ? `, mergeStateStatus=${report.mergeStateStatus}` : ""})`;
  const baseText = `Merge ${report.baseRefName !== "" ? report.baseRefName : "the base branch"} into this one, push, and re-run; nothing here becomes judgeable with time`;
  const threads = await unresolvedThreads(
    ctx.pr,
    ctx.botsOnly,
    ctx.helperTimeoutSec,
  );
  if (threads === null)
    return {
      parked,
      stop: readFailure(
        report,
        `cannot enumerate review threads on #${ctx.pr}`,
      ),
    };
  report.threadsOpen = threads.length;
  Object.assign(report, openThreadFacts(threads));
  report.threadsParked = threads.filter((t) =>
    parkedKeys.has(String(t.threadId)),
  ).length;
  const provisionalKeys = standingProvisionalKeys(threads, parkedKeys);
  const liveThreads =
    report.threadsOpen - report.threadsParked - provisionalKeys.size;
  const liveWork = Math.max(liveThreads, 0);
  const rc = await stillOnHead();
  if (rc !== 0) return { parked, stop: rc };
  report.actionableParkKeys = actionableParkKeys(parked);
  return {
    parked,
    stop: conflicting
      ? terminal(
          report,
          "PR_CONFLICTING",
          `${conflictText} and ${braked} (${liveWork} live item(s) held on ${report.apiHead}). ${baseText}`,
        )
      : terminal(report, "HITL_PARKED", `${braked} — answer it, then re-arm`),
  };
}
