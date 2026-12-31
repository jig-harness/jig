// Scope: a task from the hand-over by an agent to the word of the person, over
// the Hub's real listeners: every state with every step, who may take which,
// what waits for a task, what is read of it, and what a rebuild from the
// permanent log brings back. On SQLite, and on PostgreSQL where a test server is
// given.
import { describe, expect, test } from "bun:test";
import {
  type OneTask,
  type ResumedTopic,
  TOPIC_NOT_HERE,
  type TopicAnswers,
  type TopicHistory,
  type TopicWaited,
} from "../../packages/protocol/src/topic-calls.ts";
import type {
  TaskCall,
  TaskCard,
} from "../../packages/protocol/src/task-calls.ts";
import {
  answerTo,
  bobsPage,
  cardOf,
  cardsOf,
  pageOf,
  press,
  pressAnswer,
} from "./hub-decision-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  doneOf,
  finish,
  handedAlice,
  pressDone,
  taskCard,
  tasksOf,
  wordsOn,
} from "./hub-task-fixture.ts";
import {
  added,
  AGENT,
  asBob,
  asked,
  aTask,
  ENGINES,
  knowing,
  type Lead,
  led,
  newTopic,
  openTopicHub,
  questions,
  send,
  taskStep,
  tokenOf,
  type TopicHub,
  waitOf,
} from "./hub-topic-write-fixture.ts";
import { DAY, HOUR, refused, revokeOf, tokens } from "./hub-viewer-requests.ts";

const REASON = "The old key still works, so step 3 is not done.";
const FULL = aTask({
  wording: {
    title: "Put the new key into the vault",
    steps: ["Open https://vault.example.com/keys", "Paste the key there"],
    place: "The vault, signed in as yourself",
    minutes: 5,
    check: "The list shows today's date.",
    holdsUp: ["Switching the old key off"],
  },
  stopped: true,
  device: "computer",
});

const stores = async (opened: TopicHub) => ({
  rows: await opened.state(),
  entries: opened.log().entries.length,
});
/** Runs a call that has to be refused, and proves that it left nothing. */
async function refusedAndUnwritten(
  opened: TopicHub,
  call: () => Promise<{ status: number; payload: unknown }>,
  status: number,
  code: string,
) {
  const before = await stores(opened);
  const reply = await call();
  expect(reply).toEqual(refused(status, code));
  expect(await stores(opened)).toEqual(before);
  return (reply.payload as { readonly reason: string }).reason;
}

/** One step of the lead with a task, with everything that it is told. */
const step = (
  { hub }: TopicHub,
  headers: Record<string, string>,
  lead: Lead,
  what: object,
) =>
  send(hub, headers, "task.write", {
    ...led(lead),
    idempotencyKey: crypto.randomUUID(),
    ...what,
  });
const steps = (number: number) =>
  ({
    revise: { act: "revise", number, task: aTask() },
    reopen: { act: "reopen", number, reason: REASON },
    withdraw: { act: "withdraw", number },
  }) as const;
const everyPress = (card: TaskCard): readonly [TaskCall, object][] => [
  ["task.done", doneOf(card)],
  ["task.tell", wordsOn(card)],
  ["task.list", { askId: card.askId }],
];

/** The topic as it stands now, for the next write of the same lead. */
async function now(
  { hub }: TopicHub,
  headers: Record<string, string>,
  lead: Lead,
): Promise<Lead> {
  const { payload } = await send<ResumedTopic>(hub, headers, "topic.read", {
    view: "resume",
    topicId: lead.topicId,
  });
  return { ...lead, revision: payload.revision };
}
const answersFor = async (
  { hub }: TopicHub,
  headers: Record<string, string>,
  lead: Lead,
) =>
  (
    await send<TopicAnswers>(hub, headers, "topic.read", {
      view: "answers",
      topicId: lead.topicId,
    })
  ).payload;
const historyOf = async (
  { hub }: TopicHub,
  headers: Record<string, string>,
  { topicId }: Lead,
) =>
  (
    await send<TopicHistory>(hub, headers, "topic.read", {
      view: "history",
      topicId,
      limit: 50,
    })
  ).payload.entries;

describe.each(ENGINES)("on %s", (engine) => {
  test("a task goes from the agent to the person, and ends on their word", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, card } = await handedAlice(opened, FULL);
    expect(lead).toMatchObject({
      number: 1,
      version: 1,
      state: "open",
      blocks: [],
    });
    expect(card).toMatchObject({
      topicTitle: "Where the shelf goes",
      number: 1,
      state: "open",
      stopped: true,
      device: "computer",
      closedBy: null,
      doneNo: 0,
      done: null,
      words: FULL.wording,
    });
    expect((await tasksOf(hub, page)).waitingInAll).toBe(1);
    // A task is no question, so no list or count of questions has it.
    expect(await cardsOf(hub, page)).toMatchObject({
      waiting: [],
      waitingInAll: 0,
      settled: [],
    });
    const done = await pressDone(hub, page, doneOf(card));
    expect(done).toEqual({
      status: 200,
      payload: {
        askId: card.askId,
        doneNo: 1,
        recordedAtMs: scratch.clock.now(),
      },
    });
    expect([...(await opened.rows("ask_answer"))]).toMatchObject([
      { option_id: "done", how: "browser", outcome: "on-word", reporter: null },
    ]);
    const listed = await tasksOf(hub, page);
    expect(listed).toMatchObject({ waiting: [], waitingInAll: 0 });
    expect(listed.settled).toMatchObject([
      {
        state: "done",
        closedBy: "settled",
        done: { doneNo: 1, you: true, received: false, reopened: null },
      },
    ]);
    // The session gets it once, and the person sees that it did.
    const news = await answersFor(opened, knowing(agent), lead);
    expect(news.entries).toMatchObject([
      { what: "task-done", number: 1, doneNo: 1 },
    ]);
    const { topicId, term, leadKey } = lead;
    const heard = await send(hub, agent, "topic.write", {
      act: "heard",
      topicId,
      term,
      leadKey,
      through: news.through,
      idempotencyKey: "heard",
    });
    expect(heard.status).toBe(200);
    expect((await answersFor(opened, knowing(agent), lead)).entries).toEqual(
      [],
    );
    expect((await taskCard(hub, page, card.askId)).done).toMatchObject({
      received: true,
    });
    scratch.advance(DAY);
    expect((await tasksOf(hub, await pageOf(opened))).settled).toEqual([]);
  }, 60_000);

  test("what the agent left out is absent on the card, and is not made up", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { card } = await handedAlice(opened);
    expect(card.words).toEqual(aTask().wording);
    expect(card).toMatchObject({
      stopped: false,
      device: "unstated",
      dueAtMs: null,
    });
  }, 60_000);

  test("each step is refused in every state that is not its own, and writes nothing", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead: first, card } = await handedAlice(opened);
    let lead: Lead = first;
    const no = async (what: object, status: number, code: string) => {
      lead = await now(opened, agent, lead);
      return refusedAndUnwritten(
        opened,
        () => step(opened, agent, lead, what),
        status,
        code,
      );
    };
    const own = steps(1);
    // Open: there is nothing to open again.
    expect(await no(own.reopen, 409, "attempt-closed")).toContain(
      "your person said is done",
    );
    // Done: no other words for it, and no taking it back.
    await finish(hub, page, card.askId);
    expect(await no(own.revise, 409, "attempt-closed")).toContain(
      "open it again with a reason",
    );
    await no(own.withdraw, 409, "attempt-closed");
    const settled = await taskCard(hub, page, card.askId);
    await refusedAndUnwritten(
      opened,
      () => pressDone(hub, page, doneOf(settled)),
      409,
      "already-consumed",
    );
    // Open again, and then withdrawn: over for everybody.
    lead = await now(opened, agent, lead);
    lead = await taskStep(hub, agent, lead, own.reopen);
    const again = await taskCard(hub, page, card.askId);
    lead = await taskStep(hub, agent, lead, own.withdraw);
    for (const what of Object.values(own))
      await no(what, 409, "attempt-closed");
    for (const [kind, payload] of everyPress(again).slice(0, 2))
      await refusedAndUnwritten(
        opened,
        () => press(hub, page, kind, payload),
        409,
        "attempt-closed",
      );
    // A number that the topic does not have, and a reason that says nothing.
    for (const what of Object.values(steps(2)))
      await no(what, 400, "invalid-request");
    for (const reason of ["", " \n", "x".repeat(513)])
      await no({ ...own.reopen, reason }, 400, "invalid-request");
    const { reason: _none, ...without } = own.reopen;
    await no(without, 400, "invalid-request");
  }, 60_000);

  test("opened again with a reason, both words of the person and the reason stay", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead: first, card } = await handedAlice(opened);
    await finish(hub, page, card.askId);
    const before = await now(opened, agent, first);
    const news = await answersFor(opened, knowing(agent), first);
    scratch.advance(1_000);
    const lead = await taskStep(hub, agent, before, steps(1).reopen);
    expect(lead).toMatchObject({ state: "open", version: 1 });
    const open = await taskCard(hub, page, card.askId);
    expect(open).toMatchObject({
      state: "open",
      closedBy: null,
      doneNo: 1,
      done: {
        doneNo: 1,
        you: true,
        received: true,
        reopened: { reason: REASON, atMs: scratch.clock.now() },
      },
    });
    expect((await tasksOf(hub, page)).waitingInAll).toBe(1);
    // A page from before it was done and opened again closes nothing.
    await refusedAndUnwritten(
      opened,
      () => pressDone(hub, page, doneOf(card)),
      409,
      "stale-revision",
    );
    scratch.advance(1_000);
    await finish(hub, page, card.askId);
    const entries = (await historyOf(opened, knowing(agent), lead)).filter(
      ({ what }) => what.startsWith("task-"),
    );
    expect(entries.map(({ what, text }) => [what, text])).toEqual([
      ["task-added", undefined],
      ["task-done", undefined],
      ["task-reopened", REASON],
      ["task-done", undefined],
    ]);
    expect(entries.every(({ numbers }) => numbers?.[0] === 1)).toBe(true);
    expect([
      ...(await opened.rows("ask_answer", "true ORDER BY answer_no")),
    ]).toMatchObject([{ outcome: "not-done" }, { outcome: "on-word" }]);
    // The second word is news again, and the first one is not.
    const { payload } = await send<TopicAnswers>(
      hub,
      knowing(agent),
      "topic.read",
      { view: "answers", topicId: lead.topicId, after: news.through },
    );
    expect(payload.entries).toMatchObject([{ what: "task-done", doneNo: 2 }]);
  }, 60_000);

  test("words about a task reach the session and close nothing, also once it is done", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, card } = await handedAlice(opened);
    const said = await press(hub, page, "task.tell", wordsOn(card));
    expect(said).toMatchObject({ status: 200, payload: { askId: card.askId } });
    expect(await taskCard(hub, page, card.askId)).toEqual(card);
    await finish(hub, page, card.askId);
    const settled = await taskCard(hub, page, card.askId);
    const late = wordsOn(settled, "It took two tries.");
    expect((await press(hub, page, "task.tell", late)).status).toBe(200);
    const { entries } = await answersFor(opened, knowing(agent), lead);
    expect(entries).toMatchObject([
      { what: "task-words", number: 1, text: "The vault is down." },
      { what: "task-done", number: 1 },
      { what: "task-words", number: 1, text: "It took two tries." },
    ]);
    // No word of anybody stands in a row or an entry of the log.
    const kept = JSON.stringify([
      await opened.state(),
      opened.log().entries,
      opened.log().payloads,
    ]);
    for (const word of ["vault", "two tries"]) expect(kept).not.toContain(word);
  }, 60_000);

  test("another version, two devices at once and a repeat after a lost reply", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, card } = await handedAlice(opened);
    const revised = await taskStep(hub, agent, lead, {
      act: "revise",
      number: 1,
      task: FULL,
    });
    expect(revised).toMatchObject({ version: 2, state: "open" });
    for (const [kind, payload] of everyPress(card).slice(0, 2))
      await refusedAndUnwritten(
        opened,
        () => press(hub, page, kind, payload),
        409,
        "stale-revision",
      );
    // The new version with the old words is no version that anybody read.
    await refusedAndUnwritten(
      opened,
      () => pressDone(hub, page, doneOf(card, { revision: 2 })),
      409,
      "stale-revision",
    );
    const fresh = await taskCard(hub, page, card.askId);
    expect(fresh).toMatchObject({ revision: 2, words: FULL.wording });
    const other = await pageOf(opened);
    const sent = [doneOf(fresh), doneOf(fresh)] as const;
    const replies = await Promise.all([
      pressDone(hub, page, sent[0]),
      pressDone(hub, other, sent[1]),
    ]);
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    const won = replies.findIndex(({ status }) => status === 200);
    expect(replies[1 - won]).toEqual(refused(409, "already-consumed"));
    expect(await opened.rows("ask_answer")).toHaveLength(1);
    // The same press again gets its receipt, and nothing is written twice.
    const before = await stores(opened);
    const repeat = await pressDone(hub, page, sent[won] as object);
    expect(repeat).toEqual(replies[won] as typeof repeat);
    expect(await stores(opened)).toEqual(before);
    // So it is with a step of the agent.
    const reopen = {
      ...led(await now(opened, agent, lead)),
      ...steps(1).reopen,
      idempotencyKey: "once",
    };
    const once = await send(hub, agent, "task.write", reopen);
    expect(once.status).toBe(200);
    expect(await send(hub, agent, "task.write", reopen)).toEqual(once);
    expect(await opened.rows("ask", "state='open'")).toHaveLength(1);
  }, 60_000);

  test("no token says that a task is done, whatever it may do", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead, card, token } = await handedAlice(opened);
    const program = await tokenOf(hub);
    const before = await stores(opened);
    const held: readonly [string, Record<string, string>, number][] = [
      ["the leading agent's", agent, 403],
      ["another program's", program.headers, 403],
      ["an unknown one", { Authorization: `Bearer ${"x".repeat(43)}` }, 401],
      ["none", {}, 401],
    ];
    for (const [who, headers, status] of held)
      for (const [kind, payload] of everyPress(card))
        for (const listener of ["feed", "auth"] as const) {
          const reply = await press(hub, headers, kind, payload, listener);
          expect({ who, kind, listener, ok: reply.status === 200 }).toEqual({
            who,
            kind,
            listener,
            ok: false,
          });
          if (listener === "feed") expect(reply.status).toBe(status);
        }
    // The call that an agent has knows no such act either.
    for (const act of ["done", "finish", "complete"])
      expect(await step(opened, agent, lead, { act, number: 1 })).toMatchObject(
        { status: 400 },
      );
    // The person's page can't take a step of the lead.
    for (const what of Object.values(steps(1)))
      expect(await step(opened, token.page, lead, what)).toMatchObject({
        status: 403,
      });
    expect(await stores(opened)).toEqual(before);
  }, 60_000);

  test("who else asks hears what they would hear of a task that is not there", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, card, token } = await handedAlice(opened);
    const absent = { ...card, askId: `ask_${"0".repeat(32)}` };
    const said = new Set<string>();
    const hidden = async (headers: Record<string, string>, on: TaskCard) => {
      for (const [kind, payload] of everyPress(on))
        said.add(
          await refusedAndUnwritten(
            opened,
            () => press(hub, headers, kind, payload),
            404,
            "not-found",
          ),
        );
    };
    await hidden(page, absent);
    await hidden(await pageOf(opened, asBob), card);
    await hidden(await bobsPage(opened), card);
    // A question has an address of the same form, and is no task.
    const asking = await asked(hub, agent, lead, questions(1));
    const question = asking.asked[0]?.askId ?? "";
    await hidden(page, { ...card, askId: question });
    expect(
      await press(hub, page, "decision.list", { askId: card.askId }),
    ).toEqual(refused(404, "not-found"));

    // The agent of somebody else, and one whose token has another topic only.
    const bob = await tokenOf(hub, AGENT, asBob);
    const mine = await now(opened, agent, lead);
    const all = { add: { act: "add", task: aTask() }, ...steps(1) };
    for (const what of Object.values(all))
      said.add(
        await refusedAndUnwritten(
          opened,
          () => step(opened, bob.headers, mine, what),
          404,
          "not-found",
        ),
      );
    const narrow = await tokenOf(hub, { createTopics: true, topics: [] });
    await newTopic(hub, narrow.headers);
    for (const what of Object.values(all))
      said.add(
        await refusedAndUnwritten(
          opened,
          () => step(opened, narrow.headers, mine, what),
          404,
          "not-found",
        ),
      );
    expect([...said]).toEqual([TOPIC_NOT_HERE]);

    // Whoever lost the lead hears who has it, and writes nothing.
    const taken = await send<Lead>(hub, agent, "topic.write", {
      act: "lead",
      topicId: lead.topicId,
      revision: mine.revision,
      idempotencyKey: "take",
    });
    expect(taken.status).toBe(200);
    for (const what of Object.values(all))
      expect(
        await refusedAndUnwritten(
          opened,
          () =>
            step(
              opened,
              agent,
              { ...mine, revision: taken.payload.revision },
              what,
            ),
          409,
          "lease-lost",
        ),
      ).toContain("as term 2");
    // A token that was revoked, and a session that ended, reach nothing.
    await tokens(hub, token.page, "revoke", revokeOf(token.tokenId));
    for (const what of Object.values(all))
      expect((await step(opened, agent, taken.payload, what)).status).toBe(401);
    expect((await taskCard(hub, page, card.askId)).state).toBe("open");
  }, 60_000);

  test("a frozen and an archived topic take no step, and show no task", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead, card } = await handedAlice(opened);
    for (const state of ["frozen", "archived"]) {
      await opened.change(`UPDATE topic SET state='${state}'`);
      const page = await pageOf(opened);
      expect((await tasksOf(hub, page)).waitingInAll).toBe(0);
      for (const [kind, payload] of everyPress(card))
        await refusedAndUnwritten(
          opened,
          () => press(hub, page, kind, payload),
          404,
          "not-found",
        );
      expect((await step(opened, agent, lead, steps(1).withdraw)).status).toBe(
        state === "archived" ? 409 : 404,
      );
    }
  }, 60_000);

  test("a question waits for a task, is free once it is done, and waits again once it is not", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const token = await tokenOf(hub, AGENT);
    const { headers: agent, page } = token;
    const topic = await newTopic(hub, agent);
    const asking = await asked(hub, agent, topic, questions(2));
    const [first, second] = asking.asked.map(({ askId }) => askId) as [
      string,
      string,
    ];
    let lead: Lead = await added(hub, agent, asking, aTask(), {
      blocks: ["D1", "D2"],
    });
    const { askId, blocks } = lead as Lead & {
      askId: string;
      blocks: string[];
    };
    expect(blocks).toEqual(["D1", "D2"]);
    expect((await taskCard(hub, page, askId)).blocks).toEqual(["D1", "D2"]);
    const answer = async (id: string) =>
      pressAnswer(hub, page, answerTo(await cardOf(hub, page, id)));
    expect((await cardsOf(hub, page)).waitingInAll).toBe(0);
    expect(await answer(first)).toEqual(refused(409, "exclusivity-held"));
    await finish(hub, page, askId);
    expect((await cardsOf(hub, page)).waitingInAll).toBe(2);
    expect((await answer(first)).status).toBe(200);
    // Opened again: the answer stays as it was given, and the open one waits.
    lead = await now(opened, agent, lead);
    lead = await taskStep(hub, agent, lead, steps(1).reopen);
    expect(lead).toMatchObject({ blocks: ["D2"] });
    expect(await cardOf(hub, page, first)).toMatchObject({
      state: "answered",
      answer: { option: "o1", you: true },
    });
    expect(await answer(first)).toEqual(refused(409, "exclusivity-held"));
    expect(await cardOf(hub, page, second)).toMatchObject({
      state: "open",
      closedBy: "waits",
    });
    expect(await answer(second)).toEqual(refused(409, "exclusivity-held"));
    // Withdrawn, it holds nothing up any more.
    lead = await taskStep(hub, agent, lead, steps(1).withdraw);
    expect(lead).toMatchObject({ blocks: ["D2"], state: "withdrawn" });
    expect((await answer(second)).status).toBe(200);
  }, 60_000);

  test("a task waits for a question, and nothing waits in a circle", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers: agent, page } = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, agent);
    const asking = await asked(hub, agent, topic, questions(2));
    const one = await added(hub, agent, asking, aTask(), { after: ["D1"] });
    const waits = await taskCard(hub, page, one.askId);
    expect(waits.closedBy).toBe("waits");
    expect((await tasksOf(hub, page)).waitingInAll).toBe(0);
    await refusedAndUnwritten(
      opened,
      () => pressDone(hub, page, doneOf(waits)),
      409,
      "exclusivity-held",
    );
    const two = await added(hub, agent, one, aTask(), { after: ["T1"] });
    const no = (what: object, status: number, code: string) =>
      refusedAndUnwritten(
        opened,
        () => step(opened, agent, two, { act: "add", task: aTask(), ...what }),
        status,
        code,
      );
    // D1 holds up T1, and T1 holds up T2. So nothing after T2 may hold up D1.
    await no({ after: ["T2"], blocks: ["D1"] }, 409, "exclusivity-held");
    await no({ after: ["T2"], blocks: ["T1"] }, 409, "exclusivity-held");
    await no({ after: ["D2"], blocks: ["D2"] }, 409, "exclusivity-held");
    await no({ blocks: ["D3"] }, 400, "invalid-request");
    await no({ after: ["T9"] }, 400, "invalid-request");
    await no({ blocks: ["D1; DROP"] }, 400, "invalid-request");
    // The other way round it is a line and no circle.
    const three = await added(hub, agent, two, aTask(), {
      after: ["D2"],
      blocks: ["T2"],
    });
    const card = await cardOf(hub, page, asking.asked[0]?.askId ?? "");
    expect((await pressAnswer(hub, page, answerTo(card))).status).toBe(200);
    await finish(hub, page, one.askId);
    expect((await taskCard(hub, page, two.askId)).closedBy).toBe("waits");
    // What is over can't wait for a new task.
    const last = await now(opened, agent, three);
    for (const blocks of [["D1"], ["T1"]])
      expect(
        await step(opened, agent, last, { act: "add", task: aTask(), blocks }),
      ).toEqual(refused(409, "attempt-closed"));
  }, 60_000);

  test("a topic starts its tasks above a number, and no number comes back", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers: agent, page } = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, agent, {
      firstTask: 13,
      firstDecision: 45,
    });
    const first = await added(hub, agent, topic);
    expect(first.number).toBe(13);
    const gone = await taskStep(hub, agent, first, steps(13).withdraw);
    const second = await added(hub, agent, gone);
    expect(second.number).toBe(14);
    await finish(hub, page, second.askId);
    const refusedOne = await step(opened, agent, second, {
      act: "add",
      task: aTask(),
    });
    // The person's word came between, so this one read too little.
    expect(refusedOne).toEqual(refused(409, "stale-revision"));
    const third = await added(hub, agent, await now(opened, agent, second));
    expect(third.number).toBe(15);
    // Questions have a line of numbers of their own.
    const asking = await asked(hub, agent, third, questions(1));
    expect(asking.asked[0]?.number).toBe(45);
    // Of two sessions at once, one gets the number and the other nothing.
    const both = await Promise.all(
      [1, 2].map(() =>
        step(opened, agent, asking, { act: "add", task: aTask() }),
      ),
    );
    expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
    const numbers = (await opened.rows("ask", "kind='task'")).map(
      ({ number }) => Number(number),
    );
    expect(numbers.toSorted((a, b) => a - b)).toEqual([13, 14, 15, 16]);
  }, 60_000);

  test("a session reads a task, the short state counts it, and a wait names it", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers: agent, page } = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, agent);
    const asking = await asked(hub, agent, topic, questions(1));
    const lead = await added(hub, agent, asking, FULL);
    const mine = knowing(agent);
    const readTask = async () =>
      (
        await send<OneTask>(hub, mine, "topic.read", {
          view: "task",
          topicId: lead.topicId,
          number: 1,
        })
      ).payload;
    expect(await readTask()).toMatchObject({
      state: "open",
      version: 1,
      done: null,
      words: FULL.wording,
    });
    const resume = async (headers: Record<string, string>) =>
      (
        await send<ResumedTopic>(hub, headers, "topic.read", {
          view: "resume",
          topicId: lead.topicId,
        })
      ).payload;
    expect(await resume(mine)).toMatchObject({
      open: 1,
      tasks: { open: 1, waiting: [1] },
    });
    const look = async (changed: object, headers = mine) =>
      (
        await send<TopicWaited>(
          hub,
          headers,
          "topic.wait",
          waitOf(lead, changed),
        )
      ).payload;
    expect(await look({})).toMatchObject({
      newest: 0,
      open: [1],
      openTasks: [1],
    });
    expect(await look({ tasks: [1] })).toMatchObject({
      open: [],
      openTasks: [1],
    });
    expect(await look({ numbers: [1] })).toMatchObject({
      open: [1],
      openTasks: [],
    });
    expect(
      await send(hub, mine, "topic.wait", waitOf(lead, { tasks: [2] })),
    ).toMatchObject({ status: 400 });
    // A held wait for a task lasts while the task is open, and Done ends it.
    const still = await look({ tasks: [1], waitMs: 300 });
    expect(still).toMatchObject({ newest: 0, openTasks: [1] });
    let isOver = false;
    const held = look({ tasks: [1], waitMs: 20_000 }).then((reply) => {
      isOver = true;
      return reply;
    });
    await Bun.sleep(1_000);
    expect(isOver).toBe(false);
    await finish(hub, page, lead.askId);
    expect(await held).toMatchObject({ open: [], openTasks: [] });
    // T1 is done, and D1 has its number and no answer.
    expect((await look({ numbers: [1] })).newest).toBe(0);
    const { newest } = await look({ tasks: [1] });
    expect(newest).toBeGreaterThan(0);
    expect(await look({})).toMatchObject({ newest, unread: 1, openTasks: [] });
    expect((await readTask()).done).toMatchObject({
      doneNo: 1,
      reopened: null,
    });
  }, 60_000);

  test("a command that knows no tasks reads on, and loses nothing", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, card } = await handedAlice(opened);
    await press(hub, page, "task.tell", wordsOn(card));
    await finish(hub, page, card.askId);
    const { entries } = await answersFor(opened, agent, lead);
    expect(entries).toMatchObject([
      {
        what: "own-words",
        text: "About task T1, which is no question: your person wrote: The vault is down.",
      },
      {
        what: "own-words",
        text: "About task T1, which is no question: your person said that it is done.",
      },
    ]);
    expect(
      (await historyOf(opened, agent, lead)).map(({ what }) => what),
    ).toEqual(["created"]);
    const { payload } = await send<ResumedTopic>(hub, agent, "topic.read", {
      view: "resume",
      topicId: lead.topicId,
    });
    expect(payload).not.toHaveProperty("tasks");
    expect(payload.unread).toBe(2);
    const waited = await send<TopicWaited>(
      hub,
      agent,
      "topic.wait",
      waitOf(lead),
    );
    expect(waited.payload).not.toHaveProperty("openTasks");
    expect(waited.payload.newest).toBeGreaterThan(0);
  }, 60_000);

  test("words that hide, mislead or hold a token are refused, and nobody repeats them", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, card } = await handedAlice(opened);
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const wording = aTask().wording;
    const bad: readonly [string, object][] = [
      ["reorders", { ...wording, steps: ["Open \u202egpj.exe"] }],
      ["shows nothing", { ...wording, title: "Put\u200bit" }],
      ["looks like a token", { ...wording, check: `It says ${secret}` }],
      [
        "over the limit",
        {
          ...wording,
          steps: Array.from({ length: 26 }, () => "ü".repeat(512)),
        },
      ],
    ];
    for (const [why, words] of bad)
      for (const what of [
        { act: "add" },
        { act: "revise", number: 1 },
      ] as const) {
        const reason = await refusedAndUnwritten(
          opened,
          () =>
            step(opened, agent, lead, { ...what, task: { wording: words } }),
          400,
          "invalid-request",
        );
        expect(reason).toContain(why);
        expect(reason).not.toContain(secret);
      }
    for (const words of [
      { ...wording, steps: [] },
      { ...wording, title: "" },
      { ...wording, minutes: 0 },
      { ...wording, run: "rm -rf /" },
    ])
      await refusedAndUnwritten(
        opened,
        () =>
          step(opened, agent, lead, { act: "add", task: { wording: words } }),
        400,
        "invalid-request",
      );
    const told = await refusedAndUnwritten(
      opened,
      () => press(hub, page, "task.tell", wordsOn(card, `It is ${secret}`)),
      400,
      "invalid-request",
    );
    expect(told).toContain("Never paste one here");
    expect(told).not.toContain(secret);
  }, 60_000);

  test("a topic takes 60 tasks an hour, and the person's words use up none of the agent's writes", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead: first, card } = await handedAlice(opened);
    let lead: Lead = first;
    for (let more = 1; more < 60; more += 1)
      lead = await added(hub, agent, lead);
    await refusedAndUnwritten(
      opened,
      () => step(opened, agent, lead, { act: "add", task: aTask() }),
      429,
      "rate-limited",
    );
    const written = opened.log().entries.length;
    await press(hub, page, "task.tell", wordsOn(card));
    await finish(hub, page, card.askId);
    expect(opened.log().entries.length).toBe(written + 2);
    scratch.advance(HOUR);
    const later = await tokenOf(hub, {
      createTopics: false,
      topics: [first.topicId],
    });
    lead = await now(opened, later.headers, lead);
    expect((await added(hub, later.headers, lead)).number).toBe(61);
  }, 120_000);

  test("a topic holds 100 open tasks, and opening one again counts like adding one", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead: first, card } = await handedAlice(opened);
    let lead: Lead = first;
    for (let more = 1; more < 60; more += 1)
      lead = await added(hub, agent, lead);
    await finish(hub, page, card.askId);
    scratch.advance(HOUR);
    const later = await tokenOf(hub, {
      createTopics: false,
      topics: [first.topicId],
    });
    const { headers } = later;
    lead = await now(opened, headers, lead);
    for (let open = 59; open < 100; open += 1)
      lead = await added(hub, headers, lead);
    const refusals: string[] = [];
    for (const what of [{ act: "add", task: aTask() }, steps(1).reopen])
      refusals.push(
        await refusedAndUnwritten(
          opened,
          () => step(opened, headers, lead, what),
          429,
          "rate-limited",
        ),
      );
    expect(refusals[1]).toBe(refusals[0] as string);
    lead = await taskStep(hub, headers, lead, steps(2).withdraw);
    lead = await taskStep(hub, headers, lead, steps(1).reopen);
    // All of them still fit into what a wait for the whole topic gets.
    const waited = await send<TopicWaited>(
      hub,
      knowing(headers),
      "topic.wait",
      { ...waitOf(lead), waitMs: 0 },
    );
    expect(waited.status).toBe(200);
    expect(waited.payload.openTasks).toHaveLength(100);
  }, 180_000);

  test("a rebuild from the permanent log brings back every step and every word", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    await tokenOf(hub, AGENT);
    await opened.keep();
    const { agent, page, card, lead: first } = await handedAlice(opened);
    await press(hub, page, "task.tell", wordsOn(card));
    await finish(hub, page, card.askId);
    let lead: Lead = await now(opened, agent, first);
    lead = await taskStep(hub, agent, lead, steps(1).reopen);
    lead = await taskStep(hub, agent, lead, {
      act: "revise",
      number: 1,
      task: FULL,
    });
    lead = await added(hub, agent, lead, aTask(), { after: ["T1"] });
    lead = await added(hub, agent, lead);
    await taskStep(hub, agent, lead, steps(3).withdraw);
    const before = await opened.state();
    const shown = await taskCard(hub, page, card.askId);
    await opened.rebuild();
    expect(await opened.state()).toEqual(before);
    expect(await taskCard(hub, await pageOf(opened), card.askId)).toEqual(
      shown,
    );
  }, 60_000);
});
