// Scope: who sees what of an answer that an agent reported: the person and the
// topic's owner the quoted words, somebody else only that it was reported, an
// older page not even that, and the leading session what its person changes. The
// words stand in no entry of the log, no error and no other reply. On SQLite,
// and on PostgreSQL where a test server is given.
import { describe, expect, spyOn, test } from "bun:test";
import {
  type DecisionCard,
  MAX_PERSON_WRITES_PER_HOUR,
} from "../../packages/protocol/src/decision-calls.ts";
import type {
  TopicAnswers,
  TopicHistory,
} from "../../packages/protocol/src/topic-calls.ts";
import type {
  TopicPage,
  TopicQuestionRecord,
} from "../../packages/protocol/src/topic-page.ts";
import {
  answerTo,
  askBobToo,
  askedAlice,
  bobsPage,
  cardOf,
  cardsOf,
  numberOf,
  pageOf,
  press,
  pressAnswer,
  principalOfAlice,
  principalOfBob,
} from "./hub-decision-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  knowing,
  report,
  reportedAlice,
  right,
  SAID,
  SAID_WORDS,
} from "./hub-topic-report-fixture.ts";
import { held } from "./hub-topic-wait-fixture.ts";
import {
  asBob,
  asked,
  ENGINES,
  type Lead,
  newTopic,
  openTopicHub,
  question,
  questions,
  send,
} from "./hub-topic-write-fixture.ts";
import { DAY, HOUR } from "./hub-viewer-requests.ts";

/** The day on which the test's clock stands, as others are shown it. */
const dayOf = (atMs: number) => atMs - (atMs % DAY);

describe.each(ENGINES)("on %s", (engine) => {
  test("the person sees that the agent reported it, with their words or without", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const atMs = scratch.clock.now();
    const { card, agent, lead, page, cards } = await reportedAlice(opened);
    expect(card).toMatchObject({ state: "answered", answerNo: 1 });
    expect(card.answer).toEqual({
      answerNo: 1,
      option: "o1",
      revision: 1,
      you: true,
      name: null,
      atMs,
      received: true,
      reported: { from: "message", quote: SAID },
    });
    const pressed = await report(hub, agent, lead, {
      quote: undefined,
      pressed: true,
      answers: [right(2)],
    });
    expect(pressed.status).toBe(200);
    const second = await cardOf(hub, page, cards[1]?.askId ?? "");
    expect(second.answer?.reported).toEqual({ from: "dialog", quote: null });
    const [row] = await opened.rows("ask_answer", "text_digest IS NULL");
    expect(row).toMatchObject({ ask_id: second.askId, how: "reported" });
  }, 60_000);

  test("a page that cannot say so is not told that the person answered", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { card, lead } = await reportedAlice(opened);
    const older = await pageOf(opened);
    const { answer } = await cardOf(hub, older, card.askId);
    expect(answer).toEqual({
      answerNo: 1,
      option: "o1",
      revision: 1,
      you: false,
      name: null,
      atMs: dayOf(scratch.clock.now()),
      received: true,
    });
    const page = await press<TopicPage>(hub, older, "topic.page", {
      topicId: lead.topicId,
    });
    expect(page.payload.settled.entries[0]?.answer).toMatchObject({
      you: false,
    });
    expect(JSON.stringify(page.payload)).not.toContain('"reported":true');
    // The same page of the topic, asked for by one that can say so.
    const newer = await press<TopicPage>(hub, knowing(older), "topic.page", {
      topicId: lead.topicId,
    });
    expect(newer.payload.settled.entries).toMatchObject([
      {
        number: 1,
        answer: {
          you: true,
          name: null,
          atMs: scratch.clock.now(),
          reported: true,
        },
      },
    ]);
    expect(JSON.stringify(page.payload)).not.toMatch(SAID_WORDS);
  }, 60_000);

  test("the page of a question says whose answer was reported only to a page that can say so", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { card, lead, page } = await reportedAlice(opened);
    await hub.viewers.openSession(principalOfAlice, {
      groups: [],
      profile: { displayName: "Ada" },
    });
    await bobsPage(opened);
    await askBobToo(opened, lead.topicId, card.askId);
    const bob = await numberOf(opened, principalOfBob);
    await opened.changeNow(
      `UPDATE topic_member SET role='member' WHERE principal='${bob}' AND topic_id='${lead.topicId}'`,
    );
    const answerFor = async (headers: Record<string, string>) => {
      const { status, payload } = await press<TopicQuestionRecord>(
        hub,
        headers,
        "topic.question",
        { topicId: lead.topicId, number: 1 },
      );
      expect(status).toBe(200);
      return payload.answer;
    };
    const atMs = scratch.clock.now();
    const given = { answerNo: 1, option: "o1", how: "reported" } as const;
    const nobody = { ...given, you: false, name: null, atMs: dayOf(atMs) };
    const bobs = await pageOf(opened, asBob);
    expect(await answerFor(page)).toEqual({
      ...given,
      you: true,
      name: null,
      atMs,
    });
    expect(await answerFor(knowing(bobs))).toEqual({ ...nobody, name: "Ada" });
    expect(await answerFor(await pageOf(opened))).toEqual(nobody);
    expect(await answerFor(bobs)).toEqual(nobody);
  }, 60_000);

  test("somebody else sees the answer and that it was reported, and the words nowhere", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { card, lead, page: alices } = await reportedAlice(opened);
    const bobs = await bobsPage(opened);
    await askBobToo(opened, lead.topicId, card.askId);
    const bob = await numberOf(opened, principalOfBob);
    const page = knowing(await pageOf(opened, asBob));
    const calls = {
      card: ["decision.list", { askId: card.askId }],
      cards: ["decision.list", {}],
      page: ["topic.page", { topicId: lead.topicId }],
      record: ["topic.question", { topicId: lead.topicId, number: 1 }],
      topics: ["topic.list", {}],
    } as const;
    for (const role of ["asked", "member", "may-lead"]) {
      await opened.changeNow(
        `UPDATE topic_member SET role='${role}' WHERE principal='${bob}' AND topic_id='${lead.topicId}'`,
      );
      const shown = await cardOf(hub, page, card.askId);
      expect(shown.answer).toMatchObject({
        you: false,
        option: "o1",
        atMs: dayOf(scratch.clock.now()),
        reported: { from: "hidden", quote: null },
      });
      for (const [name, [kind, payload]] of Object.entries(calls))
        for (const headers of [page, bobs]) {
          const told = JSON.stringify(await press(hub, headers, kind, payload));
          expect({ role, name, words: SAID_WORDS.test(told) }).toEqual({
            role,
            name,
            words: false,
          });
        }
    }
    // He owns the topic now, and she still wrote the message.
    const alice = await numberOf(opened, principalOfAlice);
    await opened.changeNow(
      `UPDATE topic_member SET role='member' WHERE principal='${alice}' AND topic_id='${lead.topicId}'`,
    );
    await opened.changeNow(
      `UPDATE topic_member SET role='owner' WHERE principal='${bob}' AND topic_id='${lead.topicId}'`,
    );
    const owner = await cardOf(hub, page, card.askId);
    expect(owner.answer).toMatchObject({
      you: false,
      reported: { from: "message", quote: SAID },
    });
    await opened.changeNow(
      `UPDATE ask SET assignee='${alice}' WHERE ask_id='${card.askId}'`,
    );
    const author = await cardOf(hub, alices, card.askId);
    expect(author.answer).toMatchObject({
      you: true,
      reported: { from: "message", quote: SAID },
    });
  }, 60_000);

  test("one press changes it, the session hears that, and the history shows both", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { card, before, agent, lead, page } = await reportedAlice(opened);
    const { topicId } = lead;
    const answers = async (after?: number) =>
      (
        await send<TopicAnswers>(hub, agent, "topic.read", {
          view: "answers",
          topicId,
          ...(after === undefined ? {} : { after }),
        })
      ).payload.entries;
    // What the session reported itself ends none of its waits.
    expect((await held(hub, agent, lead)).payload).toMatchObject({
      unread: 0,
      open: [2],
    });
    expect(await answers()).toEqual([]);
    expect(await answers(0)).toMatchObject([
      { what: "answered", number: 1, option: "b", name: "Right" },
    ]);
    // The page that was open since before the report has to look first.
    expect(await pressAnswer(hub, page, answerTo(before, "o2"))).toMatchObject({
      status: 409,
      payload: { code: "already-consumed" },
    });
    const change = await pressAnswer(hub, page, answerTo(card, "o2"));
    expect(change).toMatchObject({
      status: 200,
      payload: { answerNo: 2, changes: 1 },
    });
    const { answer } = await cardOf(hub, page, card.askId);
    expect(answer).toMatchObject({ you: true, option: "o2", received: false });
    expect(answer).not.toHaveProperty("reported");
    expect((await held(hub, agent, lead)).payload).toMatchObject({ unread: 1 });
    expect(await answers()).toMatchObject([
      { number: 1, answerNo: 2, changes: 1, option: "a", name: "Left" },
    ]);
    const history = await send<TopicHistory>(hub, agent, "topic.read", {
      view: "history",
      topicId,
    });
    const told = JSON.stringify(history.payload);
    expect(told.match(/"what":"answered"/g)).toHaveLength(2);
    expect(told).not.toMatch(SAID_WORDS);
    expect(await opened.rows("ask_answer")).toHaveLength(2);
  }, 60_000);

  test("the next session hears what the one before it reported", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead } = await reportedAlice(opened);
    const { payload: next } = await send<Lead>(hub, agent, "topic.write", {
      act: "lead",
      topicId: lead.topicId,
      revision: lead.revision,
      idempotencyKey: "next",
    });
    expect((await held(hub, agent, next)).payload).toMatchObject({ unread: 1 });
    const read = await send<TopicAnswers>(hub, agent, "topic.read", {
      view: "answers",
      topicId: lead.topicId,
    });
    expect(read.payload.entries).toMatchObject([
      { what: "answered", number: 1, option: "b" },
    ]);
    // No agent reads the words back, also not the one that quoted them.
    expect(JSON.stringify(read)).not.toMatch(SAID_WORDS);
  }, 60_000);

  test("a report stays unread for the sessions after it until one of them confirms it, whatever was confirmed since", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const alice = await reportedAlice(opened, questions(3));
    const { agent, page, cards } = alice;
    const { topicId } = alice.lead;
    let lead: Lead = alice.lead;
    const read = async <Reply>(view: "answers" | "resume", from?: object) =>
      (await send<Reply>(hub, agent, "topic.read", { view, topicId, ...from }))
        .payload;
    const numbers = async (from?: object) =>
      (await read<TopicAnswers>("answers", from)).entries.map(
        ({ number }) => number,
      );
    const confirm = async () => {
      const { through } = await read<TopicAnswers>("answers");
      const { term, leadKey } = lead;
      const heard = await send(hub, agent, "topic.write", {
        act: "heard",
        topicId,
        term,
        leadKey,
        through,
        idempotencyKey: `heard-${term}-${through}`,
      });
      expect(heard.status).toBe(200);
      expect(await numbers()).toEqual([]);
    };
    const current = async () => ({
      ...lead,
      revision: (await read<{ revision: number }>("resume")).revision,
    });
    /** Another session takes the lead, and is told of this many. */
    const next = async (unread: number) => {
      const { revision, term } = await current();
      const taken = await send<Lead>(hub, agent, "topic.write", {
        act: "lead",
        topicId,
        revision,
        idempotencyKey: `after-${term}`,
      });
      expect(taken.status).toBe(200);
      lead = taken.payload;
      expect((await held(hub, agent, lead)).payload).toMatchObject({ unread });
      expect(await read<object>("resume")).toMatchObject({ unread });
    };
    const [, second] = cards;
    if (!second) throw new Error("no card");
    const isReceived = async () =>
      (await cardOf(hub, page, second.askId)).answer?.received;

    // The first session reported question 1. It reads the press on question 2.
    scratch.advance(1_000);
    expect((await pressAnswer(hub, page, answerTo(second))).status).toBe(200);
    expect(await isReceived()).toBe(false);
    expect(await numbers()).toEqual([2]);
    await confirm();
    expect(await isReceived()).toBe(true);

    // The next one hears of the report, and not of the press once more. It
    // ends before it confirms anything, so the one after it hears the same.
    for (const _session of [2, 3]) {
      await next(1);
      expect(await numbers()).toEqual([1]);
      expect(await isReceived()).toBe(true);
      // Neither does the next page of the news show the press once more. Who
      // reads again from the beginning sees both.
      const { through } = await read<TopicAnswers>("answers");
      expect(await numbers({ after: through })).toEqual([]);
      expect(await numbers({ after: 0 })).toEqual([1, 2]);
    }
    // What the third one reports is news to the fourth, and question 1 is not.
    const told = await report(hub, agent, await current(), {
      answers: [right(3)],
    });
    expect(told.status).toBe(200);
    expect(await numbers()).toEqual([1]);
    await confirm();
    await hub.restart();
    await next(1);
    expect(await numbers()).toEqual([3]);
    await confirm();
    await next(0);
    expect(await numbers()).toEqual([]);
    expect(await isReceived()).toBe(true);
  }, 60_000);

  test("a report whose answer the person changed is no news to the next session, only the change is", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await reportedAlice(
      opened,
      questions(2),
    );
    const { topicId } = lead;
    // An answer to the question of the same number elsewhere changes nothing.
    const other = await asked(
      hub,
      agent,
      await newTopic(hub, agent),
      questions(1),
    );
    const same = await cardOf(hub, page, other.asked[0]?.askId ?? "");
    expect((await pressAnswer(hub, page, answerTo(same))).status).toBe(200);
    const news = async () => {
      const { payload } = await send<TopicAnswers>(hub, agent, "topic.read", {
        view: "answers",
        topicId,
      });
      return payload.entries.map((entry) => [
        entry.number,
        "option" in entry && entry.option,
      ]);
    };
    const { payload: topic } = await send<{ revision: number }>(
      hub,
      agent,
      "topic.read",
      { view: "resume", topicId },
    );
    let { revision } = topic;
    /** The next session, and how much it hears of. */
    const next = async () => {
      const { payload } = await send<Lead>(hub, agent, "topic.write", {
        act: "lead",
        topicId,
        revision,
        idempotencyKey: `at-${revision}`,
      });
      revision = payload.revision;
      const { payload: waits } = await held(hub, agent, payload);
      return { lead: payload, unread: waits.unread };
    };
    const reported = await cardOf(hub, page, cards[0]?.askId ?? "");
    scratch.advance(1_000);
    const pressed = await pressAnswer(hub, page, answerTo(reported, "o2"));
    expect(pressed.status).toBe(200);
    revision += 1;
    // Nobody confirmed the change, so it is news, and the old option is not.
    const second = await next();
    expect([second.unread, await news()]).toEqual([1, [[1, "a"]]]);
    const { status } = await send(hub, agent, "topic.write", {
      act: "heard",
      topicId,
      term: second.lead.term,
      leadKey: second.lead.leadKey,
      through: revision - 1,
      idempotencyKey: "heard",
    });
    expect(status).toBe(200);
    await hub.restart();
    const third = await next();
    expect([third.unread, await news()]).toEqual([0, []]);
  }, 60_000);

  test("the words are one erasable text beside the log, and stand nowhere else", async () => {
    using scratch = enrollmentScratch();
    const printed: string[] = [];
    const listen = (["log", "info", "warn", "error", "debug"] as const).map(
      (name) =>
        spyOn(console, name).mockImplementation((...said) => {
          printed.push(said.map((one) => Bun.inspect(one)).join(" "));
        }),
    );
    try {
      await using opened = await openTopicHub(engine, scratch);
      const { hub } = opened;
      await opened.keep();
      const { card, agent, lead } = await reportedAlice(opened, [
        ...questions(1),
        question("Q2", { act: "Merge" }),
      ]);
      // Refusals of every kind, which could give the words back.
      for (const [on, changed] of [
        [lead, {}],
        [{ ...lead, revision: 1 }, {}],
        [{ ...lead, term: 7 }, {}],
        [{ ...lead, topicId: `topic_${"0".repeat(32)}` }, {}],
        [lead, { answers: [right(2)] }],
        [lead, { answers: [right(9)] }],
        [lead, { pressed: true }],
        [lead, { answers: [right(2, { option: SAID })] }],
      ] as const) {
        const told = await report(hub, agent, on, changed);
        expect(told.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(told)).not.toMatch(SAID_WORDS);
      }
      const { entries, payloads, texts } = opened.log();
      const bytes = Buffer.concat(
        [...entries, ...payloads].flatMap((row) =>
          Object.values(row).map((value) =>
            value instanceof Uint8Array ? value : Buffer.from(String(value)),
          ),
        ),
      ).toString("latin1");
      expect(bytes).not.toMatch(SAID_WORDS);
      // The search finds what does stand there.
      expect(bytes).toContain("reported");
      const kept = texts.filter(({ bytes: text }) =>
        SAID_WORDS.test(Buffer.from(text).toString()),
      );
      expect(kept).toHaveLength(1);
      expect(kept[0]?.object_id).toStartWith("topic-text:");
      const state = await opened.state();
      expect(JSON.stringify(state)).not.toMatch(SAID_WORDS);

      await opened.rebuild();
      expect(await opened.state()).toEqual(state);
      const page = knowing(await pageOf(opened));
      expect((await cardOf(hub, page, card.askId)).answer).toEqual(card.answer);

      expect(
        await hub.anchor.purgeEvidence(hub.hub.fence, {
          objectId: kept[0]?.object_id ?? "",
          throughRevision: 1,
        }),
      ).toMatchObject({ ok: true });
      const erased = await cardOf(hub, page, card.askId);
      expect(erased.answer).toEqual({
        ...card.answer,
        reported: { from: "message", quote: null },
      } as DecisionCard["answer"]);
      expect(erased.words).not.toBeNull();
    } finally {
      for (const one of listen) one.mockRestore();
    }
    expect(printed.join("\n")).not.toMatch(SAID_WORDS);
  }, 90_000);
});

test("reports of an agent do not use up what its person may answer in an hour", async () => {
  using scratch = enrollmentScratch();
  await using opened = await openTopicHub("SQLite", scratch);
  const { hub } = opened;
  const { agent, page, lead, cards } = await askedAlice(opened);
  const [one, two] = cards;
  if (!one || !two) throw new Error("no cards");
  expect((await report(hub, agent, lead)).status).toBe(200);
  // As many reported answers as a person may give, all of this hour.
  await opened.change(`WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<${MAX_PERSON_WRITES_PER_HOUR + 1})
    INSERT INTO ask_answer SELECT p,ask_id,i,revision,content_digest,option_id,actor,reporter,how,text_digest,recorded_ms,outcome,checked_ms
    FROM ask_answer,n WHERE answer_no=1`);
  expect((await pressAnswer(hub, page, answerTo(two))).status).toBe(200);
  // Presses of the same number do.
  await opened.change("UPDATE ask_answer SET how='browser',reporter=NULL");
  const { answerNo } = await cardOf(hub, page, two.askId);
  expect(
    (await pressAnswer(hub, page, answerTo({ ...two, answerNo }, "o2"))).status,
  ).toBe(429);
  scratch.advance(HOUR + 1);
  expect((await cardsOf(hub, await pageOf(opened))).settled.length).toBe(2);
}, 60_000);
