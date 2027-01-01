// Scope: `jig topic wait`: one held request at a time until the person answered,
// with no model running. The time limit is kept on this machine, so it holds
// while the Hub can't be reached. Nothing here says that an answer was
// received: that comes after it was printed.
import { setTimeout as delay } from "node:timers/promises";
import type { ErrorEnvelope } from "@jig/protocol/contract";
import {
  TOPIC_ARCHIVED,
  TOPIC_NOT_HERE,
  type TopicAnswers,
  type TopicWaited,
} from "@jig/protocol/topic-calls";
import { currentMs } from "../../../../plugin/shared/time.ts";
import { cliRequest } from "../hub/arguments.ts";
import type { HubCall, HubClient } from "../hub/client.ts";
import { reconnectDelay } from "../hub/watch.ts";
import type { KeptLead } from "./lead-file.ts";

export type Code = ErrorEnvelope["payload"]["code"];
export type Refusal = ErrorEnvelope["payload"];
type Entry = TopicAnswers["entries"][number];
export type Held = Pick<KeptLead, "topicId" | "term" | "leadKey">;

/** How long it stays quiet after the last answer before the session goes on, so
 * that several answers given in a row come back together. */
const QUIET_MS = 3 * 60_000;
/** Under the longest that the Hub holds, and that a proxy in front of it does. */
const HOLD_MS = 25_000;
/** A call that gets no answer is given up after this. */
const CALL_MS = 40_000;
const DAY_MS = 24 * 3_600_000;
/** Kept of the token's life to fetch what came until then. */
const LAST_READ_MS = 30_000;
/** The last request is asked for this long before the time limit, so that its
 * reply is there in time, and given up after the second one. */
const LAST_ASK_MS = 1_000;
const LAST_TRY_MS = 5_000;
/** How long a first contact is tried. After it, the wait stands any outage. */
const FIRST_CONTACT_MS = 2 * 60_000;
/** At most this many times what one read gives, so a hundred entries. */
const MAX_PAGES = 5;

/** What no session read yet, the first first and a hundred at most, or the
 * refusal that stopped it. `more` says that some are left. */
export async function unreadAnswers(client: () => HubClient, topicId: string) {
  const entries: Entry[] = [];
  let through: number | undefined;
  let more = true;
  for (let page = 0; more && page < MAX_PAGES; page++) {
    const read: HubCall<"topic.read"> = await client().call(
      "topic.read",
      cliRequest("topic.read", {
        view: "answers",
        topicId,
        ...(through === undefined ? {} : { after: through }),
      }),
    );
    if (!read.ok) return read.error.payload;
    const shown = read.reply.payload as TopicAnswers;
    entries.push(...shown.entries);
    ({ through, more } = shown);
  }
  return { entries, through, more };
}

/** How a wait ends, with the exit code of the command. After 0 there is
 * something to do, and after 20 the questions ended and nobody answered. */
export const WAIT_EXITS = {
  answered: 0,
  "questions-ended": 20,
  "time-limit": 21,
  "lead-lost": 22,
  "access-lost": 23,
  archived: 24,
} as const;
export type WaitEnd = keyof typeof WAIT_EXITS;

/** Another try may succeed. A changed grant counts, because the next request
 * stands under the new one, and is refused if that has no place for it. */
const PASSING: ReadonlySet<Code> = new Set<Code>([
  "deadline-passed",
  "dependency-unavailable",
  "grant-changed",
  "hub-busy",
  "internal-defect",
  "quarantine-active",
  "rate-limited",
  "recovery-paused",
]);
const NO_ACCESS: ReadonlySet<Code> = new Set<Code>([
  "grant-stale",
  "outside-scope",
  "token-revoked",
  "unauthorized",
]);
export const mayPass = (code: Code): boolean => PASSING.has(code);

/** What a Hub says of a call whose form it does not know. One from before tasks
 * says so of every call that names a task. */
const FORM_UNKNOWN = "The request is invalid";
export const knowsNoTasks = ({ code, reason }: Refusal): boolean =>
  code === "invalid-request" && reason === FORM_UNKNOWN;

/** The end that a refusal means, if it means one. */
export function endOf({ code, reason }: Refusal): WaitEnd | undefined {
  if (code === "lease-lost") return "lead-lost";
  if (code === "attempt-closed" && reason === TOPIC_ARCHIVED) return "archived";
  return NO_ACCESS.has(code) ||
    (code === "not-found" && reason === TOPIC_NOT_HERE)
    ? "access-lost"
    : undefined;
}

export interface WaitOptions {
  /** The questions and the tasks that it waits for. With both left out it waits
   * for everything of the topic. */
  readonly numbers?: readonly number[] | undefined;
  readonly tasks?: readonly number[] | undefined;
  readonly forMs?: number | undefined;
}
export interface WaitTools {
  /** A client whose requests all end with the signal. */
  readonly connect: (signal: AbortSignal) => HubClient;
  /** Aborted when somebody cancels the command. */
  readonly cancelled: AbortSignal;
  /** Told once, when the wait begins, with its time limit. */
  readonly began?: (untilMs: number) => void;
  /** The longest that one request is held. */
  readonly holdMs?: number;
}

/** What the command prints, and what the Hub is told after that. */
export interface WaitOutcome {
  readonly end: WaitEnd;
  readonly shown: object;
  readonly through?: number;
  /** Whether something that the wait is for is among what was read. */
  readonly isOwn?: boolean;
  /** Whether more is unread than what was read. */
  readonly more?: boolean;
}

/** The refusal that ends the command without an end of the wait. */
export class WaitRefused extends Error {
  readonly refusal: Refusal;
  constructor(refusal: Refusal) {
    super(refusal.reason);
    this.refusal = refusal;
  }
}

/** Sleeps between two tries, longer each time, about ten seconds in the end. */
export const backOff = (
  tries: number,
  { retryMs = 0 }: Refusal,
  mostMs: number,
  signal?: AbortSignal,
) =>
  delay(
    Math.max(
      0,
      Math.min(
        mostMs,
        Math.max(reconnectDelay(Math.min(tries, 7)) ?? 0, retryMs),
      ),
    ),
    undefined,
    signal ? { signal } : {},
  );

/** The time limit by the machine's running clock and by its wall clock. A
 * laptop that slept has only the second one right. */
function timeLimit(ms: number) {
  const runningEnd = performance.now() + ms;
  const wallEnd = currentMs() + ms;
  return {
    wallEnd,
    left: () => Math.min(runningEnd - performance.now(), wallEnd - currentMs()),
  };
}

/** What is still open, by its number or by the name of a task. */
interface StillOpen {
  readonly questions: readonly number[];
  readonly tasks: readonly number[];
}
const openIn = ({ open, openTasks = [] }: TopicWaited): StillOpen => ({
  questions: open,
  tasks: openTasks,
});
const NOTHING: StillOpen = { questions: [], tasks: [] };
const isOver = ({ questions, tasks }: StillOpen): boolean =>
  questions.length + tasks.length === 0;
const listed = (
  one: string,
  names: readonly (string | number)[],
  [is, are] = ["is", "are"],
): string =>
  names.length < 2
    ? `${one} ${names.join("")} ${is}`
    : `${one}s ${names.slice(0, -1).join(", ")} and ${names.at(-1)} ${are}`;
const WERE: [string, string] = ["was", "were"];
/** As of the Hub's check: what was read after it can have closed one. */
const stillOpen = ({ questions, tasks }: StillOpen): string =>
  [
    questions.length
      ? ` ${listed("Question", questions, WERE)} still open at the Hub's check.`
      : "",
    tasks.length
      ? ` ${listed(
          "Task",
          tasks.map((number) => `T${number}`),
          WERE,
        )} still open at the Hub's check.`
      : "",
  ].join("");
/** Whether the entry is about a task, whose number a question can have too. */
const isOfTask = ({ what }: Entry): boolean => what.startsWith("task-");
const WAIT_AGAIN =
  "When nothing else is left to do, run jig topic wait again for the rest.";
const GOES_ON =
  "When nothing else is left to do, run the same command again. It goes on where this one stopped.";
const READ_THEM = "Read it now: jig topic read answers, with the same --lead.";
const NEXT_TOKEN =
  "Ask your person for a new token: in Jig, under Jig tokens, for An agent I talk to, with this topic chosen. Set JIG_HUB_TOKEN, take the lead with jig topic write lead and wait again.";

/** What the session does with the entries, by what is among them. */
function toDo(entries: readonly Entry[], more: boolean): string {
  const unclear = new Set(
    entries.flatMap(({ what, number }) => (what === "explain" ? [number] : [])),
  );
  return [
    "Act on the entries now, and write to the journal what follows from them.",
    ...(entries.some((entry) => "changes" in entry && entry.changes)
      ? ["An entry that changes an earlier answer takes its place."]
      : []),
    ...(unclear.size
      ? [
          `Explain question ${[...unclear].join(" and question ")} where you talk with your person.`,
        ]
      : []),
    ...(entries.some(isOfTask)
      ? [
          "A task-done rests on your person's word alone. If you look and it is not so, open the task again with jig task reopen and say why.",
        ]
      : []),
    ...(more ? ["There are more: run jig topic read answers."] : []),
    "Name this revision in your next write.",
    "If the write says the revision is stale, read the topic again.",
  ].join(" ");
}

/** The tasks that entries of this kind are about, by their names. */
const tasksWith = (
  kind: "task-done" | "task-words",
  entries: readonly Entry[],
): readonly string[] => [
  ...new Set(
    entries.flatMap(({ what, number }) =>
      what === kind ? [`T${number}`] : [],
    ),
  ),
];
/** What was said of tasks. A finished one is no answer, and it leaves no option
 * unchosen. */
function tasksSaid(done: readonly string[], words: readonly string[]) {
  const about = `task${words.length === 1 ? "" : "s"} ${words.join(" and ")}`;
  return [
    ...(done.length
      ? [`Your person says that ${listed("task", done)} done.`]
      : []),
    ...(words.length ? [`Your person wrote to you about ${about}.`] : []),
  ];
}

/** What the person did, and why the wait ended: that is as of the Hub's check,
 * and what was read after it can be newer. Nothing where only tasks were spoken
 * of. */
function answeredWhy(
  entries: readonly Entry[],
  last: boolean | undefined,
  tasks: boolean,
): string {
  if (entries.every(isOfTask)) return "";
  const has = (kind: string) => entries.some(({ what }) => what === kind);
  const chosen = new Set(
    entries.flatMap(({ what, number }) =>
      what === "answered" ? [number] : [],
    ),
  );
  const did = [
    ...(chosen.size
      ? [`answered question ${[...chosen].join(" and question ")}`]
      : []),
    ...(has("own-words") ? ["sent a message in their own words"] : []),
    ...(has("explain") ? ["asks for an explanation"] : []),
  ].join(" and ");
  const why = last
    ? `no${tasks ? "thing" : " question"} that you waited for was open any more`
    : "nothing new had come for three minutes on what you waited for";
  return `Your person ${did}. When the Hub checked, before these entries were read, ${why}. `;
}

/** Why the wait ended, and what the session does next. */
function said(
  end: "answered" | "questions-ended" | "time-limit",
  entries: readonly Entry[],
  open: StillOpen,
  {
    reached,
    byToken,
    last,
    tasks = false,
    more = false,
  }: {
    reached: boolean;
    byToken: boolean;
    last?: boolean;
    /** It waited for tasks by their names too. */
    tasks?: boolean;
    more?: boolean;
  },
): string {
  const ofTasks = tasksSaid(
    tasksWith("task-done", entries),
    tasksWith("task-words", entries),
  );
  const act = entries.length
    ? [...ofTasks, toDo(entries, more)].join(" ")
    : "Nothing new was said.";
  switch (end) {
    case "answered":
      return `${answeredWhy(entries, last, tasks)}${act}${stillOpen(open)}${isOver(open) ? "" : ` ${WAIT_AGAIN}`}`;
    case "questions-ended":
      return `Nothing that you waited for is open any more, and none of it has an answer that you do not know. ${more ? `Something else that your person said is unread. ${READ_THEM}` : act} See how a question ended with jig topic read question.`;
    default: {
      const next = byToken
        ? `The token is about to end. ${NEXT_TOKEN}`
        : GOES_ON;
      return reached
        ? `The time limit of the wait was reached. ${act}${stillOpen(open)} A later answer is kept. ${next}`
        : `The time limit of the wait was reached while the Hub could not be reached. An answer may be there, and it is kept. Run jig topic read answers later. ${next}`;
    }
  }
}

/** The end that a state means, if it means one. */
function endIn(
  state: TopicWaited,
  quietIn: number,
  named: boolean,
): "answered" | "questions-ended" | undefined {
  const hasEnded = isOver(openIn(state));
  // Nothing more can come for what was named once all of it ended.
  if (state.newest)
    return quietIn <= 0 || (named && hasEnded) ? "answered" : undefined;
  return hasEnded ? "questions-ended" : undefined;
}

/** One wait, from its first contact to its end. Undefined when it was cancelled. */
export async function waitForAnswers(
  held: Held,
  { numbers, tasks, forMs = DAY_MS }: WaitOptions,
  { connect, cancelled, began, holdMs = HOLD_MS }: WaitTools,
): Promise<WaitOutcome | undefined> {
  const { topicId } = held;
  const isNamed = numbers !== undefined || tasks !== undefined;
  const isWanted = (entry: Entry): boolean =>
    !isNamed ||
    ((isOfTask(entry) ? tasks : numbers)?.includes(entry.number) ?? false);
  // The time asked for runs from here, also while the Hub can't be reached.
  const asked = timeLimit(Math.min(forMs, DAY_MS));

  /** One request, given up at `endsInMs` at the latest. */
  const within = (endsInMs: number): HubClient =>
    connect(
      AbortSignal.any([
        cancelled,
        AbortSignal.timeout(Math.max(1, Math.min(CALL_MS, endsInMs))),
      ]),
    );

  /** When the token ends, on the running clock. */
  async function firstContact(): Promise<number> {
    const giveUp = performance.now() + Math.min(FIRST_CONTACT_MS, forMs);
    for (let tries = 0; ; tries++) {
      const hello = await within(giveUp - performance.now()).hello();
      if (hello.ok) return hello.expiresAt;
      cancelled.throwIfAborted();
      const refusal = hello.error.payload;
      if (!mayPass(refusal.code)) throw new WaitRefused(refusal);
      if (performance.now() >= giveUp)
        throw new WaitRefused({
          ...refusal,
          reason: `${refusal.reason} No wait began, because the Hub gave no answer. Check JIG_HUB_URL, then run the command again.`,
        });
      await backOff(tries, refusal, giveUp - performance.now(), cancelled);
    }
  }

  const ask = (client: HubClient, after: number, waitMs: number) =>
    client.call(
      "topic.wait",
      cliRequest("topic.wait", {
        ...held,
        ...(numbers ? { numbers } : {}),
        ...(tasks ? { tasks } : {}),
        after,
        waitMs,
      }),
    );

  const refusedAs = (refusal: Refusal): WaitOutcome => {
    const end = endOf(refusal);
    if (end === "lead-lost" || end === "archived")
      return { end, shown: { end, topicId, say: refusal.reason } };
    if (end === "access-lost")
      return {
        end,
        shown: {
          end,
          say: `The token or your person's access to this topic has ended. Stop work on the topic. ${NEXT_TOKEN}`,
        },
      };
    if (tasks && knowsNoTasks(refusal))
      throw new WaitRefused({
        ...refusal,
        reason:
          "This Hub does not know tasks yet. Wait for questions alone, or for everything.",
      });
    throw new WaitRefused(
      refusal.code === "not-found"
        ? {
            ...refusal,
            reason:
              "This Hub does not serve jig topic wait. Read the answers with jig topic read answers.",
          }
        : refusal,
    );
  };

  let byToken = false;
  /** The outcome with what nobody read yet, or the refusal that stopped it. */
  async function ended(
    end: "answered" | "questions-ended" | "time-limit",
    state: TopicWaited,
    endsInMs: () => number,
  ): Promise<WaitOutcome | Refusal> {
    const { revision, unread: waiting } = state;
    const open = openIn(state);
    // This end says that nobody answered. What was said to other questions
    // stays unread, so that whoever goes by the end alone does not lose it.
    const isUnread = end === "questions-ended";
    const read =
      waiting && !isUnread
        ? await unreadAnswers(() => within(endsInMs()), topicId)
        : { entries: [], through: undefined, more: isUnread && waiting > 0 };
    if (!("entries" in read)) return read;
    const { entries, through, more } = read;
    return {
      end,
      isOwn: entries.some(isWanted),
      more,
      shown: {
        end,
        say: said(end, entries, open, {
          reached: true,
          byToken,
          more,
          last: isOver(open) && isNamed,
          tasks: tasks !== undefined,
        }),
        topicId,
        revision: Math.max(revision, through ?? 0),
        entries,
        more,
        open: open.questions,
        ...(state.openTasks ? { openTasks: state.openTasks } : {}),
      },
      ...(entries.length && through !== undefined ? { through } : {}),
    };
  }

  const unreached = (): WaitOutcome => {
    const end = "time-limit";
    const say = said(end, [], NOTHING, { reached: false, byToken });
    return { end, shown: { end, say, topicId, entries: [] } };
  };
  /** One last try, unless the Hub was away, so that the limit holds. */
  async function atLimit(reached: boolean): Promise<WaitOutcome> {
    if (!reached) return unreached();
    const last = performance.now() + LAST_TRY_MS;
    const left = () => last - performance.now();
    const now = await ask(within(left()), 0, 0);
    const outcome = now.ok
      ? await ended("time-limit", now.reply.payload, left)
      : now.error.payload;
    if ("end" in outcome) return outcome;
    return endOf(outcome) ? refusedAs(outcome) : unreached();
  }

  async function untilTheEnd(): Promise<WaitOutcome> {
    const tokenLeft = (await firstContact()) - performance.now() - LAST_READ_MS;
    byToken = tokenLeft < asked.left();
    const limit = byToken ? timeLimit(tokenLeft) : asked;
    began?.(limit.wallEnd);
    let after = 0;
    /** When it was quiet for long enough, on the running clock. */
    let quietAt = Number.POSITIVE_INFINITY;
    /** How long to wait for something that is at most `ms` away. */
    const atMost = (ms: number) =>
      Math.max(
        0,
        Math.ceil(
          Math.min(ms, quietAt - performance.now(), limit.left() - LAST_ASK_MS),
        ),
      );
    /** Takes in a state: the end that it means, or a pause before the next ask. */
    async function noted(
      state: TopicWaited,
    ): Promise<WaitOutcome | Refusal | undefined> {
      const { newest, newestAtMs, serverTimeMs, againMs } = state;
      const quietIn = (newestAtMs ?? 0) + QUIET_MS - serverTimeMs;
      after = newest;
      quietAt = newest ? performance.now() + quietIn : Number.POSITIVE_INFINITY;
      const end = endIn(state, quietIn, isNamed);
      if (end) {
        const outcome = await ended(end, state, limit.left);
        if (end !== "answered" || !("end" in outcome) || outcome.isOwn)
          return outcome;
        // Nothing that the wait is for was read. Another command may have
        // confirmed it since the Hub replied, or it stands behind the others.
        // Only the Hub can tell, and how the questions and the lead stand now.
        const again = await ask(within(limit.left()), 0, 0);
        if (!again.ok) return again.error.payload;
        const { payload } = again.reply;
        return payload.newest && outcome.more ? outcome : noted(payload);
      }
      if (againMs)
        await delay(atMost(againMs), undefined, { signal: cancelled });
      return undefined;
    }
    for (let tries = 0; ; ) {
      if (limit.left() <= LAST_ASK_MS) return atLimit(tries === 0);
      const heard = await ask(within(limit.left()), after, atMost(holdMs));
      const outcome = heard.ok
        ? await noted(heard.reply.payload)
        : heard.error.payload;
      if (!outcome) {
        tries = 0;
        continue;
      }
      if ("end" in outcome) return outcome;
      cancelled.throwIfAborted();
      if (!mayPass(outcome.code)) return refusedAs(outcome);
      // At the limit the loop's head decides, and not the request it cut off.
      await backOff(tries++, outcome, limit.left(), cancelled);
    }
  }

  try {
    return await untilTheEnd();
  } catch (error) {
    if (cancelled.aborted) return undefined;
    throw error;
  }
}
