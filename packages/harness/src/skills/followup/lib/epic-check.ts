/**
 * Checks whether a candidate key from a pull request's `Part of <key>` line
 * names an epic in the configured tracker. Opens the tracker lazily once per
 * follow-up run under a bounded timeout; any failure degrades to `unchecked`
 * so `facts` keeps the key with a note rather than failing the whole read.
 */
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { trackerConfigFrom } from "../../../../../../plugin/shared/tracker/config.ts";
import type { Tracker } from "../../../../../../plugin/shared/tracker/port.ts";
import { openTracker } from "../../../shared/tracker/index.ts";
import type { EpicChecker, EpicStatus } from "./facts.ts";

const EPIC_CHECK_TIMEOUT_MS = 30_000;

function reasonOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== ""
    ? error.message
    : String(error);
}

/** Check one candidate epic key against an already-opened tracker. */
export async function checkEpicWithTracker(
  tracker: Pick<Tracker, "poolIssue">,
  key: string,
  signal?: AbortSignal,
): Promise<EpicStatus> {
  try {
    const issue = await tracker.poolIssue(key, signal);
    if (issue === null) return { status: "not-issue" };
    if (issue.isEpic) return { status: "epic" };
    if (issue.truncated.includes("labels"))
      return {
        status: "unchecked",
        reason: `labels for ${key} were truncated`,
      };
    return { status: "not-epic" };
  } catch (error) {
    swallow(error, `tracker could not check whether ${key} is an epic`);
    return { status: "unchecked", reason: reasonOf(error) };
  }
}

/**
 * An `EpicChecker` backed by the repository's configured tracker, opened
 * lazily on the first candidate key. `pullRequestRepository` supplies the
 * GitHub repository when `issue_tracker.github.repository` is unset and the
 * pull request URL names it.
 */
export function trackerEpicChecker(
  values: Record<string, unknown>,
  dir: string,
  pullRequestRepository?: string,
  timeoutMs = EPIC_CHECK_TIMEOUT_MS,
): EpicChecker {
  let opened:
    | { ok: true; tracker: Tracker; signal: AbortSignal }
    | { ok: false; reason: string }
    | undefined;
  const open = () => {
    if (opened !== undefined) return opened;
    try {
      const config = trackerConfigFrom(values);
      const effective =
        config.adapter === "github" &&
        config.github.repository === null &&
        pullRequestRepository !== undefined
          ? {
              ...config,
              github: { ...config.github, repository: pullRequestRepository },
            }
          : config;
      const signal = AbortSignal.timeout(timeoutMs);
      opened = {
        ok: true,
        tracker: openTracker(effective, dir, signal),
        signal,
      };
    } catch (error) {
      swallow(error, "tracker could not be opened to check Part of epics");
      opened = { ok: false, reason: reasonOf(error) };
    }
    return opened;
  };
  return async (key) => {
    const state = open();
    if (!state.ok) return { status: "unchecked", reason: state.reason };
    return checkEpicWithTracker(state.tracker, key, state.signal);
  };
}
