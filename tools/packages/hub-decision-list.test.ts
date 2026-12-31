// Scope: what a person's page is told of the questions that wait: every one of
// them, however many there are and whatever happens between two parts of the
// list; whose answer it calls one that was not pressed in Jig; what they put
// aside when that file is damaged; and that nobody writes to an agent about an
// answer they have not seen. What the agent's session reads as unread is here
// too. On SQLite, and on PostgreSQL where a test server is given.
import { describe, expect, test } from "bun:test";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import {
  NOT_RECEIVED,
  statusWords,
} from "../../packages/app/src/decision-words.ts";
import { projectLogRecord } from "../../packages/hub/src/core/log-record.ts";
import { DEFECT_LOG_EVENTS } from "../../packages/hub/src/program/defect-log.ts";
import type {
  DecisionCard,
  DecisionListed,
} from "../../packages/protocol/src/decision-calls.ts";
import {
  ANSWERS_UNREAD,
  NO_CHANGES,
  type TopicAnswers,
} from "../../packages/protocol/src/topic-calls.ts";
import type { TestHub } from "./hub-enrollment-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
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
  wordsTo,
} from "./hub-decision-fixture.ts";
import {
  asBob,
  asked,
  ENGINES,
  newTopic,
  openTopicHub,
  question,
  send,
} from "./hub-topic-write-fixture.ts";
import { DAY, HOUR, refused } from "./hub-viewer-requests.ts";

/** One part of the list, after the mark that the part before gave. */
async function part(
  hub: TestHub,
  page: Record<string, string>,
  after?: string,
): Promise<DecisionListed> {
  const { status, payload } = await press<DecisionListed>(
    hub,
    page,
    "decision.list",
    after === undefined ? {} : { after },
  );
  expect({ status, payload }).toMatchObject({ status: 200 });
  return payload;
}

/** The order in which a person takes questions, told apart from the Hub's. */
function inOrder(one: DecisionCard, other: DecisionCard): number {
  const never = Number.POSITIVE_INFINITY;
  return (
    Number(other.stopped) - Number(one.stopped) ||
    (one.dueAtMs === other.dueAtMs
      ? 0
      : (one.dueAtMs ?? never) - (other.dueAtMs ?? never)) ||
    one.askedAtMs - other.askedAtMs ||
    one.number - other.number ||
    (one.askId < other.askId ? -1 : 1)
  );
}

describe.each(ENGINES)("on %s", (engine) => {
  test("every waiting question is reached, in one order, also while one of them is answered", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const soon = scratch.clock.now() + HOUR;
    // Of each five, some stand still, some are due and some share a due time.
    const five = () => [
      question("Q1"),
      question("Q2", { dueAtMs: soon }),
      question("Q3", { stopped: true }),
      question("Q4", { stopped: true, dueAtMs: soon + 1 }),
      question("Q5", { dueAtMs: soon }),
    ];
    const { agent, page, lead } = await askedAlice(opened, five());
    let leads = [
      lead,
      await asked(hub, agent, await newTopic(hub, agent), five()),
    ];
    for (let batch = 0; batch < 11; batch += 1) {
      // Some calls share a moment, so that number and name decide.
      if (batch % 3 === 0) scratch.advance(1);
      leads = await Promise.all(
        leads.map((one) => asked(hub, agent, one, five())),
      );
    }
    const first = await part(hub, page);
    expect(first.waitingInAll).toBe(120);
    expect(first.waiting).toHaveLength(50);
    expect(first.settled).toEqual([]);
    const second = await part(hub, page, first.next);
    // The question that the next mark names is answered before it is used.
    const last = second.waiting.at(-1) as DecisionCard;
    expect((await pressAnswer(hub, page, answerTo(last))).status).toBe(200);
    const third = await part(hub, page, second.next);
    expect(third).toMatchObject({ waitingInAll: 119 });
    expect(third.next).toBeUndefined();
    expect(third.settled.map(({ askId }) => askId)).toEqual([last.askId]);
    const all = [first, second, third].flatMap(({ waiting }) => waiting);
    expect(new Set(all.map(({ askId }) => askId)).size).toBe(120);
    expect(all.map(({ askId }) => askId)).toEqual(
      all.toSorted(inOrder).map(({ askId }) => askId),
    );
    // A mark is a place and opens nothing: Bob gets his own list with it.
    const bob = await part(hub, await bobsPage(opened), first.next);
    expect(bob).toMatchObject({ waiting: [], waitingInAll: 0, settled: [] });
    for (const after of ["", "2.-.1.1.x", `${first.next}0`])
      expect(await press(hub, page, "decision.list", { after })).toMatchObject({
        status: 400,
      });
  }, 120_000);

  test("a mark whose question closed meanwhile leads to every question that is left", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const five = Array.from({ length: 5 }, (_, at) => question(`Q${at}`));
    const { agent, page, lead } = await askedAlice(opened, five);
    let leads = [lead];
    for (let more = 0; more < 3; more += 1)
      leads.push(await asked(hub, agent, await newTopic(hub, agent), five));
    for (let batch = 0; batch < 8; batch += 1)
      leads = await Promise.all(
        leads.map((one) => asked(hub, agent, one, five)),
      );
    // Nothing is due and nothing stands still, so all 180 are one group.
    const seen = new Set<string>();
    const gone: string[] = [];
    let after: string | undefined;
    let parts = 0;
    for (; parts < 20; parts += 1) {
      const { waiting, next } = await part(hub, page, after);
      for (const one of waiting) seen.add(one.askId);
      if (next === undefined) break;
      const last = waiting.at(-1) as DecisionCard;
      if (gone.length < 3) {
        await opened.changeNow(
          `UPDATE topic SET state='frozen' WHERE topic_id='${last.topicId}'`,
        );
        gone.push(last.topicId);
      }
      after = next;
    }
    const left = await opened.rows(
      "ask",
      `topic_id NOT IN (${gone.map((id) => `'${id}'`).join()})`,
    );
    expect(left.filter((row) => !seen.has(String(row.ask_id)))).toEqual([]);
    expect(parts).toBeLessThan(8);
  }, 120_000);

  test("the time of a question is exact only for whoever led when it was asked", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const list = Array.from({ length: 5 }, (_, at) => question(`Q${at}`));
    const { agent, lead, cards } = await askedAlice(opened, list);
    let last = lead;
    for (let batch = 0; batch < 10; batch += 1)
      last = await asked(hub, agent, last, list);
    const [card] = cards as [DecisionCard];
    const atMs = card.askedAtMs;
    const day = atMs - (atMs % DAY);
    expect(day).not.toBe(atMs);
    scratch.advance(60_000);
    await bobsPage(opened);
    await askBobToo(opened, lead.topicId, card.askId);
    const bob = await numberOf(opened, principalOfBob);
    // Alice's agent asked all of them, and Bob is asked them now, but for one.
    await opened.change(`UPDATE ask SET assignee='${bob}' WHERE number<>30`);
    const bobs = await part(hub, await pageOf(opened, asBob));
    expect(bobs.waiting).toHaveLength(50);
    expect(new Set(bobs.waiting.map((one) => one.askedAtMs))).toEqual(
      new Set([day]),
    );
    expect(bobs.next).toBeDefined();
    expect(JSON.stringify(bobs)).not.toContain(String(atMs));
    // The place in the list is found all the same.
    const rest = await part(hub, await pageOf(opened, asBob), bobs.next);
    expect(rest.waiting).toHaveLength(4);
    // Bob led when this one was asked. That Alice owns the topic does not give
    // her his time.
    await opened.change(
      `INSERT INTO topic_lead (p,topic_id,term,principal,session_id,key_digest,seen_seq,taken_ms,ended_ms,ended_why)
        SELECT p,topic_id,2,'${bob}','session:${"3".repeat(32)}',key_digest,0,taken_ms,taken_ms,'released' FROM topic_lead
        WHERE topic_id='${lead.topicId}' AND term=1`,
    );
    await opened.change(`UPDATE ask SET term=2 WHERE ask_id='${card.askId}'`);
    const alice = await pageOf(opened);
    const [, other] = cards as [DecisionCard, DecisionCard];
    expect((await cardOf(hub, alice, card.askId)).askedAtMs).toBe(day);
    expect((await cardOf(hub, alice, other.askId)).askedAtMs).toBe(atMs);
    const his = await pageOf(opened, asBob);
    expect((await cardOf(hub, his, card.askId)).askedAtMs).toBe(atMs);
    // A hidden question and an absent one are the same place, which leaves out
    // nothing: all that is due with them or later.
    const [hidden] = await opened.rows("ask", "number=30");
    const whole = await part(hub, his);
    for (const id of [String(hidden?.ask_id), `ask_${"0".repeat(32)}`]) {
      expect(await part(hub, his, `0.-.${id}`)).toEqual(whole);
      expect(await part(hub, his, `0.${atMs}.${id}`)).toEqual(whole);
      expect(await part(hub, his, `1.-.${id}`)).toEqual(whole);
    }
  }, 60_000);

  test("an answer that the person did not press in Jig never reads as theirs", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, cards } = await askedAlice(opened);
    // With a name, one that should not be told would show.
    await hub.viewers.openSession(principalOfAlice, {
      groups: [],
      profile: { displayName: "Ada" },
    });
    const [pressed, reported] = cards as [DecisionCard, DecisionCard];
    for (const card of [pressed, reported])
      await pressAnswer(hub, page, answerTo(card));
    const own = await cardOf(hub, page, reported.askId);
    // A later release writes such a row. This one can meet it on the way back.
    await opened.changeNow(
      `UPDATE ask_answer SET how='reported',reporter='session:${"2".repeat(32)}' WHERE ask_id='${reported.askId}'`,
    );
    const now = scratch.clock.now();
    const today = now - (now % DAY);
    const somebodys = await cardOf(hub, page, reported.askId);
    expect(somebodys).toEqual({
      ...own,
      answer: { ...own.answer, you: false, name: null, atMs: today },
    } as DecisionCard);
    // On a card opened now, on one that stood open, and after a press that lost.
    const says = (seen: number, late: boolean) =>
      statusWords(
        {
          read: seen ? somebodys : reported,
          latest: somebodys,
          absent: false,
          seen,
          pick: "o1",
          words: "",
          sending: false,
          late,
          said: undefined,
          lost: [],
          found: 0,
        },
        now,
      );
    const answered = "Somebody answered this today.";
    expect([says(1, false), says(0, false), says(0, true)]).toEqual([
      `${answered} ${NOT_RECEIVED}`,
      `${answered} ${NOT_RECEIVED}`,
      `${answered} Your answer was not recorded.`,
    ]);
    const { settled } = await cardsOf(hub, page);
    expect(
      settled.map(({ askId, answer }) => [askId, answer?.you, answer?.atMs]),
    ).toEqual(
      expect.arrayContaining([
        [pressed.askId, true, now],
        [reported.askId, false, today],
      ]),
    );
  }, 60_000);

  test("a damaged file of what was put aside hides no question, and the page and the operator hear of it", async () => {
    using scratch = enrollmentScratch();
    const defects: string[] = [];
    await using opened = await openTopicHub(engine, scratch, {
      onDefect: (phase) => defects.push(phase),
    });
    const { hub } = opened;
    const { page, cards } = await askedAlice(opened);
    const [card] = cards as [DecisionCard];
    const later = { askId: card.askId, later: true };
    const file = `${hub.config.databasePath}.topics`;
    expect((await press(hub, page, "decision.later", later)).status).toBe(200);
    expect(await cardsOf(hub, page)).not.toHaveProperty("asideUnknown");
    const damages = [
      () => writeFileSync(file, "this is no database ".repeat(400)),
      () => chmodSync(file, 0),
    ];
    for (const damage of damages) {
      defects.length = 0;
      damage();
      for (let look = 0; look < 2; look += 1) {
        const listed = await cardsOf(hub, page);
        expect(listed).toMatchObject({ asideUnknown: true, waitingInAll: 2 });
        expect(listed.waiting.map(({ laterUntilMs }) => laterUntilMs)).toEqual([
          null,
          null,
        ]);
      }
      expect(defects).toEqual(["later-questions"]);
      // The operator's log keeps the name of the phase.
      const fields = { phase: String(defects[0]) };
      expect(
        projectLogRecord(
          { level: "error", event: "hub.defect", fields },
          1,
          DEFECT_LOG_EVENTS,
        ),
      ).toMatchObject({ entry: { fields }, droppedFields: 0 });
      expect(await press(hub, page, "decision.later", later)).toMatchObject({
        status: 503,
      });
      // The operator deletes it, and it is made anew.
      rmSync(file);
      expect(await cardsOf(hub, page)).not.toHaveProperty("asideUnknown");
      expect((await press(hub, page, "decision.later", later)).status).toBe(
        200,
      );
    }
  }, 60_000);

  test("words and a request about an answer need a look at it, and change nothing of it", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { cards, lead } = await askedAlice(opened);
    const [card] = cards as [DecisionCard];
    await bobsPage(opened);
    await askBobToo(opened, lead.topicId, card.askId);
    const page = await pageOf(opened);
    const bob = await pageOf(opened, asBob);
    expect((await pressAnswer(hub, bob, answerTo(card))).status).toBe(200);
    // Alice's page still shows the question as open.
    const { text: _text, ...rest } = wordsTo(card);
    const before = await opened.state();
    const entries = opened.log().entries.length;
    for (const said of [wordsTo(card), { ...rest, act: "explain" }])
      expect(await press(hub, page, "decision.tell", said)).toEqual(
        refused(409, "already-consumed"),
      );
    expect(await opened.state()).toEqual(before);
    expect(opened.log().entries).toHaveLength(entries);
    const seen = await cardOf(hub, page, card.askId);
    expect(seen).toMatchObject({ answerNo: 1, answer: { you: false } });
    const words = wordsTo(seen);
    const told = await press(hub, page, "decision.tell", words);
    expect(told.status).toBe(200);
    expect(await cardOf(hub, page, card.askId)).toEqual(seen);
    // A repeat of the same press gets its receipt after a newer answer too.
    expect(
      (await pressAnswer(hub, bob, answerTo(seen, "o2"))).payload,
    ).toMatchObject({ answerNo: 2 });
    expect(await press(hub, page, "decision.tell", words)).toEqual(told);
  }, 60_000);

  test("a resume without a change still says how many answers are unread", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await askedAlice(opened);
    for (const card of cards)
      expect((await pressAnswer(hub, page, answerTo(card))).status).toBe(200);
    const { topicId, term, leadKey } = lead;
    const resume = (since?: number) =>
      send(hub, agent, "topic.read", {
        view: "resume",
        topicId,
        ...(since === undefined ? {} : { since }),
      });
    const { payload } = await resume();
    expect(payload).toMatchObject({ view: "resume", unread: 2 });
    const { revision } = payload as unknown as { revision: number };
    expect((await resume(revision)).payload).toMatchObject({
      view: "unchanged",
      say: ANSWERS_UNREAD,
      unread: 2,
    });
    const read = await send<TopicAnswers>(hub, agent, "topic.read", {
      view: "answers",
      topicId,
    });
    const heard = await send(hub, agent, "topic.write", {
      act: "heard",
      topicId,
      term,
      leadKey,
      through: read.payload.through,
      idempotencyKey: "heard",
    });
    expect(heard.status).toBe(200);
    // Hearing of an answer is no news of the topic, so its revision stands.
    expect((await resume(revision)).payload).toMatchObject({
      view: "unchanged",
      revision,
      say: NO_CHANGES,
      unread: 0,
    });
  }, 60_000);
});
