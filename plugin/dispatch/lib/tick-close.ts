/** The tick's closing notes on its receipt: the reflection route's work, and the optional reads a low forge budget skipped. */
import { ExitError } from "../../shared/cli.ts";
import { swallow } from "../../shared/errors.ts";
import { currentIso, currentMs, isoOf } from "../../shared/time.ts";
import type { ScheduledUpgrade } from "../../runtime/upgrade-record.ts";
import {
  newRunId,
  pruneReceipts,
  type TickPhase,
  type TickReceipt,
  writeReceipt,
} from "../receipts.ts";
import { timeLeftMs } from "./actions/launch.ts";
import { defectOf } from "./defect.ts";
import { routeRecurrences } from "./reflection-route.ts";
import type { TickContext, TickOptions } from "./tick-context.ts";
import { lowBudget, OPTIONAL_READS } from "./tick-reads.ts";
import { upgradeField } from "./tick-starter.ts";

/**
 * The reflection route, after every launch: each class that recurs recorded
 * where reflection is on. What it did goes on the receipt; a failure there
 * leaves the tick's exit status as it is.
 */
export async function routeReflection(
  receipt: TickReceipt,
  context: TickContext,
): Promise<void> {
  const { apply } = context;
  // In the order the repositories were named, not the order their reads finished.
  const named = [...new Set(context.options.repos)];
  const rank = (path: string) => named.indexOf(path);
  const ordered = [...context.reflections].sort(
    (a, b) => rank(a.path) - rank(b.path),
  );
  const reflection = await routeRecurrences(ordered, {
    apply: apply !== null,
    nowMs: currentMs(),
    timeLeftMs: apply === null ? null : timeLeftMs(apply),
  });
  if (reflection !== null) receipt.reflection = reflection;
}

/** Say on the receipt that the optional reads were skipped, when the forge's budget was low as the tick started. */
export async function noteBudget(
  receipt: TickReceipt,
  context: TickContext,
): Promise<void> {
  const budget = await context.reads.budget();
  if (lowBudget(budget))
    receipt.lowBudget = {
      remaining: budget.remaining,
      limit: budget.limit,
      skipped: [...OPTIONAL_READS],
    };
}

/**
 * The receipt of a tick a throw stopped before its act phase (a state
 * database refused at the start, a lock that could not be taken), so `jig
 * status` and `jig doctor` read the failure rather than the tick before it.
 * Best effort: the throw it records is what the tick reports.
 */
export function abortedReceipt(
  options: TickOptions,
  at: Temporal.Instant,
  phase: TickPhase,
  error: unknown,
  upgrade?: ScheduledUpgrade,
): void {
  try {
    writeReceipt({
      version: 1,
      runId: newRunId(at),
      startedAt: isoOf(at),
      finishedAt: currentIso(),
      completed: false,
      apply: options.apply === true,
      exitStatus: error instanceof ExitError ? error.code : 1,
      ...(upgrade === undefined ? upgradeField() : { upgrade }),
      defect: defectOf(phase, error),
      repos: [],
    });
    // A timer that fails every tick would otherwise never prune; the receipt
    // just written is the newest, so the latest failure survives.
    pruneReceipts(currentMs(), undefined, options.machine?.receiptsDays);
  } catch (unwritten) {
    swallow(unwritten, "the receipt of a tick a throw stopped");
  }
}
