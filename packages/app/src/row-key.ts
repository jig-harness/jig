// Scope: which rows stand for the same record. The items about one pull request
// take turns: the Hub's own, and the one that the page draws from its row.

/** The pull request that the ID of its Inbox item names. */
export const pullIn = (inboxId: string): string | undefined =>
  /^(?:merge-ready|merge-ready-row|pull-review|review-asked):(pull:[^:]+:[^:]+:\d+)(?::|$)/.exec(
    inboxId,
  )?.[1];

export const isSameRow = (one: string, other: string): boolean =>
  one === other || (pullIn(one) ?? one) === (pullIn(other) ?? other);
