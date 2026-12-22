/**
 * A required check whose runs on the head are all completed skips. A
 * workflow that skips the required job on label events (which M13's
 * workflow conventions forbid: such a workflow mirrors the last real result
 * instead) leaves only skips on a head the hold never covered, and only a
 * skip after a release, since the release is a label event too. No event
 * will start a real run on that head, so the CI hold's precondition and the
 * final-CI wait would wait for nothing. These predicates name such a check
 * so the drive stops under `skipped-required-run` instead. A skip is never
 * read as a run that completed or passed, and a newer queued or running run
 * still waits.
 */

import type { ParkedDecision } from "../../../../../../plugin/shared/decisions/park.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import type { CheckRunLite } from "./ci-hold.ts";

/** The parked finding a required check with only skipped runs stops the drive under. */
export const SKIPPED_RUN_PARK_KEY = "skipped-required-run";

const JIG_REPOSITORY = "https://github.com/jig-harness/jig";
const LINT_DIR = "modules/M13-pipeline-economy/reference/workflow-conventions";

/**
 * Where a person reads about the lint that reports a workflow skipping a
 * required job on label events. A web address: the lint is in Jig's
 * repository, and neither the plugin nor a repository that uses it holds it.
 */
export const WORKFLOW_CONVENTION_LINT = `${JIG_REPOSITORY}/blob/main/${LINT_DIR}/README.md`;

/** How to get the lint and run it, from the root of the repository to check. */
export const WORKFLOW_CONVENTION_LINT_COMMAND = `jig_dir="$(mktemp -d)" && git clone --depth 1 ${JIG_REPOSITORY}.git "$jig_dir" && bun "$jig_dir/${LINT_DIR}/check-workflow-conventions.ts" --root .`;

/** A required check whose runs that count are all completed skips, and its newest skip. */
export interface SkippedOnlyCheck {
  check: string;
  /** The newest skipped run's check-run id. */
  runId: number;
  /** The check suite behind that run, when the forge names one. */
  suiteId: number | null;
}

/**
 * The runs that count after a hold release: newer than the check-run
 * `watermark` and started at (or, `strictAfter`, after) the release `after`.
 * A run not yet started is newer than the release.
 */
export interface ReleaseFloor {
  after: string;
  watermark: number;
  strictAfter: boolean;
}

const isCompletedSkip = (run: CheckRunLite): boolean =>
  run.status === "completed" && run.conclusion === "skipped";

export function afterRelease(run: CheckRunLite, floor: ReleaseFloor): boolean {
  if (run.id <= floor.watermark) return false;
  if (run.startedAt === null) return true;
  const started = parseMs(run.startedAt);
  const at = parseMs(floor.after);
  if (!Number.isFinite(started) || !Number.isFinite(at)) return false;
  return floor.strictAfter ? started > at : started >= at;
}

/**
 * The required checks (per pinned app) with at least one run on `head` that
 * counts, every one of them a completed skip: all runs before the hold is
 * first added (`floor` absent), only the runs after the release otherwise.
 * A check with no run that counts is not one of them (it may be missing or
 * not yet started), nor is one with a queued, running or concluded run that
 * is not a skip.
 */
export function skippedOnlyRequired(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  apps?: ReadonlyMap<string, readonly number[]>,
  floor?: ReleaseFloor,
): SkippedOnlyCheck[] {
  const found: SkippedOnlyCheck[] = [];
  for (const check of required) {
    const pins = apps?.get(check);
    for (const appId of pins === undefined || pins.length === 0
      ? [undefined]
      : pins) {
      const counted = runs
        .filter(
          (run) =>
            run.name === check &&
            run.headSha === head &&
            (appId === undefined || run.appId === appId) &&
            (floor === undefined || afterRelease(run, floor)),
        )
        .sort((a, b) => a.id - b.id);
      const newest = counted.at(-1);
      if (newest === undefined || !counted.every(isCompletedSkip)) continue;
      if (found.some((f) => f.check === check)) continue;
      found.push({ check, runId: newest.id, suiteId: newest.suiteId ?? null });
    }
  }
  return found;
}

/** One skipped check as the stop names it, with its run and the event behind it. */
export function describeSkipped(
  skipped: SkippedOnlyCheck,
  event: string | null,
): string {
  return `'${skipped.check}' (skipped check run ${skipped.runId}, event: ${event ?? "unknown"})`;
}

/** The parked decision for required checks whose runs on `head` are all skips. */
export function skippedRunDecision(
  head: string,
  named: readonly string[],
): ParkedDecision {
  const subject =
    named.length === 1
      ? `the required check ${named[0]}, whose only run`
      : `the required checks ${named.join(", ")}, whose only runs`;
  return {
    schema: "parked-decision/v1",
    class: "human-decision",
    call: {
      id: "a",
      question: `How should ${subject} on head ${head.slice(0, 12)} ${named.length === 1 ? "was a skip" : "were skips"}, get a run that counts?`,
      options: [
        {
          id: "mirror",
          name: "Mirror on label events",
          summary:
            "Change the workflow so a label event's run mirrors the last real result of the required job (M13's mirror run) instead of skipping it, then re-arm the drive.",
          pay: ["A workflow change before the drive goes on."],
        },
        {
          id: "manual",
          name: "Start a real run by hand",
          summary:
            "Start a real run of the workflow on the head, then re-arm the drive; it waits for the run's result.",
          pay: [
            "The label-event skip stays, so a later hold or release stops here again.",
          ],
        },
      ],
      recommended: "mirror",
      why: "A workflow that skips the required job on label events leaves only skips after every hold change, and no event starts a real run on an unchanged head.",
    },
    steps: [
      `From the root of a checkout of this repository, run the workflow-convention lint with \`${WORKFLOW_CONVENTION_LINT_COMMAND}\`; it reports a workflow that skips a required job on label events (${WORKFLOW_CONVENTION_LINT}).`,
      "Answer in a pull-request comment and re-arm the drive.",
    ],
    alreadyDone:
      "The drive found that every run of the required check that counts on this head completed as a skip, with no newer run queued or running, and named the newest skipped run and the event behind it where its workflow run reports one.",
  };
}
