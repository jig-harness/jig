/**
 * The epics reading a scheduled progress review takes: the epics in
 * progress and the epics closed in the trailing 28 days, through the
 * tracker port (`startedIssueActivity` and `issuesInWindow` on the
 * configured epic label, which GitHub Issues widens to the configured epic
 * issue types). The adapters' own transports bound, page and record each
 * request ([ADR-0021](../../../docs/adr/ADR-0021-outbound-calls-are-governed.md));
 * the whole reading also stops at `EPICS_DEADLINE_MS`.
 *
 * It is taken only once a scheduled review is due and the hour's starts are
 * not spent (`scheduledGate`), never on every tick, and an earlier complete
 * reading younger than `EPICS_REUSE_MS` is reused without sending. A
 * transport failure or the deadline marks the reading partial, with its
 * failure class and cause, so no epics-in-flight finding comes from it; any
 * other error is a defect and propagates.
 */
import { swallow } from "../../shared/errors.ts";
import {
  type FailureClass,
  failureOf,
  OutboundError,
} from "../../shared/outbound/failure.ts";
import { parseTrackerLabels } from "../../shared/tracker-labels.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { failureText } from "../../shared/failure-text.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { byCodeUnit } from "../../shared/code-unit-order.ts";
import type { EpicsReading } from "./progress-review-digest.ts";

/** How long the whole epics reading may take. */
const EPICS_DEADLINE_MS = 30_000;
/** How long a complete reading is reused instead of read again. */
export const EPICS_REUSE_MS = 3_600_000;
/** The trailing window epics closed in are counted over. */
export const EPICS_WINDOW_MS = 28 * 86_400_000;

/** Where a repository's epics are read: its tracker and its epic label. */
export interface EpicsSource {
  tracker: Pick<Tracker, "startedIssueActivity" | "issuesInWindow">;
  label: string;
}

/** The tick's tracker and the repository's configured epic label; `null` when either is missing. */
export function epicsSourceOf(
  values: Record<string, unknown>,
  tracker: Tracker | null,
): EpicsSource | null {
  if (tracker === null) return null;
  try {
    return { tracker, label: parseTrackerLabels(values).epic };
  } catch (error) {
    // The labels do not read; the tick's tracker read names why, and the review reports the source missing.
    swallow(error, "the epic label does not read");
    return null;
  }
}

/** The reading, whether it was reused, and the failure class of a read that failed. */
export interface EpicsRead {
  reading: EpicsReading | null;
  reused: boolean;
  failure: FailureClass | null;
}

/**
 * Read the epics, or reuse `previous` when it is complete and recent. With
 * no source the reading is `null`: the review names it missing.
 */
export async function readEpics(
  source: EpicsSource | null | undefined,
  nowMs: number,
  previous: EpicsReading | null | undefined,
  deadlineMs = EPICS_DEADLINE_MS,
): Promise<EpicsRead> {
  if (source === null || source === undefined)
    return { reading: null, reused: false, failure: null };
  if (fresh(previous, nowMs))
    return { reading: previous ?? null, reused: true, failure: null };
  const sinceMs = nowMs - EPICS_WINDOW_MS;
  const answered = await askTracker(source, sinceMs, nowMs, deadlineMs);
  if ("failure" in answered) {
    const reason = `${answered.failure}: ${failureText(answered.cause)}`;
    return {
      reading: {
        inProgress: [],
        closed28: [],
        readAt: isoFromMs(nowMs),
        complete: false,
        failure: reason,
      },
      reused: false,
      failure: answered.failure,
    };
  }
  const [started, closed] = answered.value;
  return {
    reading: {
      inProgress: started.map((e) => e.epic).sort(byCodeUnit),
      closed28: closed
        .filter((f) => inWindow(f.completedAt, sinceMs, nowMs))
        .map((f) => f.id)
        .sort(byCodeUnit),
      readAt: isoFromMs(nowMs),
      complete: true,
    },
    reused: false,
    failure: null,
  };
}

type Answered = [
  Awaited<ReturnType<Tracker["startedIssueActivity"]>>,
  Awaited<ReturnType<Tracker["issuesInWindow"]>>,
];

/**
 * The two tracker reads, under one deadline. A transport failure (an error
 * carrying a closed failure class) or the deadline is answered with its
 * class and cause; anything else is a defect and propagates to the
 * repository's boundary.
 */
async function askTracker(
  source: EpicsSource,
  sinceMs: number,
  untilMs: number,
  deadlineMs: number,
): Promise<{ value: Answered } | { failure: FailureClass; cause: unknown }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DeadlinePassed("the epics reading passed its deadline"));
    }, deadlineMs);
  });
  try {
    const value = await Promise.race([
      Promise.all([
        // Only the epics' keys are counted, so no epic's children are read.
        source.tracker.startedIssueActivity(
          source.label,
          controller.signal,
          true,
        ),
        source.tracker.issuesInWindow({
          label: source.label,
          completedIn: { sinceMs, untilMs },
          signal: controller.signal,
        }),
      ]),
      deadline,
    ]);
    return { value };
  } catch (error) {
    const failure = recognised(error);
    if (failure === null) throw error;
    return { failure, cause: error };
  } finally {
    clearTimeout(timer);
  }
}

class DeadlinePassed extends Error {}

function fresh(
  previous: EpicsReading | null | undefined,
  nowMs: number,
): boolean {
  if (previous === null || previous === undefined || !previous.complete)
    return false;
  const at = parseMs(previous.readAt);
  return at <= nowMs && nowMs - at < EPICS_REUSE_MS;
}

/** Whether `at` falls in `[sinceMs, untilMs)`. */
function inWindow(
  at: string | null,
  sinceMs: number,
  untilMs: number,
): boolean {
  if (at === null) return false;
  const ms = parseMs(at);
  return ms >= sinceMs && ms < untilMs;
}

/**
 * The closed class of a transport failure or the deadline; `null` for
 * anything else, which is a defect. The shared classifier (`failureOf`)
 * answers `invalid` for an error no transport classified; only an
 * `OutboundError` (this release's or another's) means a transport's own
 * `invalid`.
 */
function recognised(error: unknown): FailureClass | null {
  if (error instanceof DeadlinePassed) return "unreachable";
  const failure = failureOf(error);
  if (failure.code !== "invalid") return failure.code;
  const transport =
    error instanceof OutboundError ||
    (error instanceof Error && error.name === "OutboundError");
  return transport ? "invalid" : null;
}
