/**
 * What `progress_review` controls, shown through the function that a tick
 * calls for its scheduled review. It runs inside the confined runner, beside
 * the code of one past revision (settings-probe.ts).
 *
 * Two ticks run over one repository with nothing in it, five hours apart. The
 * first says whether a review runs at all, and the second whether the interval
 * has passed: a review every six hours is not due again by then, and one every
 * 90 minutes is.
 */

const FIRST_MS = 1_767_225_600_000;
const FIRST_AT = "2026-01-01T00:00:00.000Z";
const LATER_MS = 5 * 3_600_000;

interface Report {
  path: string;
  progressReview?: { status: string; reason?: string };
}

type ReviewPrepared = (
  prepared: object[],
  machine: object,
  nowMs: number,
  clock: () => number,
) => Promise<boolean>;

/** What the schedule can decide. Any other end, such as a review that failed or a lock another holds, says nothing of the setting. */
const DECISIONS = new Set(["reviewed", "reused", "not-due"]);

/** Thrown for a tick that ended without a decision of the schedule. */
class NoDecision extends Error {}

/** Run both ticks under `settings`, with the review's records in `directory`. */
export async function observe(
  reviewPrepared: ReviewPrepared,
  settings: unknown,
  directory: string,
): Promise<string> {
  const tick = async (nowMs: number): Promise<string> => {
    const report: Report = { path: directory };
    const prepared = {
      report,
      slug: "example/app",
      stateRoot: directory,
      trackerComplete: true,
      read: { record: null, complete: true },
      snapshot: { items: [], readAt: FIRST_AT },
      epics: null,
    };
    const machine = { progressReview: settings };
    const ran = await reviewPrepared([prepared], machine, nowMs, () => nowMs);
    if (report.progressReview === undefined) {
      if (ran) throw new NoDecision("the review ran and left no status");
      return "no review";
    }
    const { status, reason } = report.progressReview;
    if (!DECISIONS.has(status))
      throw new NoDecision(
        `the review ended as ${status}: ${reason ?? "no reason given"}`,
      );
    return ran ? status : "no review";
  };
  const first = await tick(FIRST_MS);
  return `first tick: ${first}; 5h later: ${await tick(FIRST_MS + LATER_MS)}`;
}
