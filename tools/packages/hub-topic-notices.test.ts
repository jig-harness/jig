// Scope: the notices that tell a person's devices that an agent's questions
// wait, from the call that asks to what a device decrypts: who gets one, when
// and in which words, what a restart, an answer and a repeat change, and when a
// device of somebody who has only topics loses its place. On SQLite, and on
// PostgreSQL where a test server is given.
import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import {
  PUSH_EVENT_KINDS,
  type PushConfigReply,
  type PushNotificationPayload,
  QUESTION_NOTICES_HEADER,
  questionNotice,
  TASKS_PATH,
  taskNotice,
} from "../../packages/protocol/src/web-push.ts";
import { HubStorageError } from "../../packages/hub/src/storage/connection.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { pushStorePath } from "../../packages/hub/src/push/store.ts";
import {
  answerTo,
  askBobToo,
  askedAlice,
  bobsPage,
  cardOf,
  numberOf,
  press,
  pressAnswer,
  principalOfAlice,
  principalOfBob,
} from "./hub-decision-fixture.ts";
import { finish } from "./hub-task-fixture.ts";
import { enrollmentScratch, type Scratch } from "./hub-enrollment-fixture.ts";
import {
  knowing,
  report,
  right,
  SAID_WORDS,
} from "./hub-topic-report-fixture.ts";
import {
  added,
  AGENT,
  asBob,
  asked,
  aTask,
  ENGINES,
  led,
  newTopic,
  openTopicHub,
  question,
  questions,
  send,
  tokenOf,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";
import {
  ask,
  browser,
  frame,
  HOUR,
  refused,
  terms,
} from "./hub-viewer-requests.ts";
import {
  BOB,
  decryptPush,
  keepReadyPull,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
  sendWaits,
} from "./hub-web-push-fixture.ts";
import { FORGE, WIDGETS } from "./hub-work-fixture.ts";

const MINUTE = 60_000;
const NEW_PAGE = { [QUESTION_NOTICES_HEADER]: "1" };
const device = makeDevice();

/** A Hub whose push service keeps what it is given. Nothing goes out by itself
 * within a test: each pass is a `flush`. */
async function openPhones(
  engine: string,
  scratch: Scratch,
  options: Pick<
    NonNullable<Parameters<typeof openTopicHub>[2]>,
    "onDefect" | "repositories"
  > = {},
) {
  const sent: {
    readonly to: string;
    readonly payload: PushNotificationPayload;
  }[] = [];
  const service: { status: number; whileSending(): Promise<void> } = {
    status: 201,
    whileSending: () => Promise.resolve(),
  };
  const opened = await openTopicHub(engine, scratch, {
    ...options,
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: async () => {
        await service.whileSending();
        return await PUBLIC_DNS();
      },
      coalesceMs: HOUR,
      sendRaw: async ({ pinned, body }) => {
        if (service.status === 201)
          sent.push({
            to: pinned.url.pathname,
            payload: decryptPush(body, device),
          });
        return { status: service.status, retryAfterHeader: null };
      },
    },
  });
  const { hub } = opened;
  return {
    opened,
    hub,
    sent,
    service,
    /** Title and first line of all that a device was shown so far. */
    said: () =>
      sent.map(({ payload }) =>
        payload.questions
          ? (payload.path === TASKS_PATH ? taskNotice : questionNotice)(
              payload.questions,
            ).title
          : undefined,
      ),
    pass: () => pushOf(hub).flush(),
    devices: (who = principalOfAlice) => pushOf(hub).store.countForViewer(who),
    [Symbol.asyncDispose]: () => opened[Symbol.asyncDispose](),
  };
}

const wish = (
  hub: TopicHub["hub"],
  page: Record<string, string>,
  name = "phone",
  eventKinds: readonly string[] = ["topic-questions"],
  isNew = true,
) =>
  ask(
    hub,
    "feed",
    "/feed/push/subscribe",
    { ...page, ...(isNew ? NEW_PAGE : {}) },
    frame("push.subscribe", {
      endpoint: `https://fcm.googleapis.com/${name}`,
      keys: device.keys,
      eventKinds,
    }),
  );
const settings = async (
  hub: TopicHub["hub"],
  page: Record<string, string>,
  isNew = true,
  name = "phone",
) => {
  const { status, payload } = await ask(
    hub,
    "feed",
    "/feed/push/config",
    { ...page, ...(isNew ? NEW_PAGE : {}) },
    frame("push.config", { endpoint: `https://fcm.googleapis.com/${name}` }),
  );
  expect(status).toBe(200);
  return payload as unknown as PushConfigReply["payload"];
};

describe.each(ENGINES)("on %s", (engine) => {
  test("three questions of one call are one notice, also after a repeat and a restart in between", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { hub, sent, said, pass } = phones;
    const agent = await tokenOf(hub, AGENT);
    expect((await wish(hub, agent.page)).status).toBe(200);
    const topic = await newTopic(hub, agent.headers);
    scratch.advance(1_000);
    const call = {
      ...led(topic),
      idempotencyKey: "three",
      questions: questions(3),
    };
    const words = [spyOn(console, "error"), spyOn(console, "log")];
    try {
      const first = await send(hub, agent.headers, "decision.ask", call);
      expect(first.status).toBe(200);
      expect(sent).toEqual([]);
      await hub.restart();
      const again = await send(hub, agent.headers, "decision.ask", call);
      expect(again).toEqual(first);
      await pass();
      await pass();
      await hub.restart();
      await pass();
      expect(said()).toEqual(["3 questions wait"]);

      // All that leaves the Hub: a number, and where a press leads.
      const [notice] = sent;
      expect(notice?.payload).toEqual({
        ...notice?.payload,
        kind: "topic-questions",
        path: "/#inbox?tab=decisions",
        questions: { count: 3, late: false },
      } as PushNotificationPayload);
      const told = [
        JSON.stringify(sent),
        ...words.flatMap(({ mock }) => mock.calls.flat().map(String)),
      ].join("\n");
      for (const secret of ["shelf", "Which way", "Left", "Q1", "alice"])
        expect(told.toLowerCase()).not.toContain(secret.toLowerCase());
    } finally {
      for (const spy of words) spy.mockRestore();
    }
  });

  test("nothing is said of what was answered, put aside or taken back before the notice goes out", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openPhones(engine, scratch);
    const { hub, sent, said, pass, service } = opened;
    const { page, agent, lead, cards } = await askedAlice(
      opened.opened,
      questions(1),
    );
    // What waited before the device wanted to hear of questions is no news.
    scratch.advance(1);
    expect((await wish(hub, page)).status).toBe(200);
    await pass();
    expect(sent).toEqual([]);

    scratch.advance(1_000);
    const second = await asked(hub, agent, lead, questions(3, 2));
    const [two, three] = await Promise.all(
      second.asked.map(({ askId }) => cardOf(hub, page, askId)),
    );
    if (!cards[0] || !two || !three) throw new Error("no card");
    expect((await pressAnswer(hub, page, answerTo(two))).status).toBe(200);
    const aside = { askId: three.askId, later: true };
    expect((await press(hub, page, "decision.later", aside)).status).toBe(200);
    await pass();
    expect(said()).toEqual(["1 question waits"]);

    // The last one is answered while the push service keeps the Hub waiting.
    scratch.advance(1_000);
    const now = { ...second, revision: second.revision + 1 };
    const third = await asked(hub, agent, now, [question("Q5")]);
    const last = await cardOf(hub, page, third.asked[0]?.askId ?? "");
    service.status = 500;
    await pass();
    service.status = 201;
    expect((await pressAnswer(hub, page, answerTo(last))).status).toBe(200);
    scratch.advance(10 * MINUTE);
    await pass();
    expect(said()).toEqual(["1 question waits"]);
  });

  test("an answer while the Hub reaches for the push service changes or stops the notice", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { hub, said, pass, service } = phones;
    const agent = await tokenOf(hub, AGENT);
    await wish(hub, agent.page);
    const topic = await newTopic(hub, agent.headers);
    scratch.advance(1_000);
    const two = await asked(hub, agent.headers, topic, questions(2));
    const cards = await Promise.all(
      two.asked.map(({ askId }) => cardOf(hub, agent.page, askId)),
    );
    /** Sends once more, and this question is answered on the way. */
    const passWhile = async (card = cards[0]) => {
      let isAnswered = false;
      service.whileSending = async () => {
        if (isAnswered || !card) return;
        isAnswered = true;
        const reply = await pressAnswer(hub, agent.page, answerTo(card));
        expect(reply.status).toBe(200);
      };
      scratch.advance(10 * MINUTE);
      await pass();
      service.whileSending = () => Promise.resolve();
      expect(isAnswered).toBe(true);
    };
    await passWhile();
    expect(said()).toEqual(["1 question waits"]);

    const now = { ...two, revision: two.revision + 1 };
    const more = await asked(hub, agent.headers, now, questions(1, 3));
    await passWhile(await cardOf(hub, agent.page, more.asked[0]?.askId ?? ""));
    scratch.advance(10 * MINUTE);
    await pass();
    expect(said()).toEqual(["1 question waits"]);
  });

  test.each([
    "all is answered",
    "the person leaves the topic",
    "the right ends",
  ] as const)(
    "in each wait before the send, %s, and nothing goes out",
    async (what) => {
      using scratch = enrollmentScratch();
      await using phones = await openPhones(engine, scratch);
      const { opened, hub, said, pass, service } = phones;
      const agent = await tokenOf(hub, AGENT);
      await wish(hub, agent.page);
      let lead = await newTopic(hub, agent.headers);
      const alice = await numberOf(opened, principalOfAlice);
      const act = async (askId: string) => {
        if (what === "all is answered") {
          const card = await cardOf(hub, agent.page, askId);
          const { status } = await pressAnswer(hub, agent.page, answerTo(card));
          expect(status).toBe(200);
        } else if (what === "the right ends") {
          await hub.admin.allowViewer({ ...terms, repositories: [] });
          await opened.changeNow(
            `DELETE FROM topic_member WHERE principal='${alice}'`,
          );
        } else
          await opened.changeNow(
            `DELETE FROM topic_member WHERE topic_id='${lead.topicId}'`,
          );
      };
      const { found, passWith } = sendWaits();
      service.whileSending = async () => found();
      scratch.advance(1_000);
      lead = await asked(hub, agent.headers, lead, questions(1));
      const waits = await passWith(hub, 0);
      expect(said()).toEqual(["1 question waits"]);
      expect(waits).toBeGreaterThan(0);
      if (what === "all is answered") {
        for (let number = 1; number <= waits; number += 1) {
          scratch.advance(1_000);
          const next = await asked(
            hub,
            agent.headers,
            lead,
            questions(1, number + 1),
          );
          const askId = next.asked[0]?.askId ?? "";
          expect(await passWith(hub, number, () => act(askId))).toBe(number);
          lead = { ...next, revision: next.revision + 1 };
        }
      } else {
        // What ends here ends for good, so only the last wait is held.
        scratch.advance(1_000);
        lead = await asked(hub, agent.headers, lead, questions(1, 2));
        expect(await passWith(hub, waits, () => act(""))).toBe(waits);
      }
      scratch.advance(10 * MINUTE);
      await pass();
      expect(said()).toEqual(["1 question waits"]);
    },
  );

  test("what was asked in the moment of switching on is old, and what comes after it is news", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { hub, said, pass } = phones;
    const agent = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, agent.headers);
    const dueAtMs = scratch.clock.now() + 30 * MINUTE;
    const before = await asked(hub, agent.headers, topic, [
      question("Q1", { dueAtMs }),
      question("Q2"),
    ]);
    // The clock stands still, so all of this has one time.
    expect((await wish(hub, agent.page)).status).toBe(200);
    await pass();
    expect(said()).toEqual([]);
    await asked(hub, agent.headers, before, questions(3, 3));
    // Another choice on a device that hears of questions makes none of them old.
    const more = ["need-parked", "topic-questions"];
    expect((await wish(hub, agent.page, "phone", more)).status).toBe(200);
    await pass();
    expect(said()).toEqual(["3 questions wait"]);
    // Its time passes later, and that is news.
    scratch.advance(31 * MINUTE);
    await pass();
    expect(said()).toEqual([
      "3 questions wait",
      "1 question waits past its time",
    ]);
  });

  test("while the Hub cannot read what was put aside or who somebody is, nothing old is told as news", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { opened, hub, said, pass } = phones;
    const { page, agent, lead } = await askedAlice(opened, questions(1));
    const unknown = spyOn(hub.hub, "findTopicPerson").mockResolvedValue({
      ok: false,
      code: "unavailable",
    });
    expect(await wish(hub, page)).toMatchObject({
      payload: { code: "recovery-paused" },
    });
    unknown.mockRestore();
    expect((await wish(hub, page)).status).toBe(200);

    scratch.advance(1_000);
    const { asked: aside } = await asked(hub, agent, lead, [question("Q2")]);
    const [{ askId } = { askId: "" }] = aside;
    const later = { askId, later: true };
    expect((await press(hub, page, "decision.later", later)).status).toBe(200);
    const file = `${hub.config.databasePath}.topics`;
    {
      using other = new Database(file);
      other.run("BEGIN EXCLUSIVE");
      await pass();
      expect(said()).toEqual([]);
    }
    await pass();
    expect(said()).toEqual([]);
    // A damaged file never comes back, and the Inbox shows all of them then.
    writeFileSync(file, "no database ".repeat(400));
    await pass();
    expect(said()).toEqual(["1 question waits"]);
  });

  test("a task is told once when it is handed over, at its time and when it opens again", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openPhones(engine, scratch);
    const { hub, sent, said, pass } = opened;
    const agent = await tokenOf(hub, AGENT);
    await wish(hub, agent.page);
    const topic = await newTopic(hub, agent.headers);
    scratch.advance(1_000);
    const dueAtMs = scratch.clock.now() + HOUR / 2;
    const lead = await added(hub, agent.headers, topic, aTask({ dueAtMs }));
    await pass();
    await hub.restart();
    await pass();
    expect(said()).toEqual(["1 task waits for you"]);
    expect(sent[0]?.payload).toMatchObject({
      kind: "topic-questions",
      path: "/#inbox?tab=tasks",
      questions: { count: 1, late: false },
    });
    // No word of the task leaves the Hub.
    expect(JSON.stringify(sent)).not.toMatch(/vault|paste/i);
    scratch.advance(HOUR / 2 + 1_000);
    await pass();
    await pass();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.payload.questions).toEqual({ count: 1, late: true });

    const { askId } = lead;
    await finish(hub, await browser(hub), askId);
    await pass();
    expect(sent).toHaveLength(2);
    const { payload } = await send<{ revision: number }>(
      hub,
      agent.headers,
      "topic.read",
      { view: "resume", topicId: topic.topicId },
    );
    const again = await send(hub, agent.headers, "task.write", {
      ...led({ ...lead, revision: payload.revision }),
      act: "reopen",
      number: 1,
      reason: "It is not done.",
      idempotencyKey: "again",
    });
    expect(again.status).toBe(200);
    await pass();
    await pass();
    expect(sent).toHaveLength(3);
    // One that is done before the notice goes out is told to nobody.
    const other = await added(hub, agent.headers, {
      ...lead,
      revision: payload.revision + 1,
    });
    await finish(hub, await browser(hub), other.askId);
    await pass();
    expect(sent).toHaveLength(3);
  });

  test("a question whose time passes is told once more, unless it is answered", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openPhones(engine, scratch);
    const { hub, said, pass } = opened;
    const agent = await tokenOf(hub, AGENT);
    await wish(hub, agent.page);
    const topic = await newTopic(hub, agent.headers);
    scratch.advance(1_000);
    const dueAtMs = scratch.clock.now() + 30 * MINUTE;
    const both = await asked(hub, agent.headers, topic, [
      question("Q1", { dueAtMs }),
      question("Q2", { dueAtMs }),
    ]);
    await pass();
    scratch.advance(29 * MINUTE);
    await pass();
    expect(said()).toEqual(["2 questions wait"]);
    const card = await cardOf(hub, agent.page, both.asked[0]?.askId ?? "");
    expect((await pressAnswer(hub, agent.page, answerTo(card))).status).toBe(
      200,
    );
    await hub.restart();
    scratch.advance(2 * MINUTE);
    await pass();
    await hub.restart();
    await pass();
    expect(said()).toEqual([
      "2 questions wait",
      "1 question waits past its time",
    ]);
  });

  test("a reported answer is told once, to its person alone, without a word of it", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { opened, hub, sent, said, pass, service } = phones;
    const { page, agent, lead, cards } = await askedAlice(opened, questions(5));
    const bob = await bobsPage(opened);
    scratch.advance(1);
    await wish(hub, page);
    await wish(hub, page, "laptop", ["pr-ready"]);
    await wish(hub, bob, "bob");
    await askBobToo(opened, lead.topicId, cards[0]?.askId ?? "");
    scratch.advance(1_000);
    const first = await report(hub, agent, lead, {
      answers: [right(1), right(2), right(3)],
    });
    expect(first.status).toBe(200);
    // She changes one of them before the notice goes out.
    const card = await cardOf(hub, knowing(page), cards[1]?.askId ?? "");
    expect((await pressAnswer(hub, page, answerTo(card, "o2"))).status).toBe(
      200,
    );
    await pass();
    await hub.restart();
    await pass();
    expect(said()).toEqual(["An agent reported 2 of your answers"]);
    expect(sent[0]).toMatchObject({
      to: "/phone",
      payload: {
        path: "/#inbox?tab=decisions",
        questions: { count: 2, late: false, reported: true },
      },
    });
    expect(JSON.stringify(sent)).not.toMatch(SAID_WORDS);

    // The next one is changed while the Hub reaches for the push service.
    scratch.advance(1_000);
    const { revision } = first.payload;
    const next = { ...lead, revision: revision + 1 };
    const second = await report(hub, agent, next, { answers: [right(4)] });
    expect(second.status).toBe(200);
    const four = await cardOf(hub, knowing(page), cards[3]?.askId ?? "");
    let isChanged = false;
    service.whileSending = async () => {
      if (isChanged) return;
      isChanged = true;
      await pressAnswer(hub, page, answerTo(four, "o2"));
    };
    await pass();
    expect(isChanged).toBe(true);
    await pass();
    expect(said()).toHaveLength(1);
  });

  test("reports of one moment are all told, and those of one pass in one notice", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { opened, hub, sent, said, pass } = phones;
    const { page, agent, lead } = await askedAlice(opened, questions(5));
    scratch.advance(1);
    await wish(hub, page);
    scratch.advance(1_000);
    let { revision } = lead;
    const tell = async (...numbers: number[]) => {
      const told = await report(
        hub,
        agent,
        { ...lead, revision },
        { answers: numbers.map((number) => right(number)) },
      );
      expect(told.status).toBe(200);
      ({ revision } = told.payload);
    };
    // The clock stands still, and a pass comes between them.
    await tell(1);
    await pass();
    // What was reported in the moment of switching on is old for that device.
    await wish(hub, page, "laptop");
    await tell(2);
    await pass();
    await hub.restart();
    await pass();
    const one = "An agent reported your answer";
    expect(said()).toEqual([one, one, one]);
    expect(sent.map(({ to }) => to).sort()).toEqual([
      "/laptop",
      "/phone",
      "/phone",
    ]);

    sent.length = 0;
    await tell(3, 4);
    await tell(5);
    await pass();
    await pass();
    const three = "An agent reported 3 of your answers";
    expect(said()).toEqual([three, three]);
  });

  test("only the person asked hears of it, and only a device that chose it", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openPhones(engine, scratch);
    const { hub, sent, pass } = opened;
    const agent = await tokenOf(hub, AGENT);
    const older = PUSH_EVENT_KINDS.filter((kind) => kind !== "topic-questions");
    await wish(hub, agent.page, "alice-phone");
    await wish(hub, agent.page, "alice-laptop", older);
    const bob = await bobsPage(opened.opened);
    await wish(hub, bob, "bob-phone");
    const topic = await newTopic(hub, agent.headers);
    scratch.advance(1_000);
    const lead = await asked(hub, agent.headers, topic, questions(2));
    await askBobToo(opened.opened, lead.topicId, lead.asked[1]?.askId ?? "");
    await pass();
    expect(
      sent
        .map(({ to, payload }) => [to, payload.questions?.count])
        .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
    ).toEqual([
      ["/alice-phone", 1],
      ["/bob-phone", 1],
    ]);
  });

  test("somebody without a repository keeps a device as long as they belong to a topic", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { opened, hub, said, pass, devices } = phones;
    const { page, agent, lead } = await askedAlice(opened, questions(1));
    scratch.advance(1);
    expect((await wish(hub, page)).status).toBe(200);
    await hub.admin.allowViewer({ ...terms, repositories: [] });
    expect(devices()).toBe(1);
    // The page of somebody who has only topics can turn notices on as well.
    const narrow = await browser(hub);
    expect((await wish(hub, narrow)).status).toBe(200);
    expect((await wish(hub, narrow, "tablet")).status).toBe(200);
    scratch.advance(1_000);
    const more = await asked(hub, agent, lead, questions(2, 2));
    await pass();
    expect(said()).toEqual(["2 questions wait", "2 questions wait"]);

    // Bob reads nothing and is in no topic, so he can leave no device here.
    await hub.admin.allowViewer({ ...terms, viewer: BOB, repositories: [] });
    expect(await wish(hub, await browser(hub, asBob), "bob")).toEqual(
      refused(403, "outside-scope"),
    );

    // The last topic is gone, and with it the devices.
    scratch.advance(1_000);
    await asked(hub, agent, more, [question("Q4")]);
    const alice = await numberOf(opened, principalOfAlice);
    await opened.changeNow(
      `DELETE FROM topic_member WHERE principal='${alice}'`,
    );
    await pass();
    expect(devices()).toBe(0);
    expect(said()).toHaveLength(2);
  });

  test("a right that ends while the Hub reaches for the push service stops the notice", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { opened, hub, sent, pass, devices, service } = phones;
    const { page, agent, lead } = await askedAlice(opened, questions(1));
    scratch.advance(1);
    expect((await wish(hub, page)).status).toBe(200);
    scratch.advance(1_000);
    await asked(hub, agent, lead, questions(2, 2));
    // They still belong to the topic, and both questions still wait for them.
    let isNarrowed = false;
    service.whileSending = async () => {
      if (isNarrowed) return;
      isNarrowed = true;
      await hub.admin.allowViewer({ ...terms, capabilities: ["work.operate"] });
    };
    await pass();
    expect(isNarrowed).toBe(true);
    expect(sent).toEqual([]);
    await pass();
    expect(sent).toEqual([]);
    expect(devices()).toBe(0);
  });

  test("a frozen topic keeps the device of somebody without a repository, a deleted one does not", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { opened, hub, pass, devices } = phones;
    const { page, lead } = await askedAlice(opened, questions(1));
    expect((await wish(hub, page)).status).toBe(200);
    await hub.admin.allowViewer({ ...terms, repositories: [] });
    const becomes = (state: string) =>
      opened.changeNow(
        `UPDATE topic SET state='${state}' WHERE topic_id='${lead.topicId}'`,
      );
    await becomes("frozen");
    await pass();
    expect(devices()).toBe(1);
    await becomes("deleted");
    await pass();
    expect(devices()).toBe(0);
  });

  test("whoever loses the last repository and is in no topic has no device once the administrator has the answer", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { hub, devices } = phones;
    const page = await browser(hub);
    expect((await wish(hub, page, "phone", ["pr-ready"])).status).toBe(200);
    expect(devices()).toBe(1);
    await hub.admin.allowViewer({ ...terms, repositories: [] });
    // No pass ran in between.
    expect(devices()).toBe(0);
  });

  test("access that ends takes the devices along, whatever topics there are", async () => {
    using scratch = enrollmentScratch();
    await using phones = await openPhones(engine, scratch);
    const { opened, hub, sent, pass, devices } = phones;
    const { page, agent, lead } = await askedAlice(opened, questions(1));
    await hub.admin.allowViewer({ ...terms, viewer: BOB, repositories: [] });
    const bob = await bobsPage(opened);
    expect((await wish(hub, page)).status).toBe(200);
    expect((await wish(hub, bob, "bob")).status).toBe(200);
    scratch.advance(1_000);
    await asked(hub, agent, lead, questions(1, 2));
    await hub.admin.revokeViewer({ viewer: terms.viewer, actor: "operator" });
    expect(devices()).toBe(0);
    expect(devices(principalOfBob)).toBe(1);
    await pass();
    expect(sent).toEqual([]);
  });

  /** Alice's phone hears of questions, at this place among three devices that
   * hear of pull requests only. */
  async function openFour(
    scratch: Scratch,
    place: number,
    phone: string[] = ["pr-ready", "topic-questions"],
    isAsked = true,
  ) {
    const defects: string[] = [];
    const phones = await openPhones(engine, scratch, {
      onDefect: (phase) => defects.push(phase),
      repositories: [WIDGETS],
    });
    const { opened, hub, sent, pass } = phones;
    await hub.hub.addPartition(repoPartition(FORGE, WIDGETS.repositoryId));
    const { page, agent, lead } = await askedAlice(opened, questions(1));
    const bob = await bobsPage(opened);
    const devices: [Record<string, string>, string, string[]][] = [
      [bob, "bob-1", ["pr-ready"]],
      [page, "alice-laptop", ["pr-ready"]],
      [bob, "bob-2", ["pr-ready"]],
    ];
    devices.splice(place, 0, [page, "phone", phone]);
    for (const [who, name, kinds] of devices) {
      scratch.advance(1);
      expect((await wish(hub, who, name, kinds)).status).toBe(200);
    }
    await pass();
    expect(sent).toEqual([]);
    scratch.advance(1_000);
    if (isAsked) await asked(hub, agent, lead, questions(1, 2));
    await keepReadyPull(hub, scratch.clock.now());
    const alice = await numberOf(opened, principalOfAlice);
    defects.length = 0;
    return {
      ...phones,
      page,
      bob,
      alice,
      defects,
      /** Which device got what in the passes since the last look. */
      got: () =>
        sent
          .splice(0)
          .map(({ to, payload }) => `${to} ${payload.kind}`)
          .sort(),
    };
  }
  const ready = (...names: string[]) =>
    names.map((name) => `/${name} pr-ready`);
  const OTHERS = ready("alice-laptop", "bob-1", "bob-2");
  const failing = () => {
    throw new HubStorageError("storage-error", "the store gave no answer");
  };

  test.each([
    ["both", "once", "first", 0, "belongsToTopic"],
    ["both", "always", "last", 3, "questionsToTell"],
    ["a pull request", "always", "in the middle", 1, "belongsToTopic"],
    ["a question", "once", "last", 3, "questionsToTell"],
    ["nothing", "always", "first", 0, "belongsToTopic"],
  ] as const)(
    "with %s due, a read of topics that fails %s for the device looked at %s costs only its notice of questions",
    async (due, times, _place, place, read) => {
      using scratch = enrollmentScratch();
      const hasPull = due === "both" || due === "a pull request";
      const isAsked = due === "both" || due === "a question";
      const kinds = [...(hasPull ? ["pr-ready"] : []), "topic-questions"];
      await using four = await openFour(scratch, place, kinds, isAsked);
      const { hub, pass, got, defects, devices } = four;
      const broken = spyOn(hub.hub, read);
      if (times === "once") broken.mockImplementationOnce(failing);
      else broken.mockImplementation(failing);
      await pass();
      expect(got()).toEqual([...OTHERS, ...(hasPull ? ready("phone") : [])]);
      const reports = ["push"];
      expect(defects).toEqual(reports);
      if (times === "always") {
        // Nobody is told anything twice.
        await pass();
        expect(got()).toEqual([]);
        reports.push("push");
        expect(defects).toEqual(reports);
        broken.mockRestore();
      }
      expect(devices()).toBe(2);
      await pass();
      expect(got()).toEqual(isAsked ? ["/phone topic-questions"] : []);
      await pass();
      expect(got()).toEqual([]);
      expect(defects).toEqual(reports);
      broken.mockRestore();
    },
  );

  test("a read of topics without an answer costs a pass one wait, and the next pass begins with the others", async () => {
    using scratch = enrollmentScratch();
    await using four = await openFour(scratch, 0);
    const { opened, hub, page, bob, alice, pass, got, defects } = four;
    for (const name of ["a", "b", "c"]) await wish(hub, page, `alice-${name}`);
    const both = ["pr-ready", "topic-questions"];
    for (const name of ["bob-3", "bob-4"]) await wish(hub, bob, name, both);
    scratch.advance(1_000);
    const agent = await tokenOf(hub, AGENT, asBob);
    const topic = await newTopic(hub, agent.headers);
    await asked(hub, agent.headers, topic, questions(1));
    const next = { prNumber: 8, headSha: "c".repeat(40) };
    await keepReadyPull(hub, scratch.clock.now(), next);
    expect(await numberOf(opened, principalOfBob)).not.toBe(alice);

    let waits = 0;
    // As on PostgreSQL, where the store refuses every read for a while then.
    let isRefusing = false;
    const isReady = hub.hub.ready;
    const refusing = spyOn(hub.hub, "ready").mockImplementation(async () =>
      isRefusing ? false : await isReady(),
    );
    const belongs = hub.hub.belongsToTopic;
    const slow = spyOn(hub.hub, "belongsToTopic").mockImplementation(
      (person) => {
        if (person !== alice) return belongs(person);
        waits += 1;
        Bun.sleepSync(600);
        isRefusing = true;
        return failing();
      },
    );
    await pass();
    expect(waits).toBe(1);
    // Everybody still hears of their pull requests.
    expect(got()).toEqual(
      ready("alice-laptop", "bob-1", "bob-2", "bob-3", "bob-4", "phone"),
    );
    isRefusing = false;
    // Now Bob's devices come before all of hers.
    await pass();
    expect(waits).toBe(2);
    expect(got()).toEqual(["/bob-3 topic-questions", "/bob-4 topic-questions"]);
    expect(defects).toEqual(["push", "push"]);
    slow.mockRestore();
    refusing.mockRestore();
    await pass();
    expect(got()).toEqual(["/phone topic-questions"]);
  });

  test("a read of topics that fails right before the send stops that notice alone", async () => {
    using scratch = enrollmentScratch();
    await using four = await openFour(scratch, 0);
    const { hub, pass, got, defects, service, sent } = four;
    let broken: { mockRestore(): void } | undefined;
    service.whileSending = async () => {
      // Her question goes out after the four notices of the pull request.
      if (sent.length < 4) return;
      broken ??= spyOn(hub.hub, "questionsToTell").mockImplementation(failing);
    };
    await pass();
    expect(broken).toBeDefined();
    expect(got()).toEqual([...OTHERS, ...ready("phone")]);
    expect(defects).toEqual(["push"]);
    broken?.mockRestore();
    await pass();
    expect(got()).toEqual(["/phone topic-questions"]);
  });
});

test("a page and a stored device from before this kind go on as they were", async () => {
  using scratch = enrollmentScratch();
  await using phones = await openPhones("SQLite", scratch);
  const { hub, said, pass } = phones;
  const agent = await tokenOf(hub, AGENT);
  const { page } = agent;
  // An older page reads and writes the kinds that it knows, and no new field.
  await wish(hub, page, "phone", ["pr-ready"], false);
  expect(Object.keys(await settings(hub, page, false)).sort()).toEqual(
    Object.keys(await settings(hub, page))
      .filter((key) => key !== "questionNotices")
      .sort(),
  );
  // The table as the release before wrote it has no column for questions.
  await hub.restart(0, "reconcile", async () => {
    using db = new Database(pushStorePath(hub.config.databasePath));
    db.run("ALTER TABLE push_subscription DROP COLUMN topics_from_ms");
  });
  const topic = await newTopic(hub, agent.headers);
  scratch.advance(1_000);
  const lead = await asked(hub, agent.headers, topic, questions(2));
  await pass();
  expect(said()).toEqual([]);
  expect((await settings(hub, page)).subscription?.eventKinds).toEqual([
    "pr-ready",
  ]);

  scratch.advance(1);
  // The person switches it on: from now on, and an older page can't undo it.
  expect((await wish(hub, page, "phone", ["topic-questions"])).status).toBe(
    200,
  );
  await pass();
  expect(said()).toEqual([]);
  expect((await settings(hub, page, false)).subscription?.eventKinds).toEqual([
    "need-parked",
  ]);
  const saved = await wish(hub, page, "phone", ["pr-ready"], false);
  expect(saved.payload).toMatchObject({ eventKinds: ["pr-ready"] });
  const kept = (await settings(hub, page)).subscription?.eventKinds ?? [];
  expect([...kept].sort()).toEqual(["pr-ready", "topic-questions"]);
  scratch.advance(1_000);
  const next = await asked(hub, agent.headers, lead, questions(1, 3));
  await pass();
  expect(said()).toEqual(["1 question waits"]);

  // Switched off and on again, it does not catch up, not even with what was
  // asked in that very moment.
  await wish(hub, page, "phone", ["pr-ready"]);
  scratch.advance(1_000);
  const last = await asked(hub, agent.headers, next, questions(1, 4));
  await pass();
  scratch.advance(1_000);
  await asked(hub, agent.headers, last, questions(1, 5));
  await wish(hub, page, "phone", ["pr-ready", "topic-questions"]);
  await pass();
  expect(said()).toEqual(["1 question waits"]);
});
