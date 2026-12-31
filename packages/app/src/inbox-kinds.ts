// Scope: under which tab of the Inbox an item stands, and how many wait under
// each. The menu counts by the same list.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { type Kind, kindOf } from "./inbox-words.ts";
import type { LiveState } from "./live-viewer.ts";
import type { PersonalWrites } from "./personal-write.ts";
import type { InboxTab } from "./routes.ts";
import type { SentAnswers } from "./sent-answers.ts";

/** A decision is settled on its card. A task is an act only a person can do,
 * elsewhere. Pull requests stand under All alone until Merge is a tab. */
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
};

export function placeOf(item: ViewerInboxItem): Place {
  const kind = kindOf(item);
  return kind === undefined ? "decision" : PLACES[kind];
}

const HOLDS = { decisions: "decision", tasks: "task" } as const;

export const isIn = (tab: InboxTab, item: ViewerInboxItem): boolean =>
  tab === "all" || placeOf(item) === HOLDS[tab];

/** What the Hub confirmed as waiting, without what this page has settled. */
export const waitingItems = (
  { kept, view }: LiveState,
  writes: PersonalWrites,
  answers: SentAnswers | undefined,
): readonly ViewerInboxItem[] =>
  kept
    ? []
    : [...(view?.inbox.values() ?? [])].filter(
        (item) => !writes.answered(item) && !answers?.settled(item),
      );

/** Whether more may wait than the Hub could say. */
export const isPartial = (view: LiveState["view"]): boolean =>
  Boolean(view?.health.degradedSources.length);

export type TabCounts = Readonly<Record<InboxTab, number>>;

/** `questions` is how many questions from topics wait for this person. */
export function countWaiting(
  items: readonly ViewerInboxItem[],
  questions = 0,
): TabCounts {
  const held = (tab: InboxTab) => items.filter((item) => isIn(tab, item));
  return {
    all: items.length + questions,
    decisions: held("decisions").length + questions,
    tasks: held("tasks").length,
  };
}
