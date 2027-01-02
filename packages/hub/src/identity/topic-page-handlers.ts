// Scope: the four calls behind the pages of topics (`topic.list`, `.page`,
// `.question`, `.archive`). The route has no binding for a token, so the caller
// is a browser here, and it is checked again. The words come from the log, so
// the session is asked once more before a reply leaves.
import {
  MAX_ARCHIVINGS_PER_HOUR,
  type TopicArchive,
  type TopicArchived,
  type TopicList,
  type TopicPageAsked,
  type TopicPageCall,
  type TopicPaged,
  type TopicQuestionAsked,
  type TopicQuestionRecord,
  type TopicsListed,
} from "@jig/protocol/topic-page";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { Decision } from "../storage/connection.ts";
import type {
  StoredJournal,
  StoredPage,
  StoredSettled,
} from "../storage/topic-page-reads.ts";
import type { PageTopic, TopicPlace } from "../storage/topic-page-rows.ts";
import { viewerCursors } from "../adapters/viewer/cursor.ts";
import { derivedKey, type IdentityContext } from "./context.ts";
import { reply } from "./joins.ts";
import { notHere, pagePeople, shownTime, told } from "./page-people.ts";
import { viewerValue } from "./refusals.ts";
import { readValue } from "./topic-handlers.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

/** What a refused change says. */
function refusalOf({ code }: Extract<Decision, { ok: false }>) {
  switch (code) {
    case "not-found":
      return notHere();
    case "key-reused":
      return told(
        code,
        "This key was used for another request before. Nothing was changed.",
      );
    case "rate-limited":
      return told(
        code,
        `Nothing was changed. A topic is archived or taken back at most ${MAX_ARCHIVINGS_PER_HOUR} times an hour.`,
        60_000,
      );
    case "busy":
      return new RequestRefusal("hub-busy", 1_000);
    default:
      return new RequestRefusal("recovery-paused", 2_000);
  }
}

export function topicPageHandlers(
  context: IdentityContext,
  viewers: Pick<ViewerSessions, "verifyAccess">,
): Readonly<Record<TopicPageCall, HubHandler>> {
  const { hub, now } = context;
  const { admitted, senderOf, nameOf } = pagePeople(context, viewers);
  // A place in the list holds an exact time, so nobody can read one.
  const places = viewerCursors(derivedKey(context, "topic-list"));

  /** Whose something was, as this reader may know it: with the time of their
   * own, and only the day of anybody else's. */
  function readBy(person: string) {
    const names = new Map<string, Promise<string | null>>();
    // An answer that was not pressed in Jig is nobody's here, as on its card,
    // unless the page can say that an agent reported it.
    return async ({
      actor,
      pressed = true,
    }: {
      readonly actor: string;
      readonly pressed?: boolean;
    }) => {
      if (!pressed) return { you: false, name: null };
      if (actor === person) return { you: true, name: null };
      const name = names.get(actor) ?? nameOf(actor);
      names.set(actor, name);
      return { you: false, name: actor ? await name : null };
    };
  }
  type Reader = ReturnType<typeof readBy>;

  /** What was settled. A page that cannot say that an agent reported an answer
   * hears of somebody's, and never that the person gave it here. */
  const settledFor = async (
    who: Reader,
    { entries, more }: StoredSettled,
    asksReported: boolean,
  ) => ({
    entries: await Promise.all(
      entries.map(async ({ answer, ...entry }) => {
        if (!answer) return { ...entry, answer };
        const { actor, pressed, atMs, option, reported } = answer;
        const isSaid = reported === true && asksReported;
        const by = await who({ actor, pressed: pressed || isSaid });
        const at = shownTime(atMs, by.you);
        const said = isSaid ? { reported } : {};
        return { ...entry, answer: { option, ...by, atMs: at, ...said } };
      }),
    ),
    more,
  });
  const journalFor = (person: string, { entries, more }: StoredJournal) => ({
    entries: entries.map(({ actor, atMs, ...entry }) => ({
      ...entry,
      atMs: shownTime(atMs, actor === person),
    })),
    more,
  });
  const roofOf = ({ topicId, revision, role }: PageTopic) => ({
    serverTimeMs: now(),
    topicId,
    revision,
    role,
  });

  async function pageFor(
    person: string,
    { topic, lead, reported, settled, journal, leftOut, ...page }: StoredPage,
    { reportedAnswers: asksReported = false, newerEntries }: HubRequest,
  ): Promise<TopicPaged> {
    const who = readBy(person);
    const led = lead && (await who(lead));
    const { state, alone, changedAtMs } = topic;
    return {
      view: "topic",
      ...roofOf(topic),
      ...page,
      state,
      changedAtMs: shownTime(changedAtMs, alone),
      lead: lead &&
        led && { ...led, sinceMs: shownTime(lead.sinceMs, led.you) },
      reportedAtMs:
        reported && shownTime(reported.atMs, reported.actor === person),
      waiting: page.waiting.map(({ asker, ...asked }) => ({
        ...asked,
        askedAtMs: shownTime(asked.askedAtMs, asker === person),
      })),
      settled: await settledFor(who, settled, asksReported),
      ...(journal ? { journal: journalFor(person, journal) } : {}),
      ...(leftOut && newerEntries ? { leftOut } : {}),
    };
  }

  /** The answer to a person who may open the topic when it is ready. With
   * another role by then, it is made for that one. */
  async function whileOpened<Answer extends Pick<PageTopic, "role">>(
    person: string,
    topicId: string,
    read: (person: string) => Promise<Answer | undefined>,
  ): Promise<Answer | undefined> {
    for (;;) {
      const answer = await read(person);
      const role = answer && hub.topicRoleNow(person, topicId);
      if (!role || role === answer.role) return role && answer;
    }
  }

  /** A read of a person's page, and their session once more after it. */
  async function answered<Answer extends Pick<PageTopic, "role">>(
    request: HubRequest,
    topicId: string,
    read: (person: string) => Promise<Answer | undefined>,
  ): Promise<Answer> {
    const { access, person } = await admitted(request);
    const answer =
      person === undefined
        ? undefined
        : await whileOpened(person, topicId, read);
    request.signal.throwIfAborted();
    viewerValue(viewers.verifyAccess(access));
    if (answer === undefined) throw notHere();
    return answer;
  }

  async function list(
    request: HubRequest,
    { archived = false, after }: TopicList,
  ): Promise<TopicsListed> {
    const { access, person } = await admitted(request);
    const state = archived ? "archived" : "active";
    const purpose = `topic-list ${state} ${person}`;
    const { next, ...found } =
      person === undefined
        ? { topics: [], next: undefined, archivedInAll: 0 }
        : readValue(
            await hub.listTopicPages(
              person,
              state,
              after === undefined
                ? undefined
                : (viewerValue(places.open(purpose, after)) as TopicPlace),
            ),
          );
    request.signal.throwIfAborted();
    viewerValue(viewers.verifyAccess(access));
    return {
      ...found,
      serverTimeMs: now(),
      topics: found.topics.map(({ alone, changedAtMs, ...topic }) => ({
        ...topic,
        changedAtMs: shownTime(changedAtMs, alone),
      })),
      ...(next ? { next: places.seal(purpose, next) } : {}),
    };
  }

  const page = (
    request: HubRequest,
    { topicId, more }: TopicPageAsked,
  ): Promise<TopicPaged> =>
    answered<TopicPaged>(request, topicId, async (person) => {
      const asksReported = request.reportedAnswers === true;
      if (more?.part === "journal") {
        const found = readValue(
          await hub.readTopicJournal(person, topicId, more.after),
        );
        return (
          found && {
            view: "journal",
            ...roofOf(found.topic),
            journal: journalFor(person, found.journal),
          }
        );
      }
      if (more) {
        const found = readValue(
          await hub.readTopicSettled(person, topicId, more.after),
        );
        return (
          found && {
            view: "settled",
            ...roofOf(found.topic),
            settled: await settledFor(
              readBy(person),
              found.settled,
              asksReported,
            ),
          }
        );
      }
      const found = readValue(await hub.readTopicPage(person, topicId));
      return found && (await pageFor(person, found, request));
    });

  const question = (
    request: HubRequest,
    { topicId, number }: TopicQuestionAsked,
  ): Promise<TopicQuestionRecord> =>
    answered(request, topicId, async (person) => {
      const found = readValue(
        await hub.readTopicRecord(person, topicId, number),
      );
      if (!found) return undefined;
      const { answer, asker, ...record } = found.record;
      const shown = {
        ...roofOf(found.topic),
        ...record,
        askedAtMs: shownTime(record.askedAtMs, asker === person),
        archived: found.topic.state === "archived",
      };
      if (!answer) return { ...shown, answer };
      const { actor, pressed, atMs, ...given } = answer;
      const isSaid =
        given.how === "reported" && request.reportedAnswers === true;
      const by = await readBy(person)({ actor, pressed: pressed || isSaid });
      const at = shownTime(atMs, by.you);
      return { ...shown, answer: { ...given, ...by, atMs: at } };
    });

  async function archive(
    request: HubRequest,
    asked: TopicArchive,
  ): Promise<TopicArchived> {
    const { access, person } = await admitted(request);
    if (person === undefined) throw notHere();
    const by = senderOf(request, access, person, "topic.archive", asked);
    const written = await hub.archiveTopic(by, asked);
    if (written.ok) return written.receipt;
    // A session that ended says that first.
    viewerValue(viewers.verifyAccess(access));
    throw refusalOf(written);
  }

  const handler =
    <Asked>(
      run: (request: HubRequest, asked: Asked) => Promise<object>,
    ): HubHandler =>
    async (request) => {
      const { kind, ...message } = request.message as {
        readonly kind: TopicPageCall;
        readonly id: string;
        readonly payload: Asked;
      };
      return reply(context, message, kind, await run(request, message.payload));
    };
  return {
    "topic.list": handler(list),
    "topic.page": handler(page),
    "topic.question": handler(question),
    "topic.archive": handler(archive),
  };
}
