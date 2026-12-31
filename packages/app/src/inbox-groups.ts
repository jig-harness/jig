// Scope: the groups of the Inbox's list under each tab, in their order, and
// what a group says when it has nothing.
import { h } from "./dom.ts";
import { countText } from "./frame.ts";
import { icon, type IconName } from "./icons.ts";
import type { Entry } from "./inbox-card.ts";
import { isIn, placeOf } from "./inbox-kinds.ts";
import type { InboxTab } from "./routes.ts";

const UNCOVERED_QUESTIONS =
  "Not covered yet. Jig has sent no agent’s question to this page. Whoever runs the hub has to turn on agent questions first.";

const NOUNS: Readonly<Record<InboxTab, string>> = {
  all: "decision or task",
  decisions: "decision",
  tasks: "task",
};

type Group = {
  readonly title: string;
  readonly sign: IconName;
  readonly entries: readonly Entry[];
  /** Whether more may wait than is listed. */
  readonly partial?: boolean;
  /** Whether its number is known, also that it is none. */
  readonly counted?: boolean;
  /** What stands below the rows, or in their place. */
  readonly notes?: readonly HTMLElement[];
};

export interface Listed {
  readonly tab: InboxTab;
  /** What waits, in the order of the list. */
  readonly waiting: readonly Entry[];
  readonly outcomes: readonly Entry[];
  /** A source could not be read. */
  readonly degraded: boolean;
  /** The Hub's list is cut short. */
  readonly truncated: boolean;
  /** The Hub sends agents' questions. */
  readonly asks: boolean;
  /** From this device, and not confirmed yet. */
  readonly kept: boolean;
  /** Lines on work that has no item of its own. */
  readonly unasked: readonly HTMLElement[];
}

function emptyText({ tab, asks }: Listed): string {
  if (!asks && tab !== "tasks") return UNCOVERED_QUESTIONS;
  return `No ${NOUNS[tab]} is shown in this group.`;
}

function groupsOf(listed: Listed): Group[] {
  const { tab, waiting, outcomes, asks, kept, unasked } = listed;
  const partial = listed.degraded || listed.truncated;
  // Without agents' questions, and with a list cut short, none is not zero.
  const isComplete = !partial && (asks || tab === "tasks");
  const isPull = ({ item }: Entry) => placeOf(item) === "pull";
  const here = waiting.filter(({ item }) => isIn(tab, item));
  const own = here.filter((entry) => !isPull(entry));
  const pulls = here.filter(isPull);
  const settled = outcomes.filter(({ item }) => isIn(tab, item));
  const says = own.length
    ? !asks && tab !== "tasks" && UNCOVERED_QUESTIONS
    : emptyText(listed);
  return [
    {
      title: "Waits for you",
      sign: "question",
      entries: own,
      partial,
      counted: !kept && (own.length > 0 || isComplete),
      notes: [...(says ? [h("p", "muted inbox-says", says)] : []), ...unasked],
    },
    ...(pulls.length
      ? [
          {
            title: "Pull requests",
            sign: "merge",
            entries: pulls,
            partial,
            counted: !kept,
          } as const,
        ]
      : []),
    ...(settled.length || tab === "all"
      ? [
          {
            title: "Recent outcomes",
            sign: "clock",
            entries: settled,
            notes: settled.length
              ? []
              : [
                  h(
                    "p",
                    "muted inbox-says",
                    "What you answer or settle on this page appears here.",
                  ),
                ],
          } as const,
        ]
      : []),
  ];
}

export const groupSections = (
  listed: Listed,
  rowOf: (entry: Entry) => HTMLElement,
): HTMLElement[] =>
  groupsOf(listed).map(
    ({ title, sign, entries, partial, counted = true, notes = [] }) =>
      h(
        "section",
        "",
        h(
          "h2",
          "eyebrow inbox-group",
          icon(sign, 15),
          counted ? `${title} · ${countText(entries.length, partial)}` : title,
        ),
        entries.length > 0 && h("ul", "inbox-rows", ...entries.map(rowOf)),
        ...notes,
      ),
  );
