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
  const asked = `The retry asked for at ${time(askedRetry.askedAtMs)}`;
  // Only the earlier line can have followed the merge up without an attempt.
  if (settled?.followup === "done" && work.item.kind === "pull")
    return [`${asked} was overtaken: the follow-up is done.`];
  if (askedRetry.overtaken)
    return [`${asked} was overtaken: ${OVERTAKEN[askedRetry.overtaken]}.`];
  const isNext = order?.waitingStage || settled?.followup === "due";
  return isNext && offeredUntilMs === undefined && controls.length === 0
    ? [`${asked} waits for a free machine, ahead of automatic work.`]
    : [];
}
