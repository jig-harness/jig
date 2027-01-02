// Scope: the three calls by which a person works with their tasks on their own
// signed-in page (`task.list`, `.done`, `.tell`). The route has no binding for a
// token, so the caller is a browser here, and it is checked again. What a person
// may not see is answered like what does not exist.
import {
  MAX_DECISION_LIST_BYTES,
  MAX_PERSON_WRITES_PER_HOUR,
} from "@jig/protocol/decision-calls";
import type {
  TaskCall,
  TaskCard,
  TaskDone,
  TaskList,
  TasksListed,
  TaskTell,
} from "@jig/protocol/task-calls";
import { hidesText } from "../../../../plugin/shared/decisions/question.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { ConfiguredRepository, Decision } from "../storage/connection.ts";
import type { AnsweringPerson } from "../storage/topic-answers.ts";
import { markAfterAsk } from "../storage/topic-asks.ts";
import { NEWER_STOPS } from "../storage/topic-newer.ts";
import type { StoredTask } from "../storage/topic-task-reads.ts";
import type { IdentityContext } from "./context.ts";
import { decidesInRepositories } from "./decides-in.ts";
import { reply } from "./joins.ts";
import { notHere, pagePeople, shownTime, told } from "./page-people.ts";
import { viewerValue } from "./refusals.ts";
import { holdsToken } from "./task-rules.ts";
import { readValue } from "./topic-handlers.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

/** How often one list looks, when all that it read closed meanwhile. */
const MAX_LIST_ROUNDS = 3;

const notRecorded = (why: string) => `${why} Nothing was recorded.`;
const REFUSED = {
  "outside-scope": [
    "outside-scope",
    "You may not decide work in this repository any more.",
  ],
  "stale-revision": [
    "stale-revision",
    "The task has changed since you read it.",
  ],
  "already-consumed": ["already-consumed", "The task is done already."],
  "attempt-closed": ["attempt-closed", "The agent withdrew this task."],
  "exclusive-target-conflict": [
    "exclusivity-held",
    "The task waits for something else first.",
  ],
  "newer-entry": ["work-stopped", NEWER_STOPS],
  "evidence-purged": ["attempt-closed", "The words of this task were erased."],
  "key-reused": ["key-reused", "This key was used for another request before."],
} as const;

/** What a refused write says. None of them repeats what the person sent. */
function refusalOf({ code }: Extract<Decision, { ok: false }>) {
  if (code === "not-found") return notHere();
  if (code === "busy") return new RequestRefusal("hub-busy", 1_000);
  if (code === "rate-limited")
    return told(
      code,
      notRecorded(
        `The hourly limit of ${MAX_PERSON_WRITES_PER_HOUR} counts what a person says in all topics.`,
      ),
      60_000,
    );
  if (!Object.hasOwn(REFUSED, code))
    return new RequestRefusal("recovery-paused", 2_000);
  const [as, why] = REFUSED[code as keyof typeof REFUSED];
  return told(as, notRecorded(why));
}

function closedBy(task: StoredTask, knowsNewer = false): TaskCard["closedBy"] {
  if (task.state !== "open") return "settled";
  if (!task.words) return "erased";
  if (task.newer && knowsNewer) return "newer";
  return task.waits ? "waits" : null;
}

export function taskPageHandlers(
  context: IdentityContext,
  viewers: Pick<ViewerSessions, "verifyAccess">,
  repositories: readonly ConfiguredRepository[],
): Readonly<Record<TaskCall, HubHandler>> {
  const { hub, now } = context;
  const { admitted, senderOf, nameOf } = pagePeople(context, viewers);
  const decidesIn = decidesInRepositories(repositories);

  /** One write of a person, with the receipt or the refusal. A session that
   * ended says that first. */
  async function written<Receipt extends object>(
    request: HubRequest,
    operation: Extract<AnsweringPerson["operation"], `task.${string}`>,
    asked: TaskDone | TaskTell,
    write: (
      by: AnsweringPerson,
    ) => Promise<
      | { readonly ok: true; readonly receipt: Receipt }
      | Extract<Decision, { ok: false }>
    >,
  ): Promise<Receipt> {
    const { access, person } = await admitted(request);
    if (person === undefined) throw notHere();
    const outcome = await write({
      ...senderOf(request, access, person, operation, asked),
      decidesIn: decidesIn(access),
    });
    if (outcome.ok) return outcome.receipt;
    viewerValue(viewers.verifyAccess(access));
    throw refusalOf(outcome);
  }

  const done = (request: HubRequest, asked: TaskDone) =>
    written(request, "task.done", asked, (by) => hub.endTopicTask(by, asked));

  async function tell(request: HubRequest, asked: TaskTell) {
    if (hidesText(asked.text))
      throw told(
        "invalid-request",
        notRecorded(
          "The text holds a control character, or one that hides or reorders text.",
        ),
      );
    if (holdsToken(asked.text))
      throw told(
        "invalid-request",
        notRecorded(
          "This looks like a secret. Never paste one here: put it where the step says.",
        ),
      );
    return written(request, "task.tell", asked, (by) =>
      hub.tellAboutTask(by, asked),
    );
  }

  async function shown(
    person: string,
    { waits: _waits, newer: _newer, asker, done: given, ...card }: StoredTask,
    closed: TaskCard["closedBy"],
  ): Promise<TaskCard> {
    let word: TaskCard["done"] = null;
    if (given) {
      const { actor, atMs, ...rest } = given;
      const you = actor === person;
      word = {
        ...rest,
        you,
        name: you ? null : await nameOf(actor),
        atMs: shownTime(atMs, you),
      };
    }
    return {
      ...card,
      askedAtMs: shownTime(card.askedAtMs, asker === person),
      closedBy: closed,
      done: word,
    };
  }

  /** The page with only those names in `blocks` that this person may see now. */
  function withOwnNames(person: string, page: TasksListed): TasksListed {
    const named = [...page.waiting, ...page.settled].filter(
      ({ blocks }) => blocks.length,
    );
    if (!named.length) return page;
    const theirs = hub.waitersStill(
      person,
      named.map(({ askId }) => askId),
    );
    const own = (card: TaskCard): TaskCard => ({
      ...card,
      blocks: card.blocks.filter((name) => theirs.get(card.askId)?.has(name)),
    });
    return {
      ...page,
      waiting: page.waiting.map(own),
      settled: page.settled.map(own),
    };
  }

  /** One look at the tasks. Undefined where more wait and all that it read
   * closed to this person meanwhile: a mark names none of those. */
  async function onePage(
    request: HubRequest,
    asked: TaskList,
  ): Promise<TasksListed | undefined> {
    const caller = await admitted(request);
    const page = await readPage(request, asked, caller);
    return page && caller.person !== undefined
      ? withOwnNames(caller.person, page)
      : page;
  }

  async function readPage(
    request: HubRequest,
    asked: TaskList,
    { access, person }: Awaited<ReturnType<typeof admitted>>,
  ): Promise<TasksListed | undefined> {
    const askId = "askId" in asked ? asked.askId : undefined;
    const serverTimeMs = now();
    const found =
      person === undefined
        ? undefined
        : readValue(await hub.personTasks(person, asked));
    if (person === undefined || !found) {
      if (askId !== undefined) throw notHere();
      return { serverTimeMs, waiting: [], waitingInAll: 0, settled: [] };
    }
    // Room for the envelope and the counts.
    let room = MAX_DECISION_LIST_BYTES - 1_024;
    const fitting = async (tasks: readonly StoredTask[]) => {
      const fit: TaskCard[] = [];
      for (const task of tasks) {
        const card = await shown(
          person,
          task,
          closedBy(task, request.newerEntries),
        );
        room -= Buffer.byteLength(JSON.stringify(card)) + 1;
        if (room < 0) break;
        fit.push(card);
      }
      return fit;
    };
    const waiting = await fitting(found.waiting);
    const isEnd = !found.more && waiting.length === found.waiting.length;
    const settled = isEnd ? await fitting(found.settled) : [];
    // The words and the names came from the log. The session may have ended
    // meanwhile, or a topic may have closed to this person.
    request.signal.throwIfAborted();
    viewerValue(viewers.verifyAccess(access));
    const { theirs, waitingInAll } = hub.tasksStill(
      person,
      [...waiting, ...settled].map((card) => card.askId),
    );
    if (askId !== undefined && !theirs.has(askId)) throw notHere();
    const still = (cards: readonly TaskCard[]) =>
      cards.filter((card) => theirs.has(card.askId));
    const last = still(waiting).at(-1);
    if (!isEnd && !last) return undefined;
    return {
      serverTimeMs,
      waiting: still(waiting),
      waitingInAll,
      settled: still(settled),
      ...(isEnd || !last ? {} : { next: markAfterAsk(last) }),
    };
  }

  async function list(
    request: HubRequest,
    asked: TaskList,
  ): Promise<TasksListed> {
    for (let round = 1; round <= MAX_LIST_ROUNDS; round += 1) {
      const page = await onePage(request, asked);
      if (page) return page;
    }
    throw new RequestRefusal("hub-busy", 1_000);
  }

  const handler =
    <Asked>(
      run: (request: HubRequest, asked: Asked) => Promise<object>,
    ): HubHandler =>
    async (request) => {
      const { kind, ...message } = request.message as {
        readonly kind: TaskCall;
        readonly id: string;
        readonly payload: Asked;
      };
      return reply(context, message, kind, await run(request, message.payload));
    };
  return {
    "task.list": handler(list),
    "task.done": handler(done),
    "task.tell": handler(tell),
  };
}
