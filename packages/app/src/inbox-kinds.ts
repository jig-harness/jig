// Scope: under which tab of the Inbox an item stands, and how many wait under
// each. The menu counts by the same list.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { type Kind, kindOf } from "./inbox-words.ts";
import type { LiveState } from "./live-viewer.ts";
import type { InboxTab } from "./routes.ts";

/** A decision is settled on its card. A task is an act only a person can do,
 * elsewhere. A pull request is merged or reviewed. */
export type Place = "decision" | "task" | "pull";

export const PLACES: Readonly<Record<Kind, Place>> = {
  question: "decision",
  publication: "decision",
  refused: "decision",
  hold: "decision",
  "hold-result": "decision",
  round: "decision",
  followup: "decision",
  exhausted: "decision",
  "unknown-write": "decision",
  "unknown-merge": "decision",
  "unknown-launch": "task",
  "base-red": "task",
  away: "task",
  "away-write": "task",
  "followup-manual": "task",
  "merge-ready": "pull",
  "changes-requested": "pull",
  approval: "pull",
  "merge-decision": "pull",
  "review-asked": "pull",
};

export function placeOf(item: ViewerInboxItem): Place {
  const kind = kindOf(item);
  return kind === undefined ? "decision" : PLACES[kind];
}

const HOLDS = { decisions: "decision", tasks: "task", merges: "pull" } as const;

export const isIn = (tab: InboxTab, item: ViewerInboxItem): boolean =>
  tab === "all" || placeOf(item) === HOLDS[tab];

/** Whether the rows shown are the first of a list that is still being read. A
 * list from before stays whole until the next one is. */
export const isLoading = ({
  progress,
  confirmedAtMs,
  kept,
}: Pick<LiveState, "progress" | "confirmedAtMs" | "kept">): boolean =>
  progress !== undefined && confirmedAtMs === undefined && !kept;

/** Whether more may wait than the Hub could say, or has said so far. */
export const isPartial = (
  state: Pick<LiveState, "view" | "progress" | "confirmedAtMs" | "kept">,
): boolean =>
  isLoading(state) || Boolean(state.view?.health.degradedSources.length);

export type TabCounts = Readonly<Record<InboxTab, number>>;

/** `questions` and `handed` are how many questions and tasks
 * from topics wait for this person. */
export function countWaiting(
  items: readonly ViewerInboxItem[],
  questions = 0,
  handed = 0,
): TabCounts {
  const held = (tab: InboxTab) => items.filter((item) => isIn(tab, item));
  return {
    all: items.length + questions + handed,
    decisions: held("decisions").length + questions,
    tasks: held("tasks").length + handed,
    merges: held("merges").length,
  };
}
