// Scope: the four calls by which a person works with the questions of agents on
// their own signed-in page (`decision.list`, `.answer`, `.tell`, `.later`). The
// route has no binding for a token, so the caller is a browser here, and it is
// checked again. What a person may not see is answered like what does not exist.
import {
  type CLOSED_BY,
  type DecisionAnswer,
  type DecisionCall,
  type DecisionCard,
  type DecisionLater,
  type DecisionList,
  type DecisionListed,
  type DecisionTell,
  LATER_MS,
  MAX_DECISION_LIST_BYTES,
  MAX_PERSON_WRITES_PER_HOUR,
} from "@jig/protocol/decision-calls";
import { hidesText } from "../../../../plugin/shared/decisions/question.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { ConfiguredRepository, Decision } from "../storage/connection.ts";
import type { StoredCard } from "../storage/topic-answer-reads.ts";
import type { AnsweringPerson } from "../storage/topic-answers.ts";
import { markAfterAsk } from "../storage/topic-asks.ts";
import { NEWER_STOPS } from "../storage/topic-newer.ts";
import type { IdentityContext } from "./context.ts";
import { decidesInRepositories } from "./decides-in.ts";
import { reply } from "./joins.ts";
import { laterQuestions } from "./later-questions.ts";
import { notHere, pagePeople, shownTime, told } from "./page-people.ts";
import { viewerValue } from "./refusals.ts";
import { readValue } from "./topic-handlers.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

/** How often one list looks, when all that it read closed meanwhile. */
const MAX_LIST_ROUNDS = 3;

const notRecorded = (why: string) => `${why} Nothing was recorded.`;

/** What a refused write says. None of them repeats what the person sent. */
function refusalOf({ code }: Extract<Decision, { ok: false }>) {
  switch (code) {
    case "not-found":
      return notHere();
    case "outside-scope":
      return told(
        code,
        notRecorded("You may not decide work in this repository any more."),
      );
    case "effect-forbidden":
      return told(
        code,
        notRecorded(
          "This question is protected, so nobody answers it here. Act where the question says.",
        ),
      );
    case "stale-revision":
      return told(
        code,
        notRecorded("The question has changed since you read it."),
      );
    case "already-consumed":
      return told(
        code,
        notRecorded("Another answer was recorded since you read it."),
      );
    case "attempt-closed":
      return told(code, notRecorded("The question is not open any more."));
    case "exclusive-target-conflict":
      return told(
        "exclusivity-held",
        notRecorded("The question waits for the answer to another one."),
      );
    case "newer-entry":
      return told("work-stopped", notRecorded(NEWER_STOPS));
    case "evidence-purged":
      return told(
        "attempt-closed",
        notRecorded("The words of this question were erased."),
      );
    case "proposal-mismatch":
      return told(
        "invalid-request",
        notRecorded("The question has no such option."),
      );
    case "key-reused":
      return told(
        code,
        notRecorded("This key was used for another request before."),
      );
    case "rate-limited":
      return told(
        code,
        notRecorded(
          `The hourly limit of ${MAX_PERSON_WRITES_PER_HOUR} counts a person's answers and messages in all topics.`,
        ),
        60_000,
      );
    case "busy":
      return new RequestRefusal("hub-busy", 1_000);
    default:
      return new RequestRefusal("recovery-paused", 2_000);
  }
}

export function decisionHandlers(
  context: IdentityContext,
  viewers: Pick<ViewerSessions, "verifyAccess">,
  repositories: readonly ConfiguredRepository[],
): Readonly<Record<DecisionCall, HubHandler>> {
  const { hub, now } = context;
  const { admitted, senderOf, nameOf } = pagePeople(context, viewers);
  const aside = laterQuestions(context.databasePath);
  const decidesIn = decidesInRepositories(repositories);

  function author(
    request: HubRequest,
    access: ViewerAccess,
    person: string,
    operation: AnsweringPerson["operation"],
    asked: DecisionAnswer | DecisionTell,
  ): AnsweringPerson {
    return {
      ...senderOf(request, access, person, operation, asked),
      decidesIn: decidesIn(access),
    };
  }

  /** The receipt, or the refusal. A session that ended says that first. */
  function settled<Receipt>(
    access: ViewerAccess,
    written:
      | { readonly ok: true; readonly receipt: Receipt }
      | Extract<Decision, { ok: false }>,
  ): Receipt {
    if (written.ok) return written.receipt;
    viewerValue(viewers.verifyAccess(access));
    throw refusalOf(written);
  }

  async function answer(request: HubRequest, asked: DecisionAnswer) {
    const { access, person } = await admitted(request);
    if (person === undefined) throw notHere();
    const by = author(request, access, person, "decision.answer", asked);
    return settled(access, await hub.answerTopicQuestion(by, asked));
  }

  async function tell(request: HubRequest, asked: DecisionTell) {
    if (asked.act === "words" && hidesText(asked.text))
      throw told(
        "invalid-request",
        notRecorded(
          "The text holds a control character, or one that hides or reorders text.",
        ),
      );
    const { access, person } = await admitted(request);
    if (person === undefined) throw notHere();
    const by = author(request, access, person, "decision.tell", asked);
    return settled(access, await hub.tellTopicLead(by, asked));
  }

  /** Puts a question aside for this person alone. It decides nothing, so it asks
   * for no right in the question's repository. */
  async function later(request: HubRequest, asked: DecisionLater) {
    const { access, person } = await admitted(request);
    // The person's number came from the log, and the session may have ended.
    viewerValue(viewers.verifyAccess(access));
    const ask = person && hub.personQuestion(person, asked.askId);
    if (!ask) throw notHere();
    if (asked.later && ask.state !== "open")
      throw told("attempt-closed", "The question is not open any more.");
    const nowMs = now();
    const { dueAtMs } = ask;
    let untilMs: number | null = null;
    if (asked.later) {
      untilMs = nowMs + LATER_MS;
      if (dueAtMs !== null && dueAtMs > nowMs)
        untilMs = Math.min(untilMs, dueAtMs);
    }
    try {
      aside.put(person, asked.askId, untilMs, nowMs);
    } catch (error) {
      throw new RequestRefusal("dependency-unavailable", 2_000, error);
    }
    return { askId: asked.askId, untilMs };
  }

  let isAsideUnknown = false;
  /** Until when questions stay aside. Without the file every one is back. One
   * that cannot be read takes no question from the list: the page says so, and
   * the operator's log once, until it can be read again. */
  function putAside(person: string) {
    try {
      const until = aside.list(person, now());
      isAsideUnknown = false;
      return { until, unknown: {} };
    } catch {
      if (!isAsideUnknown) context.onDefect("later-questions");
      isAsideUnknown = true;
      const until: ReadonlyMap<string, number> = new Map();
      return { until, unknown: { asideUnknown: true } as const };
    }
  }

  function closedBy(
    access: ViewerAccess,
    card: StoredCard,
    knowsNewer: boolean,
  ): (typeof CLOSED_BY)[number] | null {
    if (card.state !== "open" && card.state !== "answered") return "settled";
    if (card.policy !== "ordinary") return "protected";
    if (!card.words) return "erased";
    if (!decidesIn(access)(card.about)) return "repository";
    if (card.newer && knowsNewer) return "newer";
    return card.waits ? "waits" : null;
  }

  async function shown(
    access: ViewerAccess,
    person: string,
    aside: ReadonlyMap<string, number>,
    stored: StoredCard,
    { reportedAnswers: asksReported = false, newerEntries = false }: HubRequest,
  ): Promise<DecisionCard> {
    const {
      waits: _waits,
      newer: _newer,
      about: _about,
      asker,
      answer: given,
      ...card
    } = stored;
    let answered: DecisionCard["answer"] = null;
    if (given) {
      const { actor, pressed, atMs, reported, ...rest } = given;
      // A page that cannot say that an agent reported it must not say that the
      // person answered, so it hears of somebody's answer.
      const isNamed = pressed || (reported !== undefined && asksReported);
      const you = isNamed && actor === person;
      answered = {
        ...rest,
        you,
        name: isNamed && !you ? await nameOf(actor) : null,
        atMs: shownTime(atMs, you),
        ...(reported && asksReported ? { reported } : {}),
      };
    }
    return {
      ...card,
      askedAtMs: shownTime(card.askedAtMs, asker === person),
      answer: answered,
      closedBy: closedBy(access, stored, newerEntries),
      laterUntilMs: aside.get(card.askId) ?? null,
    };
  }

  /** One look at the questions. Undefined where more wait and all that it read
   * closed to this person meanwhile: a mark names none of those. */
  async function onePage(
    request: HubRequest,
    asked: DecisionList,
  ): Promise<DecisionListed | undefined> {
    const askId = "askId" in asked ? asked.askId : undefined;
    const { access, person } = await admitted(request);
    const serverTimeMs = now();
    const none = { serverTimeMs, waiting: [], waitingInAll: 0, settled: [] };
    const found =
      person === undefined
        ? undefined
        : readValue(await hub.personQuestions(person, asked));
    if (person === undefined || !found) {
      if (askId !== undefined) throw notHere();
      return none;
    }
    const { until, unknown } = putAside(person);
    // Room for the envelope and the counts.
    let room = MAX_DECISION_LIST_BYTES - 1_024;
    const fitting = async (cards: readonly StoredCard[]) => {
      const fit: DecisionCard[] = [];
      for (const stored of cards) {
        const card = await shown(access, person, until, stored, request);
        room -= Buffer.byteLength(JSON.stringify(card)) + 1;
        if (room < 0) break;
        fit.push(card);
      }
      return fit;
    };
    const waiting = await fitting(found.waiting);
    const isEnd = !found.more && waiting.length === found.waiting.length;
    const settledCards = isEnd ? await fitting(found.settled) : [];
    // The words and the names came from the log. The session may have ended
    // meanwhile, or a topic may have closed to this person.
    request.signal.throwIfAborted();
    viewerValue(viewers.verifyAccess(access));
    const { theirs, waitingInAll } = hub.questionsStill(
      person,
      [...waiting, ...settledCards].map((card) => card.askId),
    );
    if (askId !== undefined && !theirs.has(askId)) throw notHere();
    const still = (cards: readonly DecisionCard[]) =>
      cards.filter((card) => theirs.has(card.askId));
    const last = still(waiting).at(-1);
    if (!isEnd && !last) return undefined;
    return {
      serverTimeMs,
      waiting: still(waiting),
      waitingInAll,
      settled: still(settledCards),
      ...(isEnd || !last ? {} : { next: markAfterAsk(last) }),
      ...unknown,
    };
  }

  async function list(
    request: HubRequest,
    asked: DecisionList,
  ): Promise<DecisionListed> {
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
        readonly kind: DecisionCall;
        readonly id: string;
        readonly payload: Asked;
      };
      return reply(context, message, kind, await run(request, message.payload));
    };
  return {
    "decision.list": handler(list),
    "decision.answer": handler(answer),
    "decision.tell": handler(tell),
    "decision.later": handler(later),
  };
}
