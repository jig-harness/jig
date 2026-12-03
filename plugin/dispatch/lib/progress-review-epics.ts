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
 * reading younger than `EPICS_REUSE_MS` is reused without sending. Any
 * failure marks the reading partial, with its failure class, so no
 * epics-in-flight finding comes from it.
 */
import { swallow } from "../../shared/errors.ts";
import {
  FAILURE_CLASSES,
  type FailureClass,
} from "../../shared/outbound/failure.ts";
import { parseTrackerLabels } from "../../shared/tracker-labels.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { EpicsReading } from "./progress-review-digest.ts";

/** How long the whole epics reading may take. */
export const EPICS_DEADLINE_MS = 30_000;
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
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DeadlinePassed());
    }, deadlineMs);
  });
  const sinceMs = nowMs - EPICS_WINDOW_MS;
  try {
    const [started, closed] = await Promise.race([
      Promise.all([
        source.tracker.startedIssueActivity(source.label, controller.signal),
        source.tracker.issuesInWindow({
          label: source.label,
          completedIn: { sinceMs, untilMs: nowMs },
        }),
      ]),
      deadline,
    ]);
    return {
      reading: {
        inProgress: started.map((e) => e.epic).sort(),
        closed28: closed
          .filter((f) => inWindow(f.completedAt, sinceMs, nowMs))
          .map((f) => f.id)
          .sort(),
        readAt: isoFromMs(nowMs),
        complete: true,
      },
      reused: false,
      failure: null,
    };
  } catch (error) {
    return {
      reading: {
        inProgress: [],
        closed28: [],
        readAt: isoFromMs(nowMs),
        complete: false,
        failure: failureClassOf(error),
      },
      reused: false,
      failure: failureClassOf(error),
    };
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

/** The closed class a failed read falls in: the transport's own, else `unreachable` for a deadline, else `server-fault`. */
function failureClassOf(error: unknown): FailureClass {
  if (error instanceof DeadlinePassed) return "unreachable";
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  return (FAILURE_CLASSES as readonly unknown[]).includes(code)
    ? (code as FailureClass)
    : "server-fault";
}
