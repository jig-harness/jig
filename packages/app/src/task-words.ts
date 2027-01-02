// Scope: what the card of a task says of its state. *Done* is the person's
// word, and no sentence here claims more than that.
import type { TaskCard } from "@jig/protocol/task-calls";
import {
  ABSENT,
  dayWords,
  momentWords,
  NEWER,
  UNREAD,
  WAITING,
} from "./decision-words.ts";
import {
  isBehind,
  isRepeat,
  isReworded,
  type Said,
  type TaskAct,
  type TaskDraft,
} from "./topic-tasks.ts";

/** What each press sends, and how a sentence about it begins. */
const SENT: Readonly<Record<TaskAct, readonly [what: string, begins: string]>> =
  {
    done: ["“Done”", "Your “Done” was"],
    words: ["words", "Your words were"],
  };

const REFUSED: Readonly<Record<string, string>> = {
  offline: "No connection to Jig.",
  "csrf-failed": "Your sign-in ended.",
  unauthorized: "Your sign-in ended.",
  "not-found": ABSENT,
  "outside-scope": "Your access does not allow this here.",
  "already-consumed": "This task is done already.",
  "stale-revision": "This task has changed.",
  // Withdrawn, or its words were erased: the card says which.
  "attempt-closed": "This task takes nothing more.",
  "exclusivity-held": "This task waits for something else first.",
  "work-stopped": NEWER,
  "invalid-request":
    "Jig does not take these words. They look like a secret, or hold a character that cannot be shown. Never paste a secret here: put it where the step says.",
  "rate-limited": "You sent very much in the last hour. Try again later.",
  "hub-busy": "Jig is busy. Send it again in a moment.",
  "recovery-paused": "Jig is paused.",
};

/** The same once Jig was read again: it is not so any more, or the card says it. */
const WAS: Readonly<Record<string, string>> = {
  offline: "There was no connection to Jig.",
  "hub-busy": "Jig was busy. Send it again.",
  "recovery-paused": "Jig was paused.",
  "exclusivity-held": "The task waited for something else then.",
};

const OLD = "Jig could not be read again just now, so this may be old.";
const RECORDED = "Your words are recorded for the agent.";
const RECEIVED = "Received by the agent.";
const NOT_RECEIVED = "The agent has not received it yet.";

/** "Done, on your word", and no more: Jig looked at nothing. */
function doneWords(done: NonNullable<TaskCard["done"]>, now: number): string {
  const { you, name, atMs, received } = done;
  const whose = you
    ? `on your word, ${momentWords(atMs, now)}`
    : `on the word of ${name ?? "somebody"}, ${dayWords(atMs, now)}`;
  return `Done, ${whose}. ${received ? RECEIVED : NOT_RECEIVED}`;
}

function openWords({ dueAtMs, stopped, done, words }: TaskCard, now: number) {
  // The card lists what stands still, where the agent named it.
  const says = stopped && !words?.holdsUp?.length;
  const due =
    dueAtMs === null
      ? ""
      : ` It ${dueAtMs < now ? "was" : "is"} due ${momentWords(dueAtMs, now)}.`;
  const begins = done?.reopened
    ? `Open again since ${done.you ? momentWords(done.reopened.atMs, now) : dayWords(done.reopened.atMs, now)}.`
    : "Waits for you.";
  return `${begins}${says ? " Work stands still until then." : ""}${due}`;
}

const ENDED: Readonly<Record<string, string>> = {
  withdrawn: "The agent withdrew this task. Nothing is left to do.",
};

function standsWords(card: TaskCard, now: number): string {
  const { state, done, closedBy } = card;
  if (state === "done" && done) return doneWords(done, now);
  if (closedBy === "settled") return ENDED[state] ?? "This task is closed.";
  if (closedBy === "erased")
    return "The words of this task are not shown any more.";
  if (closedBy === "newer") return NEWER;
  if (closedBy === "waits") return "This task waits for something else first.";
  return openWords(card, now);
}

/** What stands now that the card does not show yet. */
function newsWords(draft: TaskDraft): string[] {
  const { read, latest } = draft;
  if (!isBehind(draft)) return [];
  return [
    isReworded(draft)
      ? `This task changed while you read it. Version ${latest?.revision} stands now, and you read version ${read?.revision}.`
      : "The agent opened it again, and says why.",
  ];
}

/** The presses of these kinds whose reply never came. */
function unsureWords(draft: TaskDraft, acts: readonly TaskAct[]): string[] {
  if (!acts.length) return [];
  const what = acts.map((act) => SENT[act][0]).join(" and ");
  const isSafe = acts.every((act) => isRepeat(draft, act));
  return [
    `Your earlier ${what} may be recorded or not.`,
    ...(isSafe ? ["Sending it again is safe."] : []),
  ];
}

const nothingCame = ({ act, came }: Said): string => {
  const code = typeof came === "object" ? came.code : undefined;
  const isUnsent = code === "offline" || code === "csrf-failed";
  return `${SENT[act][1]} ${isUnsent ? "not sent" : "not recorded"}.`;
};

/** Why the Hub did not take the press. */
function whyWords({ came, isReadSince }: Said): string[] {
  if (typeof came !== "object") return [];
  const { code } = came;
  const was = isReadSince ? WAS[code] : undefined;
  return [was ?? REFUSED[code] ?? `Jig refused this (${code}).`];
}

/** What came of *Done*, once the task itself moved on. Every *Done* that counts
 * raises the number of them, so the task tells the fate of each press. */
function doneSince(
  said: Said,
  latest: TaskCard,
  unsure: readonly TaskAct[],
): string[] {
  const isCounted = latest.doneNo > said.at.doneNo;
  // While one may still arrive, that is said instead.
  if (latest.state !== "open" || unsure.includes("done")) return [];
  // One of them counted and was opened again: perhaps the one without a reply.
  if (isCounted && (said.wasUnsure || said.came === "unknown")) return [];
  return [nothingCame(said)];
}

/** What came of words, which the task itself never shows. */
function wordsSince(said: Said, unsure: readonly TaskAct[]): string[] {
  if (said.came === "recorded") return [RECORDED];
  return unsure.includes("words") ? [] : [nothingCame(said)];
}

/** What came of the last press while the task stands as it did then. */
function saidWords(
  draft: TaskDraft,
  said: Said,
  unsure: readonly TaskAct[],
): string[] {
  const { act, came } = said;
  const others = unsure.filter((one) => one !== act);
  if (came === "recorded") return [RECORDED, ...unsureWords(draft, unsure)];
  if (came === "unknown")
    return [
      `Jig’s reply did not arrive, so your ${SENT[act][0]} may be recorded or not.`,
      ...(isRepeat(draft, act) ? ["Sending it again is safe."] : []),
      ...unsureWords(draft, others),
    ];
  return unsure.includes(act)
    ? [...whyWords(said), ...unsureWords(draft, unsure)]
    : [...whyWords(said), nothingCame(said), ...unsureWords(draft, others)];
}

/** Whether the task moved on since a press. */
const isMoved = ({ at }: Said, now: TaskCard): boolean =>
  at.state !== now.state ||
  at.closedBy !== now.closedBy ||
  at.revision !== now.revision ||
  at.doneNo !== now.doneNo;

/** What the person's presses add, from what was pressed, what came back, what
 * the Hub shows since, and which replies are still missing. It calls a press
 * lost only if no earlier one of its kind may have arrived. */
function pressWords(draft: TaskDraft, latest: TaskCard): string[] {
  const { said, lost } = draft;
  const unsure = [...new Set(lost.map(({ act }) => act))];
  if (said && !isMoved(said, latest)) return saidWords(draft, said, unsure);
  const since =
    said &&
    (said.act === "done"
      ? doneSince(said, latest, unsure)
      : wordsSince(said, unsure));
  return [...(since ?? []), ...unsureWords(draft, unsure)];
}

/** Everything that the card says: first where the task stands by the newest
 * good read, always, and then what this page adds. */
const cardWords = (draft: TaskDraft, latest: TaskCard, now: number): string =>
  [
    standsWords(latest, now),
    ...newsWords(draft),
    ...pressWords(draft, latest),
    ...(draft.unread ? [OLD] : []),
  ].join(" ");

/** The one status line of a card. */
export function taskStatus(draft: TaskDraft, now: number): string {
  const { read, latest, sending } = draft;
  if (draft.absent) return ABSENT;
  if (!read || !latest) return draft.unread ? UNREAD : WAITING;
  return sending ? "Sending…" : cardWords(draft, latest, now);
}

/** The line at the button: what one press does, and after a press what came of
 * it, since the status line may be out of sight by then. */
export function taskNote(draft: TaskDraft, now: number): string {
  const { latest, said, sending } = draft;
  if (!latest || sending) return "";
  if (said || latest.closedBy !== null || isBehind(draft))
    return taskStatus(draft, now);
  return "One press ends this task on your word. Jig checks nothing itself, and the agent may look.";
}

export function taskStage({
  state,
  closedBy,
  done,
  stopped,
}: TaskCard): string {
  if (state === "done") return "Done";
  if (closedBy === "settled") return "Ended";
  if (closedBy === "waits") return "Waits";
  if (closedBy !== null) return "Not here";
  if (done?.reopened) return "Open again";
  return stopped ? "Stops work" : "Open";
}
