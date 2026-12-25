// Scope: what a row says of a retry that a person asked for, while no attempt
// has used it: that it waits its turn, or what came first.
import type { Overtaken } from "../../storage/asked-retries.ts";
import type { WorkItem } from "../../storage/index.ts";
import { time } from "./attempt-facts.ts";

const OVERTAKEN: Record<Overtaken, string> = {
  closed: "the issue was closed first",
  "pull-open": "an open pull request already closes the issue",
  published: "a pull request for the issue came first",
};

export function askedRetryText(work: WorkItem): string[] {
  const { askedRetry, order, settled, controls, offeredUntilMs } = work;
  if (!askedRetry) return [];
  const { askedAtMs, waitingSinceMs, overtaken } = askedRetry;
  const asked = `The retry asked for at ${time(askedAtMs)}`;
  const isPull = work.item.kind === "pull";
  // Only the earlier line can have followed the merge up without an attempt.
  if (isPull && settled?.followup === "done")
    return [`${asked} was overtaken: the follow-up is done.`];
  if (overtaken) return [`${asked} was overtaken: ${OVERTAKEN[overtaken]}.`];
  if (offeredUntilMs !== undefined || controls.length) return [];
  if (isPull && settled?.followup !== "due") return [];
  return waitingSinceMs !== undefined && (isPull || order?.waitingStage)
    ? [
        `${asked} waits for a machine that can take it, ahead of automatic work.`,
      ]
    : [`${asked} is queued.`];
}
