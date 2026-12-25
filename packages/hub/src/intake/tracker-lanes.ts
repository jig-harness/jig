// Scope: which share of a tracker's hourly allowance pays for a read. A poll and
// a delivery have shares of their own, and fall back to what background reads
// leave, so a long listing cannot use up the hour before them.
import type { GovernedSource, ReadOutcome, SourceReader } from "./read.ts";

export interface TrackerLaneOptions<Page> extends GovernedSource<Page> {
  /** Pays for due issue reads when the hour has a share for deliveries. */
  readonly deliveryBudgetKey?: string;
  /** Allows foreground polling to continue when background reads use their share. */
  readonly pollingBudgetKey?: string;
}

type Priority = Parameters<SourceReader["read"]>[2];

export function trackerLanes<Page>(options: TrackerLaneOptions<Page>) {
  type Source = GovernedSource<Page>;
  type Read<Value> = (source: Source) => Promise<ReadOutcome<Value>>;
  const background = {
    ...options,
    budgetKey: options.backgroundBudgetKey ?? options.budgetKey,
  };
  const urgent = { ...options, priority: true };
  /** Before an offer. One issue that the tracker cannot show is no outage. */
  const offer = { ...urgent, isolated: true };
  const priorityBackground = { ...background, priority: true };
  const polling = {
    ...priorityBackground,
    budgetKey: options.pollingBudgetKey ?? background.budgetKey,
  };
  const delivery = { ...urgent, budgetKey: options.deliveryBudgetKey };

  async function orBackground<Value>(source: Source, read: Read<Value>) {
    const answer = await read(source);
    return !answer.ok && answer.failure.code === "budget-exhausted"
      ? await read(priorityBackground)
      : answer;
  }

  const pollFrom = <Value>(read: Read<Value>) =>
    options.pollingBudgetKey === undefined
      ? read(polling)
      : orBackground(polling, read);

  return {
    background,
    pollFrom,
    /** Read one issue with the share that its priority may use. */
    async readFrom<Value>(priority: Priority, read: Read<Value>) {
      if (priority === "poll") return await pollFrom(read);
      if (priority === "offer") return await read(offer);
      if (priority === "repair") return await orBackground(delivery, read);
      return await read(priority === "pickup" ? urgent : background);
    },
  };
}
