/** The pull request timeline, the server's record of its label transitions. */
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import { ghCall } from "../../../../../../plugin/shared/drive/proc.ts";

/**
 * Every timeline event, preserving why the forge or its response could not
 * be read: `unreadable` when the forge could not be reached; `malformed` when
 * it answered with something that is not a timeline. Read fresh
 * (`paged-read.ts`): the hold-label transitions it gives guard a label
 * change, a re-run, a reset and an announcement.
 */
export async function readTimeline(
  pr: string,
  options: { timeoutSec?: number } = {},
): Promise<Outcome<unknown[], "unreadable" | "malformed">> {
  const result = await ghCall(
    [
      "api",
      "--paginate",
      "--slurp",
      `repos/{owner}/{repo}/issues/${pr}/timeline?per_page=100`,
    ],
    options.timeoutSec === undefined ? {} : { timeoutSec: options.timeoutSec },
  );
  if (result.code !== 0)
    return failed(
      "unreadable",
      `PR #${pr} timeline: gh api exited ${result.code}: ${(result.stderrTail || result.stderr).trim().slice(-500)}`,
    );
  const decoded = attempt(
    "malformed",
    `PR #${pr} timeline JSON could not be decoded`,
    (): unknown => JSON.parse(result.stdout),
  );
  if (!decoded.ok) return decoded;
  return Array.isArray(decoded.value)
    ? ok(decoded.value.flat())
    : failed("malformed", `PR #${pr} timeline response is not a list of pages`);
}

/** Every event on the PR's timeline, or `null` when it cannot be read. */
export async function timelineEvents(pr: string): Promise<unknown[] | null> {
  const result = await readTimeline(pr);
  return result.ok ? result.value : null;
}
