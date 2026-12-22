/**
 * The driver's own read of a head a CI-repair or CI-diagnose pass may have
 * stood down on. A pass stands down when its fresh gate no longer reads
 * `CONVERGED` because open review work appeared; the driver confirms that
 * with one evaluation through the same view as its round gate (the drive's
 * thread scope, its head sync and its inherited head) before it decides
 * whether the stand-down spends anything.
 */
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import {
  driveStatusOnceTimeoutSeconds,
  type RunResult,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { runDriveStatus } from "../run-drive-status.ts";
import { logChildStderr } from "./failure-stop.ts";
import { finalReadArgs } from "./final-regate.ts";
import type { DriveRoundContext } from "./round-context.ts";

/** At most this many thread ids are named in a log line or a receipt. */
const NAMED_THREADS = 5;

/** What the driver's read says of the head after the pass. */
export interface StandDownRead {
  /** The head carries open review work: `ROUND_READY` on that same head. */
  reviewWork: boolean;
  /** The read's state, or `unreadable`. */
  state: string;
  /** The open threads the read counted. */
  threads: string[];
}

const stringsIn = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

/** Parse a status report; an unreadable one carries no review work. */
export function standDownReadOf(
  result: Pick<RunResult, "stdout" | "code" | "timedOut">,
  head: string,
): StandDownRead {
  let report: unknown;
  try {
    report = JSON.parse(result.stdout);
  } catch (error) {
    swallow(error, "the driver's stand-down read printed no report");
    report = null;
  }
  if (!isRecord(report) || typeof report.state !== "string") {
    const why = result.timedOut ? "timed out" : `exit ${result.code}`;
    return { reviewWork: false, state: `unreadable (${why})`, threads: [] };
  }
  const apiHead = isRecord(report.head) ? report.head.api : undefined;
  const threads = isRecord(report.work)
    ? stringsIn(report.work.unresolvedThreadKeys)
    : [];
  return {
    reviewWork: report.state === "ROUND_READY" && apiHead === head,
    state: report.state,
    threads,
  };
}

/**
 * Read the head the pass ran on with the round gate's view: the final
 * re-read's arguments, one evaluation that counts no round.
 */
export async function readStandDown(
  context: DriveRoundContext,
  head: string,
): Promise<StandDownRead> {
  const result = await runDriveStatus(finalReadArgs(context), {
    timeoutSec: driveStatusOnceTimeoutSeconds(),
  });
  logChildStderr(result);
  return standDownReadOf(result, head);
}

/** Thread ids for a log line or a receipt, bounded. */
export function namedThreads(threads: readonly string[]): string {
  if (threads.length === 0) return "none named";
  const shown = threads.slice(0, NAMED_THREADS).join(", ");
  const more = threads.length - NAMED_THREADS;
  return more > 0 ? `${shown} and ${more} more` : shown;
}
