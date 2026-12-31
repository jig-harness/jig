// Scope: the order of what waits in the Inbox, and which row and which entry an
// address means where several items tell of one pull request.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { type Entry, inboxRank } from "./inbox-card.ts";
import { placeOf } from "./inbox-kinds.ts";
import { isFromRow } from "./inbox-words.ts";
import { pullIn } from "./row-key.ts";

function byUrgency(a: ViewerInboxItem, b: ViewerInboxItem): number {
  return (
    inboxRank(a) - inboxRank(b) ||
    a.createdAtMs - b.createdAtMs ||
    (a.inboxId < b.inboxId ? -1 : a.inboxId > b.inboxId ? 1 : 0)
  );
}

function byTime(a: ViewerInboxItem, b: ViewerInboxItem): number {
  return (
    a.createdAtMs - b.createdAtMs ||
    (a.inboxId < b.inboxId ? -1 : a.inboxId > b.inboxId ? 1 : 0)
  );
}

/** The older pull request first, whichever item tells of it: the Hub's and the
 * one drawn from the row have different times. */
function byNumber(a: ViewerInboxItem, b: ViewerInboxItem): number {
  return (
    inboxRank(a) - inboxRank(b) ||
    a.workId.localeCompare(b.workId, "en", { numeric: true })
  );
}

/** What waits, in the order in which to take it: questions, tasks, and then
 * pull requests. While the page is open, a new pull request stands after those
 * already shown. */
export class InboxOrder {
  #pulls: readonly string[] = [];

  of(open: readonly Entry[]): Entry[] {
    const isDecision = ({ item }: Entry) => item.category === "needs-decision";
    const isPull = ({ item }: Entry) => placeOf(item) === "pull";
    const questions = open
      .filter(isDecision)
      .sort((a, b) => byTime(a.item, b.item));
    const tasks = open
      .filter((entry) => !isDecision(entry) && !isPull(entry))
      .sort((a, b) => byUrgency(a.item, b.item));
    return [...questions, ...tasks, ...this.#keep(open.filter(isPull))];
  }

  #keep(pulls: readonly Entry[]): Entry[] {
    const placeIn = ({ item }: Entry) => {
      const place = this.#pulls.indexOf(item.workId);
      return place < 0 ? this.#pulls.length : place;
    };
    const kept = pulls.toSorted(
      (a, b) => placeIn(a) - placeIn(b) || byNumber(a.item, b.item),
    );
    this.#pulls = kept.map(({ item }) => item.workId);
    return kept;
  }
}

/** The one waiting row of a pull request. */
export const pullOf = (
  workId: string | undefined,
  waiting: readonly Entry[],
): Entry | undefined =>
  waiting.find(
    ({ item }) => placeOf(item) === "pull" && item.workId === workId,
  );

/** The row that is marked as open: the one of the card, or the one row of its
 * pull request. */
export function rowOf(
  shown: string | undefined,
  card: Entry | undefined,
  waiting: readonly Entry[],
): string | undefined {
  if (!card || placeOf(card.item) !== "pull" || card.stage === "Recorded")
    return shown;
  return pullOf(card.item.workId, waiting)?.item.inboxId ?? shown;
}

/** The entry for the pull request that an address names, where another item
 * tells of it now: this page draws one from the row until the Hub sends its
 * own, and after that one left. Two items of the Hub stand for two commits,
 * and neither opens in place of the other. */
export function nowFor(
  inboxId: string,
  waiting: readonly Entry[],
): Entry | undefined {
  const workId = pullIn(inboxId);
  return workId === undefined
    ? undefined
    : waiting.find(
        ({ item }) =>
          item.workId === workId &&
          placeOf(item) === "pull" &&
          (isFromRow(inboxId) || isFromRow(item.inboxId)),
      );
}
