// Scope: what the page of a topic says of its state, in the words of
// design/topics-and-decisions.md. A test holds them to it.
import type {
  SettledLine,
  TopicPage,
  TopicQuestionRecord,
  TopicRole,
  WaitingLine,
} from "@jig/protocol/topic-page";
import { dayWords, momentWords } from "./decision-words.ts";
import { revealProse } from "./prose.ts";

const DAY_MS = 86_400_000;

export const EMPTY =
  "Nothing stands here yet. The brief and the questions follow once an agent writes them.";
export const NOBODY_LEADS = "No agent leads this topic.";
export const ARCHIVED =
  "This topic is archived. It stays readable, and takes no question and no answer until its owner takes it back.";
export const LEFT_OUT =
  "Something was left out here. A newer Jig wrote an entry in this topic that this one does not know, so Jig takes no answer here until the newer one is back.";
export const LEFT_OUT_OPEN =
  "Something was left out here. A newer Jig wrote an entry in this topic that this one does not know. It changes nothing in what you see as open, so you can answer as usual.";
export const NO_TOPICS =
  "No topic is open to you yet. An agent creates one for work that goes on for days, or somebody shares theirs with you.";
export const NO_ARCHIVED = "No archived topic is open to you.";
export const UNPAGED = "The rest could not be loaded. Try again.";
export const OLD = "This may be old. Jig could not read it again just now.";
export const UNSERVED = "Jig does not have pages for topics yet.";

/** The Hub gives the exact time of what a person did, and only the day of what
 * somebody else did. */
export const whenWords = (atMs: number, now: number): string =>
  atMs % DAY_MS === 0 ? dayWords(atMs, now) : momentWords(atMs, now);

/** The same at the start of a line. */
export const datedWords = (atMs: number, now: number): string =>
  whenWords(atMs, now).replace(/^./, (first) => first.toUpperCase());

export const titleWords = (title: string | null): string =>
  title === null ? "Topic without a name" : revealProse(title);

const ROLES: Readonly<Record<TopicRole, string>> = {
  owner: "Topic · yours",
  "may-lead": "Topic · your agent may lead it",
  member: "Topic · shared with you",
};
export const roleWords = ({ role, state }: TopicPage): string =>
  `${state === "archived" ? "Archived t" : "T"}${ROLES[role].slice(1)}`;

/** Which agent leads, and when one last wrote here. */
export function leadWords(
  { lead, reportedAtMs, state }: TopicPage,
  now: number,
): string {
  const last =
    reportedAtMs === null
      ? "No agent has reported yet."
      : `The last report came ${whenWords(reportedAtMs, now)}.`;
  if (state === "archived") return last;
  if (!lead) return `${NOBODY_LEADS} ${last}`;
  const whose = lead.you
    ? "Your agent"
    : lead.name === null
      ? "Somebody’s agent"
      : `The agent of ${revealProse(lead.name)}`;
  return `${whose} leads, since ${whenWords(lead.sinceMs, now)}. ${last}`;
}

export const waitingWords = (count: number, archived = false): string =>
  archived
    ? `${count || "No"} open ${count === 1 ? "question" : "questions"}`
    : count === 0
      ? "Nothing waits"
      : count === 1
        ? "1 question waits"
        : `${count} questions wait`;

/** One word for a question that waits, as the Inbox has it. In an archived
 * topic nothing waits, and a protected question is one all the same. */
export function waitingStage(
  line: WaitingLine | undefined,
  archived = false,
): string | undefined {
  if (line?.policy === "protected") return "Protected";
  if (archived) return undefined;
  if (!line) return "Settled";
  if (line.waits) return "Waits";
  return line.stopped ? "Stops work" : "Open";
}

const ENDED: Readonly<Record<string, string>> = {
  withdrawn: "The agent withdrew it",
  replaced: "Another question took its place",
  expired: "It expired without an answer",
};
const HOW = {
  browser: "in Jig",
  chat: "in the chat",
  machine: "on a computer",
} as const satisfies Record<
  Exclude<NonNullable<TopicQuestionRecord["answer"]>["how"], "reported">,
  string
>;

const byWords = ({ you, name }: { you: boolean; name: string | null }) =>
  you ? "You" : name === null ? "Somebody" : revealProse(name);

/** What an agent reported as somebody's answer. `said` is the option. */
const reportLine = (
  { you, name }: { you: boolean; name: string | null },
  said: string,
  when: string,
) => {
  const whose = you
    ? "your answer"
    : `the answer of ${name === null ? "somebody" : revealProse(name)}`;
  return `The agent reported${said} ${when}, as ${whose}.`;
};

/** What was settled, by whom and when, in one line. */
export function settledWords(
  { answer, state }: SettledLine,
  now: number,
): string {
  const ended = ENDED[state];
  if (!answer) return `${ended ?? "Closed without an answer"}.`;
  const { option, atMs, reported } = answer;
  const said = option === null ? "" : ` “${revealProse(option)}”`;
  const when = whenWords(atMs, now);
  const line = reported
    ? reportLine(answer, said, when)
    : `${byWords(answer)} answered${said} ${when}.`;
  return ended ? `${line} ${ended} later.` : line;
}

/** The status line of one question. `chosen` is the name of its answer. */
export function recordWords(
  record: TopicQuestionRecord,
  chosen: string | undefined,
  now: number,
): string {
  const { answer, state, policy, archived, wording, newest } = record;
  const parts: string[] = [];
  if (answer) {
    const said = chosen === undefined ? "" : ` “${revealProse(chosen)}”`;
    const when = whenWords(answer.atMs, now);
    parts.push(
      answer.how === "reported"
        ? reportLine(answer, said, when)
        : `${byWords(answer)} answered${said} ${when}, ${HOW[answer.how]}.`,
    );
    if (newest > wording)
      parts.push(
        `These are the words of version ${wording}, which was answered. Version ${newest} came later.`,
      );
  } else if (state === "open" && !archived)
    parts.push(
      policy === "protected"
        ? "Waits. Jig takes no answer here."
        : "Waits for somebody else’s answer.",
    );
  if (ENDED[state]) parts.push(`${ENDED[state]}.`);
  else if (!answer && state !== "open") parts.push("This question is closed.");
  if (archived) parts.push(ARCHIVED);
  return parts.join(" ");
}
