// Scope: the groups of the Inbox's list under each tab, in their order, and
// what a group says when it has nothing.
import { h, link } from "./dom.ts";
import { countText } from "./frame.ts";
import { icon, type IconName } from "./icons.ts";
import type { Entry } from "./inbox-card.ts";
import { isIn, placeOf } from "./inbox-kinds.ts";
import { inboxHref, type InboxTab } from "./routes.ts";

const UNCOVERED_QUESTIONS =
  "Not covered yet. Jig has sent no agent’s question to this page. Whoever runs the hub has to turn on agent questions first.";

const NOUNS: Readonly<Record<InboxTab, string>> = {
  all: "decision or task",
  decisions: "decision",
  tasks: "task",
  merges: "pull request",
};

/** The most pull requests that All shows, so a busy day buries no question. */
const PULLS_ON_ALL = 3;

function toMerges(count: string): HTMLElement {
  const all = link(`See all ${count} in Merges`, inboxHref("merges"));
  all.dataset.focus = "all-merges";
  return h("p", "inbox-unasked", all);
}

type Group = {
  readonly title: string;
  readonly sign: IconName;
  readonly entries: readonly Entry[];
  /** How many there are, where not all are listed. */
  readonly total?: number;
  /** The rows of questions and tasks from topics, which stand first. */
  readonly questions?: readonly HTMLElement[];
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
  /** The rows of the questions from topics: those that wait,
   * those that this person put aside, and the settled. */
  readonly topics?:
    | {
        readonly waiting: readonly HTMLElement[];
        readonly aside: readonly HTMLElement[];
        readonly settled: readonly HTMLElement[];
        /** More wait than are read yet. */
        readonly more: boolean;
        /** What this person put aside can't be told from the rest. */
        readonly asideUnknown: boolean;
        /** The Hub gave its list, so questions from topics are covered. */
        readonly served: boolean;
        /** The last read failed, so these may be old or not all. */
        readonly unread: boolean;
      }
    | undefined;
  /** The rows of the tasks from topics. */
  readonly tasks?:
    | {
        readonly waiting: readonly HTMLElement[];
        /** On a phone, those that a phone is not enough for. */
        readonly computer: readonly HTMLElement[];
        readonly settled: readonly HTMLElement[];
        /** The last read failed, so these may be old or not all. */
        readonly unread: boolean;
      }
    | undefined;
  /** From this device, and not confirmed yet. */
  readonly kept: boolean;
  /** Lines on work that has no item of its own. */
  readonly unasked: readonly HTMLElement[];
}

const ASIDE_UNKNOWN =
  "Jig cannot read which questions you put aside, so all of them stand here.";

const UNCOVERED_WORK =
  "No agent’s question from a topic waits for you. Not covered yet: questions about dispatched work.";
const unreadWords = (what: string) =>
  `Jig could not read ${what} just now, so this list may be old or miss some. This page tries again by itself.`;

/** What of the topics could not be read, if anything. */
function unreadNotes({ topics, tasks }: Listed): HTMLElement[] {
  const failed = [
    ...(topics?.unread ? ["the agents’ questions"] : []),
    ...(tasks?.unread ? ["your tasks"] : []),
  ];
  return failed.length
    ? [h("p", "muted inbox-says", unreadWords(failed.join(" and ")))]
    : [];
}

function emptyText({ tab, asks, topics, tasks }: Listed): string {
  // Nobody knows then whether the Hub has some.
  if (topics?.unread || tasks?.unread) return "";
  if (!asks && tab !== "tasks")
    return topics?.served ? UNCOVERED_WORK : UNCOVERED_QUESTIONS;
  return `No ${NOUNS[tab]} is shown in this group.`;
}

/** What came to its end. *All* keeps the place also while nothing is there. */
function outcomeGroups(
  tab: InboxTab,
  entries: readonly Entry[],
  questions: readonly HTMLElement[],
): Group[] {
  const isEmpty = entries.length + questions.length === 0;
  if (isEmpty && tab !== "all") return [];
  const says = "What you answer or settle on this page appears here.";
  return [
    {
      title: "Recent outcomes",
      sign: "clock",
      entries,
      questions,
      notes: isEmpty ? [h("p", "muted inbox-says", says)] : [],
    },
  ];
}

const isCutShort = ({ degraded, truncated }: Listed) => degraded || truncated;

/** What waits for this person, but for pull requests. */
function waitsGroup(listed: Listed, entries: readonly Entry[]): Group {
  const { tab, asks, kept, unasked, topics, tasks } = listed;
  const questions = [...(topics?.waiting ?? []), ...(tasks?.waiting ?? [])];
  const hasRows = entries.length + questions.length > 0;
  const unread = unreadNotes(listed);
  const partial = isCutShort(listed) || unread.length > 0;
  const covered = asks || tab === "tasks";
  const says = hasRows && covered ? "" : emptyText(listed);
  return {
    title: "Waits for you",
    sign: "question",
    entries,
    questions,
    partial: partial || topics?.more === true,
    // Without agents' questions, and with a list cut short, none is not zero.
    counted: !kept && (hasRows || (!partial && covered)),
    notes: [
      ...(says ? [h("p", "muted inbox-says", says)] : []),
      ...(hasRows ? [] : unread),
      ...(topics?.asideUnknown
        ? [h("p", "muted inbox-says", ASIDE_UNKNOWN)]
        : []),
      ...unasked,
    ],
  };
}

/** Says below everything what could not be read, where it moves no row that
 * somebody is about to press. */
function withUnread(groups: Group[], unread: HTMLElement[]): Group[] {
  const last = groups.at(-1);
  return last
    ? [
        ...groups.slice(0, -1),
        { ...last, notes: [...(last.notes ?? []), ...unread] },
      ]
    : groups;
}

function groupsOf(listed: Listed): Group[] {
  const { tab, waiting, outcomes, kept, topics, tasks } = listed;
  const { computer = [], settled: done = [] } = tasks ?? {};
  const partial = isCutShort(listed);
  const { aside = [], settled: answered = [] } = topics ?? {};
  const isPull = ({ item }: Entry) => placeOf(item) === "pull";
  const here = waiting.filter(({ item }) => isIn(tab, item));
  const own = here.filter((entry) => !isPull(entry));
  const pulls = here.filter(isPull);
  const settled = outcomes.filter(({ item }) => isIn(tab, item));
  const groups: Group[] = [
    waitsGroup(listed, own),
    ...(computer.length
      ? [
          {
            title: "Needs a computer",
            sign: "system",
            entries: [],
            questions: computer,
          } as const,
        ]
      : []),
    ...(pulls.length
      ? [
          {
            title: "Pull requests",
            sign: "merge",
            entries: pulls.slice(0, PULLS_ON_ALL),
            total: pulls.length,
            partial,
            counted: !kept,
            notes:
              pulls.length > PULLS_ON_ALL
                ? [toMerges(countText(pulls.length, partial))]
                : [],
          } as const,
        ]
      : []),
    ...(aside.length
      ? [
          {
            title: "Put aside by you",
            sign: "paused",
            entries: [],
            questions: aside,
          } as const,
        ]
      : []),
    ...outcomeGroups(tab, settled, [...answered, ...done]),
  ];
  const fromTopics =
    (topics?.waiting.length ?? 0) + (tasks?.waiting.length ?? 0);
  const unread = unreadNotes(listed);
  return unread.length && own.length + fromTopics > 0
    ? withUnread(groups, unread)
    : groups;
}

export const groupSections = (
  listed: Listed,
  rowOf: (entry: Entry) => HTMLElement,
): HTMLElement[] =>
  groupsOf(listed).map(
    ({
      title,
      sign,
      entries,
      total = entries.length,
      questions = [],
      partial,
      counted = true,
      notes = [],
    }) => {
      const rows = [...questions, ...entries.map(rowOf)];
      return h(
        "section",
        "",
        h(
          "h2",
          "eyebrow inbox-group",
          icon(sign, 15),
          counted
            ? `${title} · ${countText(total + questions.length, partial)}`
            : title,
        ),
        rows.length > 0 && h("ul", "inbox-rows", ...rows),
        ...notes,
      );
    },
  );
