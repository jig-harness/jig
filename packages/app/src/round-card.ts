// Scope: the Inbox card of a pull request whose repair rounds stopped: why they
// stopped, in words, and what a person can ask for there.
import type { ViewerInboxItem } from "@jig/protocol/contract";

/** What a request for one more round names. The Hub sends it as the item's
 * occurrence only while one more round could start. */
export const oneMoreRoundOf = ({
  occurrenceId,
}: ViewerInboxItem): string | undefined =>
  occurrenceId?.startsWith("one-more-round:") ? occurrenceId : undefined;

/** Why the rounds stopped, by how the item's summary begins. A read that lacks
 * evidence can follow a limit, and the summary does not say so: those words
 * claim nothing about earlier repairs. */
const UNREAD_IN_TIME = "Jig did not get enough evidence in time";

const STOPPED: readonly (readonly [string, string])[] = [
  [
    "Two repair rounds made no progress",
    "The repair rounds stopped because two in a row left the commit as it was.",
  ],
  [
    "Repair limit reached",
    "The repair rounds stopped because this pull request used all the rounds it gets.",
  ],
  [
    "Machines find it held or closed",
    "The repair rounds stopped because machines keep finding this pull request held or closed on GitHub, but Jig does not.",
  ],
  [
    "The checks did not finish in time",
    "The repair rounds stopped because the checks of this commit did not finish in time.",
  ],
  [
    "The reviewer did not report in time",
    "The repair rounds stopped because the reviewer of this commit did not report in time.",
  ],
  [
    UNREAD_IN_TIME,
    "Jig could not read enough of this pull request from GitHub in time, so it cannot tell whether a repair is needed until it reads the pull request again.",
  ],
  [
    "Every machine needs an update",
    "Jig starts no repair because every machine needs an update first; whoever runs one has to install it.",
  ],
  [
    "No runner allowed by dispatch.allowed_providers",
    "No runner allowed by dispatch.allowed_providers serves this work; a machine has to offer one, or a person can edit .config/jig.yaml.",
  ],
  [
    "Jig could not use base-branch settings",
    "Jig could not read or use the repository’s settings on the base branch; a person can check .config/jig.yaml.",
  ],
  [
    "No machine took the repair round that is due",
    "No machine has taken the repair round that is due; whoever runs the machines has to free or connect one for it.",
  ],
];
const NO_REASON = "The repair rounds stopped, and Jig recorded no reason.";

/** Since when Jig could not read enough, where that is the reason. */
const UNREAD =
  /^Jig could not read enough of it from GitHub since (\d{4}-\d\d-\d\d)T(\d\d:\d\d)[\d:.]*Z/;
const unreadSince = ({ summary }: ViewerInboxItem): string | undefined => {
  const [, day, minute] = UNREAD.exec(summary) ?? [];
  return day && `${day} ${minute} UTC`;
};

/** Whether Jig could not read enough of this pull request, with or without a time. */
export const isUnread = (item: ViewerInboxItem): boolean =>
  unreadSince(item) !== undefined || item.summary.startsWith(UNREAD_IN_TIME);

export function roundsStopped(item: ViewerInboxItem): string {
  const since = unreadSince(item);
  if (since)
    return `Jig could not read enough of this pull request from GitHub since ${since}, so it cannot tell whether a repair is needed until it reads the pull request again.`;
  return (
    STOPPED.find(([start]) => item.summary.startsWith(start))?.[1] ?? NO_REASON
  );
}

export const STOP_NEXT =
  "Stopping ends the rounds until a person releases the stop in Work.";

export const roundNext = (item: ViewerInboxItem): string =>
  oneMoreRoundOf(item)
    ? `Open the pull request on GitHub, push a new commit, or ask Jig to read the pull request from GitHub again and, if this commit still needs a repair, offer exactly one more round. ${STOP_NEXT}`
    : "Jig cannot start another round as things stand. Open the pull request on GitHub, push a new commit, or stop the rounds until a person releases the stop in Work.";

/** The two presses of this card, in the words of `HubActions`. */
export const ROUND_PRESSES = {
  retry: {
    open: "One more round",
    ask: "Ask Jig for exactly one more repair round for this commit? It reads the pull request from GitHub first, and starts no round if nothing needs a repair.",
    send: "Ask for one round",
    status: "One more round",
  },
  stop: {
    open: "Stop here",
    ask: "Stop the rounds? Jig starts no more work on this pull request and does not merge it until a person releases the stop in Work.",
    send: "Stop the rounds",
    status: "Stop the rounds",
  },
} as const;

/** Refusal words when asking for one more round on this card. */
export const ROUND_RETRY_REFUSALS: Readonly<Record<string, string>> = {
  "work-stopped":
    "A hold or stop blocks another round. In Work, use Release a hold or stop, or release a related or wider control at its source (or ask whoever runs Jig). If a label holds the issue, remove it in the tracker, or ask the repository administrator to fix an invalid hold-label policy. Only a person can release a stop. Then choose Evaluate again or ask for one more round from Inbox.",
  "budget-exhausted":
    "Jig gives no further round now: one is open or running already, or the pull request has moved on. Look at it again in Work.",
};
