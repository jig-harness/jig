// Scope: a topic that holds an entry from a newer Hub, after somebody went back
// to this one: its history stays readable and says that something was left out,
// what is open stays open, and nobody answers until the newer Hub is back, unless
// that Hub marked the entry: this one reads all that it changed. A damaged entry,
// and one that names no kind, are read as before. On SQLite, and on PostgreSQL where
// a test server is given.
import { strict as assert } from "node:assert";
import { describe, expect, mock, test } from "bun:test";
import * as events from "../../packages/hub/src/storage/source-events.ts";
import {
  NEWER_ENTRIES_HEADER,
  type ResumedTopic,
  type TopicAnswers,
  type TopicHistory,
  type TopicWaited,
} from "../../packages/protocol/src/topic-calls.ts";
import type { TopicPage } from "../../packages/protocol/src/topic-page.ts";
import {
  answerTo,
  askedAlice,
  cardOf,
  cardsOf,
  pageOf,
  press,
  pressAnswer,
  wordsTo,
} from "./hub-decision-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  doneOf,
  pressDone,
  taskCard,
  tasksOf,
  wordsOn,
} from "./hub-task-fixture.ts";
import {
  added,
  asked,
  ENGINES,
  knowing,
  type Lead,
  led,
  newTopic,
  openTopicHub,
  questions,
  reportOf,
  send,
  type TopicHub,
  waitOf,
} from "./hub-topic-write-fixture.ts";
import { refused } from "./hub-viewer-requests.ts";

type Headers = Record<string, string>;
/** A page or a command that can say that an entry was left out. */
const telling = (headers: Headers): Headers => ({
  ...headers,
  [NEWER_ENTRIES_HEADER]: "1",
});
/** What a newer Hub could write. Nothing in it means anything here. */
const NEWER = { what: "question-held", number: 1, text: 7, version: 1 };
/** The same, marked: all that it changed stands in rows that this Hub reads. */
const MARKED = { ...NEWER, open: "stored" };

/** An entry as it stands in the store, whoever wrote it. */
async function planted(
  opened: TopicHub,
  lead: Lead,
  body: object | string = NEWER,
): Promise<Lead> {
  const { topicId } = lead;
  const [topic] = await opened.rows("topic", `topic_id='${topicId}'`);
  const revision = Number(topic?.seq) + 1;
  const text = typeof body === "string" ? body : JSON.stringify(body);
  await opened.changeNow(
    `INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
      VALUES ('work','topic-event','${topicId}',${revision},'${topicId}',
        ${Number(topic?.changed_ms)},'${text}')`,
  );
  await opened.changeNow(
    `UPDATE topic SET seq=${revision} WHERE topic_id='${topicId}'`,
  );
  return { ...lead, revision };
}
/** Writes other words over the entry, as no Hub does. */
const rewritten = (opened: TopicHub, { topicId, revision }: Lead, to: object) =>
  opened.changeNow(
    `UPDATE event_record SET body='${JSON.stringify(to)}'
      WHERE family='topic-event' AND entity='${topicId}' AND revision=${revision}`,
  );
const newerHubIsBack = (opened: TopicHub) =>
  opened.changeNow(
    `UPDATE event_record SET body='${JSON.stringify({ ...NEWER, what: "asked", term: 1 })}'
      WHERE family='topic-event' AND body LIKE '%question-held%'`,
  );

const historyOf = (
  { hub }: TopicHub,
  headers: Headers,
  { topicId }: Lead,
  changed: object = {},
) =>
  send<TopicHistory>(hub, headers, "topic.read", {
    view: "history",
    topicId,
    ...changed,
  });
const journal = async ({ hub }: TopicHub, headers: Headers, lead: Lead) => {
  const { status, payload } = await send<Lead>(hub, headers, "topic.write", {
    act: "journal",
    ...led(lead),
    text: "Measured both.",
    idempotencyKey: crypto.randomUUID(),
  });
  assert.equal(status, 200, JSON.stringify(payload));
  return { ...lead, ...payload };
};
/** Alice's topic with two questions and a task, and then the unknown entry. */
async function wentBack(opened: TopicHub) {
  const { hub } = opened;
  const { agent, page, lead: asking, cards } = await askedAlice(opened);
  const task = await added(hub, agent, asking);
  const [first, second] = cards;
  assert(first && second);
  return { agent, page, first, second, before: task as Lead, task };
}

describe.each(ENGINES)("on %s", (engine) => {
  test("the history goes on around it, and says that something was left out", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { agent, before } = await wentBack(opened);
    const told = telling(knowing(agent));
    const whole = await historyOf(opened, told, before);
    expect(whole.payload).not.toHaveProperty("leftOut");
    await journal(opened, agent, await planted(opened, before));
    const { status, payload } = await historyOf(opened, told, before);
    expect(status).toBe(200);
    expect(payload.leftOut).toBe("no-answers");
    const kinds = ["created", "asked", "task-added", "journal"];
    expect(payload.entries.map(({ what }) => String(what))).toEqual(kinds);
    // Each page of the history says it, whichever entries stand on it.
    const one = await historyOf(opened, told, before, { limit: 1 });
    expect(one.payload).toMatchObject({
      entries: [{ what: "created" }],
      more: true,
      leftOut: "no-answers",
    });
    // An older command reads on in the shape that it knows.
    const { leftOut: _said, ...known } = payload;
    const older = await historyOf(opened, knowing(agent), before);
    expect(older).toEqual({ ...older, status: 200, payload: known });
    const oldest = await historyOf(opened, agent, before);
    expect(oldest.payload).toEqual({
      ...known,
      entries: known.entries.filter(({ what }) => what !== "task-added"),
    });
  }, 60_000);

  test("an entry that names no kind is read as before, and stops no answer", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page } = await askedAlice(opened);
    for (const [body, status] of [
      ["[]", 200],
      ["5", 200],
      ["null", 200],
      ['{"version":1}', 200],
      ['{"what":null,"version":1}', 200],
      // The history takes what stands there for a kind, and finds it damaged.
      ['{"what":7,"version":1}', 500],
      ['{"what":true,"version":1}', 500],
      ['{"what":{"a":1},"version":1}', 500],
    ] as const) {
      const topic = await newTopic(hub, agent);
      const asking = await asked(hub, agent, topic, questions(2));
      const task = await added(hub, agent, asking);
      const lead = await planted(opened, task, body);
      for (const headers of [knowing(agent), telling(knowing(agent))]) {
        const read = await historyOf(opened, headers, lead);
        expect([body, read.status]).toEqual([body, status]);
        expect(read.payload).not.toHaveProperty("leftOut");
        if (status === 200)
          expect(read.payload.entries.map(({ what }) => what)).toEqual([
            "created",
            "asked",
            "task-added",
          ]);
      }
      const { topicId } = lead;
      const shown = await press(hub, telling(page), "topic.page", { topicId });
      expect([body, shown.status]).toEqual([body, 200]);
      expect(shown.payload).not.toHaveProperty("leftOut");
      const first = await cardOf(
        hub,
        telling(page),
        asking.asked[0]?.askId ?? "",
      );
      const todo = await taskCard(hub, telling(page), task.askId);
      expect([body, first.closedBy, todo.closedBy]).toEqual([body, null, null]);
      const report = reportOf(lead, {
        answers: [{ number: 2, version: 1, option: "b" }],
      });
      const taken = [
        await send(hub, agent, "topic.write", report),
        await pressAnswer(hub, page, answerTo(first)),
        await pressDone(hub, page, doneOf(todo)),
      ];
      expect([body, ...taken.map((one) => one.status)]).toEqual([
        body,
        200,
        200,
        200,
      ]);
    }
  }, 120_000);

  test("a marked entry is left out and said, and stops no answer", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, before, first, second, task } = await wentBack(opened);
    const { topicId } = before;
    const marked = await planted(opened, before, MARKED);
    const said = async (): Promise<(string | null | undefined)[]> => {
      const read = await historyOf(opened, telling(agent), before);
      const shown = await press<TopicPage>(hub, telling(page), "topic.page", {
        topicId,
      });
      const card = await cardOf(hub, telling(page), second.askId);
      const tasked = await taskCard(hub, telling(page), task.askId);
      return [
        read.payload.leftOut,
        shown.payload.leftOut,
        card.closedBy,
        tasked.closedBy,
      ];
    };
    const open = ["nothing-open", "nothing-open", null, null];
    const stopped = ["no-answers", "no-answers", "newer", "newer"];
    expect(await said()).toEqual(open);
    expect((await pressAnswer(hub, page, answerTo(first))).status).toBe(200);
    // Any other value may mean something that this Hub does not know.
    for (const mark of [
      "Stored",
      "stored ",
      "",
      "elsewhere",
      1,
      true,
      null,
      ["stored"],
      { stored: true },
    ]) {
      await rewritten(opened, marked, { ...NEWER, open: mark });
      expect([mark, ...(await said())]).toEqual([mark, ...stopped]);
      expect(await pressAnswer(hub, page, answerTo(second))).toEqual(
        refused(409, "work-stopped"),
      );
    }
    await rewritten(opened, marked, MARKED);
    expect(await said()).toEqual(open);
    // One without the mark is enough, before or after it.
    const [topic] = await opened.rows("topic", `topic_id='${topicId}'`);
    const other = await planted(opened, {
      ...before,
      revision: Number(topic?.seq),
    });
    expect(await said()).toEqual(stopped);
    await rewritten(opened, marked, NEWER);
    await rewritten(opened, other, MARKED);
    expect(await said()).toEqual(stopped);
    await rewritten(opened, marked, MARKED);
    expect(await said()).toEqual(open);
    expect((await pressAnswer(hub, page, answerTo(second))).status).toBe(200);
    const done = doneOf(await taskCard(hub, page, task.askId));
    expect((await pressDone(hub, page, done)).status).toBe(200);
  }, 120_000);

  test("what a list remembers of a topic lets no answer through", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, before, first, second, task } = await wentBack(opened);
    const { topicId } = before;
    const last = await journal(opened, agent, before);
    const done = doneOf(await taskCard(hub, page, task.askId));
    const closedBy = async () =>
      (await cardOf(hub, telling(page), first.askId)).closedBy;
    const replaced = async (revision: number) => {
      await opened.changeNow(
        `DELETE FROM event_record WHERE family='topic-event'
          AND entity='${topicId}' AND revision>=${revision}`,
      );
      await opened.changeNow(
        `UPDATE topic SET seq=${revision - 1} WHERE topic_id='${topicId}'`,
      );
      return planted(opened, { ...last, revision: revision - 1 });
    };
    const isRefused = async (lead: Lead) => {
      const stored = await opened.state();
      for (const payload of [answerTo(first), answerTo(second)])
        expect(await pressAnswer(hub, page, payload)).toEqual(
          refused(409, "work-stopped"),
        );
      expect(await pressDone(hub, page, done)).toEqual(
        refused(409, "work-stopped"),
      );
      const report = reportOf(lead, {
        answers: [{ number: 2, version: 1, option: "b" }],
      });
      expect(await send(hub, agent, "topic.write", report)).toEqual(
        refused(409, "attempt-closed"),
      );
      expect(await opened.state()).toEqual(stored);
    };
    // The list looked through everything. Then another entry stands in the place
    // of the last one, as no Hub does it: the list goes on, and no press counts.
    expect(await closedBy()).toBeNull();
    const same = await replaced(last.revision);
    expect(await closedBy()).toBeNull();
    await isRefused(same);
    // A topic that became shorter is another one, and is looked through again.
    const shorter = await replaced(before.revision);
    expect(await closedBy()).toBe("newer");
    await isRefused(shorter);
    // A Hub that starts again remembers nothing, and the card says it.
    await hub.restart(0);
    const again = telling(await pageOf(opened));
    expect((await cardOf(hub, again, first.askId)).closedBy).toBe("newer");
  }, 120_000);

  test("a damaged entry of a known kind is still a fault, and nothing left out", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, before, first } = await wentBack(opened);
    await planted(opened, before, { what: "journal", term: "x", version: 1 });
    for (const headers of [agent, telling(agent)])
      expect((await historyOf(opened, headers, before)).status).toBe(500);
    const shown = await press<TopicPage>(hub, telling(page), "topic.page", {
      topicId: before.topicId,
    });
    expect(shown.payload.leftOut).toBeUndefined();
    const card = await cardOf(hub, telling(page), first.askId);
    expect(card.closedBy).toBeNull();
  }, 60_000);

  test("an entry that is no record at all stops no list and no answer, as before", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, before, first, second, task } = await wentBack(opened);
    await planted(opened, before, '{"what":');
    for (const headers of [agent, telling(agent)])
      expect((await historyOf(opened, headers, before)).status).toBe(500);
    for (const who of [page, telling(page)]) {
      const { topicId } = before;
      const shown = await press(hub, who, "topic.page", { topicId });
      expect(shown.status).toBe(500);
      const list = await cardsOf(hub, who);
      expect(list.waiting.map(({ closedBy }) => closedBy)).toEqual([
        null,
        null,
      ]);
      expect((await tasksOf(hub, who)).waiting).toHaveLength(1);
    }
    for (const card of [first, second])
      expect((await pressAnswer(hub, page, answerTo(card))).status).toBe(200);
    const done = doneOf(await taskCard(hub, page, task.askId));
    expect((await pressDone(hub, page, done)).status).toBe(200);
  }, 60_000);

  test("a damaged entry from which the server reads no value stops no list and no answer, as before", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, before, first, second } = await wentBack(opened);
    for (const body of [
      String.raw`{"note":"a\u0000","term":1,"version":1,"what":"journal"}`,
      String.raw`{"note":"a\ud800","term":1,"version":1,"what":"journal"}`,
      String.raw`{"note":"a\uD800","term":1,"version":1,"what":"journal"}`,
      '{"term":1,"version":1,"what":1e200000}',
    ]) {
      const [topic] = await opened.rows("topic", "true");
      await planted(opened, { ...before, revision: Number(topic?.seq) }, body);
      const list = await cardsOf(hub, telling(page));
      expect(list.waiting.map(({ closedBy }) => closedBy)).toEqual([
        null,
        null,
      ]);
    }
    for (const card of [first, second])
      expect((await pressAnswer(hub, page, answerTo(card))).status).toBe(200);
  }, 60_000);

  test("what is open stays open everywhere, and the page says why it takes no answer", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, before, first, task } = await wentBack(opened);
    const look = async (lead: Lead, who: Headers) => {
      const { topicId } = lead;
      const resumed = await send<ResumedTopic>(
        hub,
        knowing(agent),
        "topic.read",
        { view: "resume", topicId },
      );
      const waited = await send<TopicWaited>(
        hub,
        knowing(agent),
        "topic.wait",
        waitOf(lead),
      );
      const shown = await press<TopicPage>(hub, who, "topic.page", { topicId });
      const { open, tasks, waiting } = resumed.payload;
      return {
        resume: { open, tasks, waiting },
        wait: [waited.payload.open, waited.payload.openTasks],
        page: shown.payload.waiting,
        inbox: (await cardsOf(hub, who)).waiting.map(({ number }) => number),
        tasks: (await tasksOf(hub, who)).waiting.map(({ number }) => number),
        closedBy: [
          (await cardOf(hub, who, first.askId)).closedBy,
          (await taskCard(hub, who, task.askId)).closedBy,
        ],
        leftOut: shown.payload.leftOut,
      };
    };
    const open = await look(before, telling(page));
    expect(open).toMatchObject({
      resume: { open: 2, tasks: { open: 1, waiting: [1] } },
      wait: [[1, 2], [1]],
      inbox: [1, 2],
      tasks: [1],
      closedBy: [null, null],
    });
    expect(open.leftOut).toBeUndefined();
    const after = await planted(opened, before);
    expect(await look(after, telling(page))).toEqual({
      ...open,
      closedBy: ["newer", "newer"],
      leftOut: "no-answers",
    });
    // An older page reads on in the shape that it knows.
    expect(await look(after, page)).toEqual(open);
  }, 60_000);

  test("nobody answers until the newer Hub is back, and then the same press counts", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, before, first, second, task } = await wentBack(opened);
    const given = answerTo(first);
    const receipt = await pressAnswer(hub, page, given);
    expect(receipt.status).toBe(200);
    const lead = await planted(opened, before);
    const [answer, done] = [
      answerTo(second),
      doneOf(await taskCard(hub, page, task.askId)),
    ];
    const report = reportOf(lead, {
      answers: [{ number: 2, version: 1, option: "b" }],
    });
    const stored = await opened.state();
    const changed = answerTo(await cardOf(hub, page, first.askId), "o2");
    for (const payload of [answer, changed])
      expect(await pressAnswer(hub, page, payload)).toEqual(
        refused(409, "work-stopped"),
      );
    expect(await pressDone(hub, page, done)).toEqual(
      refused(409, "work-stopped"),
    );
    expect(await send(hub, agent, "topic.write", report)).toEqual(
      refused(409, "attempt-closed"),
    );
    expect(await opened.state()).toEqual(stored);
    // What was recorded before stays so, for a press whose reply was lost.
    expect(await pressAnswer(hub, page, given)).toEqual(receipt);
    // Another topic of hers has nothing to do with it.
    const other = await newTopic(hub, agent);
    const asking = await asked(hub, agent, other, questions(1));
    const free = await cardOf(hub, telling(page), asking.asked[0]?.askId ?? "");
    expect(free.closedBy).toBeNull();
    expect((await pressAnswer(hub, page, answerTo(free))).status).toBe(200);
    await newerHubIsBack(opened);
    for (const payload of [answer, changed])
      expect((await pressAnswer(hub, page, payload)).status).toBe(200);
    expect((await pressDone(hub, page, done)).status).toBe(200);
  }, 60_000);

  test("words to the agent close nothing, so they still arrive", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, before, first, task } = await wentBack(opened);
    await planted(opened, before);
    const told = await press(hub, page, "decision.tell", wordsTo(first));
    expect(told.status).toBe(200);
    const about = wordsOn(await taskCard(hub, page, task.askId));
    expect((await press(hub, page, "task.tell", about)).status).toBe(200);
    const { payload } = await send<TopicAnswers>(
      hub,
      knowing(agent),
      "topic.read",
      { view: "answers", topicId: before.topicId },
    );
    expect(payload.entries.map(({ what }) => what)).toEqual([
      "own-words",
      "task-words",
    ]);
  }, 60_000);

  test("a rebuild from the permanent log brings it back, and what it says here", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    await opened.keep();
    const { agent, before, second } = await wentBack(opened);
    // The same Hub writes as a newer one would, into its store and its log.
    const real = { ...events };
    mock.module("../../packages/hub/src/storage/source-events.ts", () => ({
      ...real,
      appendEvent: (
        db: Parameters<typeof real.appendEvent>[0],
        event: Parameters<typeof real.appendEvent>[1],
      ) =>
        real.appendEvent(db, {
          ...event,
          body: { ...event.body, what: NEWER.what },
        }),
    }));
    try {
      await journal(opened, agent, before);
    } finally {
      mock.module(
        "../../packages/hub/src/storage/source-events.ts",
        () => real,
      );
    }
    const stored = await opened.state();
    const told = telling(knowing(agent));
    const shown = await historyOf(opened, told, before);
    expect(shown.payload.leftOut).toBe("no-answers");
    await opened.rebuild();
    expect(await opened.state()).toEqual(stored);
    expect((await historyOf(opened, told, before)).payload).toEqual(
      shown.payload,
    );
    const page = telling(await pageOf(opened));
    expect((await cardOf(hub, page, second.askId)).closedBy).toBe("newer");
  }, 60_000);
});
