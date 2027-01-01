// Scope: a person answers an agent's question on their own page and changes the
// answer, over the Hub's real listeners: what is kept, what each refusal
// leaves, what a repeat gets, what the leading session reads of it, and what a
// rebuild from the permanent log brings back. On SQLite, and on PostgreSQL
// where a test server is given.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sql } from "drizzle-orm/sql";
import { migrateHub } from "../../packages/hub/src/storage/schema.ts";
import { personWrites } from "../../packages/hub/src/storage/topic-answers.ts";
import {
  type DecisionCall,
  type DecisionCard,
  LATER_MS,
  MAX_PERSON_WRITES_PER_HOUR,
} from "../../packages/protocol/src/decision-calls.ts";
import {
  type ResumedTopic,
  TOPIC_NOT_HERE,
  type TopicAnswers,
  type TopicHistory,
} from "../../packages/protocol/src/topic-calls.ts";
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
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  AGENT,
  asBob,
  asked,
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
  DAY,
  frame,
  HOUR,
  refused,
  signIn,
  terms,
} from "./hub-viewer-requests.ts";

test("what a person wrote in an hour is counted by an index on SQLite without ANALYZE", () => {
  using database = new Database(":memory:");
  migrateHub(database);
  const db = drizzle(database);
  const steps = personWrites("person", 1).flatMap((query) =>
    db
      .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
      .map(({ detail }) => detail),
  );
  expect(steps).toEqual([
    expect.stringMatching(/^SEARCH ask_answer .*\(p=\? AND recorded_ms>\?\)$/),
    expect.stringMatching(/^SEARCH m .*\(p=\? AND principal=\?\)$/),
    expect.stringMatching(/^SEARCH c .*\(p=\? AND topic_id=\?\)$/),
  ]);
});

const WIDGETS = { repositoryId: "12345", repoId: "sample/widgets" };

/** What a refusal has to leave as it was: both stores. */
async function stores(opened: TopicHub) {
  return { rows: await opened.state(), entries: opened.log().entries.length };
}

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
  return reply.payload as { readonly reason: string };
}

const everyPress = (card: DecisionCard): readonly [DecisionCall, object][] => [
  ["decision.answer", answerTo(card)],
  ["decision.tell", wordsTo(card)],
  [
    "decision.tell",
    {
      act: "explain",
      askId: card.askId,
      revision: card.revision,
      digest: card.digest,
      answerSeen: card.answerNo,
      idempotencyKey: "explain",
    },
  ],
  ["decision.later", { askId: card.askId, later: true }],
  ["decision.list", { askId: card.askId }],
];

describe.each(ENGINES)("on %s", (engine) => {
  test("one press answers, a second changes it, and both stay as they were written", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, cards } = await askedAlice(opened);
    const [card] = cards as [DecisionCard];
    expect(card).toMatchObject({
      topicTitle: "Where the shelf goes",
      number: 1,
      state: "open",
      closedBy: null,
      answer: null,
      answerNo: 0,
      cited: 0,
      words: { optionKeys: { o1: "b", o2: "a" } },
    });
    const first = await pressAnswer(hub, page, answerTo(card));
    expect(first).toEqual({
      status: 200,
      payload: {
        askId: card.askId,
        answerNo: 1,
        changes: null,
        recordedAtMs: scratch.clock.now(),
      },
    });
    const [kept] = await opened.rows("ask_answer");
    scratch.advance(HOUR);
    const answered = await cardOf(hub, page, card.askId);
    expect(answered).toMatchObject({
      state: "answered",
      answerNo: 1,
      answer: {
        answerNo: 1,
        option: "o1",
        revision: 1,
        you: true,
        name: null,
        atMs: first.payload.recordedAtMs,
        received: false,
      },
    });
    const change = await pressAnswer(hub, page, answerTo(answered, "o2"));
    expect(change.payload).toMatchObject({ answerNo: 2, changes: 1 });
    const rows = await opened.rows("ask_answer", "true ORDER BY answer_no");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(kept);
    expect(rows[1]).toMatchObject({ option_id: "o2", how: "browser" });
    const { waiting, waitingInAll, settled } = await cardsOf(hub, page);
    expect(waiting.map(({ number }) => number)).toEqual([2]);
    expect(waitingInAll).toBe(1);
    expect(settled).toMatchObject([{ number: 1, answer: { option: "o2" } }]);
    scratch.advance(DAY);
    expect((await cardsOf(hub, await pageOf(opened))).settled).toEqual([]);
  }, 60_000);

  test("the page answers behind a sign-in too, on the other listener", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { cards } = await askedAlice(opened);
    const { cookie, write } = await signIn(hub);
    const [card] = cards as [DecisionCard];
    expect(await pressAnswer(hub, cookie, answerTo(card), "auth")).toEqual(
      refused(403, "csrf-failed"),
    );
    expect(await pressAnswer(hub, write, answerTo(card), "auth")).toMatchObject(
      { status: 200, payload: { answerNo: 1 } },
    );
  }, 60_000);

  test("no token answers, says, puts aside or reads a card, whatever it may do", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, cards } = await askedAlice(opened);
    const program = await tokenOf(hub);
    const operator = await ask(
      hub,
      "feed",
      "/feed/tokens/issue",
      program.page,
      frame("viewer.token.issue", {
        idempotencyKey: "operator",
        label: "operator",
        tokenClass: "human-cli",
        capabilities: ["work.read", "work.operate"],
        ttlMs: HOUR,
      }),
    );
    const before = await stores(opened);
    const held: readonly [string, Record<string, string>, number][] = [
      ["an agent's", agent, 403],
      ["a program's", program.headers, 403],
      [
        "one that operates",
        { Authorization: `Bearer ${operator.payload.token}` },
        403,
      ],
      ["an unknown one", { Authorization: `Bearer ${"x".repeat(43)}` }, 401],
      ["none", {}, 401],
    ];
    for (const [who, headers, status] of held)
      for (const [kind, payload] of everyPress(cards[0] as DecisionCard))
        for (const listener of ["feed", "auth"] as const) {
          const reply = await press(hub, headers, kind, payload, listener);
          expect({ who, kind, listener, ok: reply.status === 200 }).toEqual({
            who,
            kind,
            listener,
            ok: false,
          });
          if (listener === "feed")
            expect({ who, kind, status: reply.status }).toEqual({
              who,
              kind,
              status,
            });
        }
    expect(await stores(opened)).toEqual(before);
  }, 60_000);

  test("a question of somebody else, of a frozen topic and one that is not there are one answer", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, cards, lead } = await askedAlice(opened);
    const card = cards[0] as DecisionCard;
    const absent = { ...card, askId: `ask_${"0".repeat(32)}` };
    const stranger = await pageOf(opened, asBob);
    const replies: unknown[] = [];
    const each = async (headers: Record<string, string>, on: DecisionCard) => {
      for (const [kind, payload] of everyPress(on))
        replies.push(
          await refusedAndUnwritten(
            opened,
            () => press(hub, headers, kind, payload),
            404,
            "not-found",
          ),
        );
    };
    await each(page, absent);
    await each(stranger, card);
    const bob = await bobsPage(opened);
    await each(bob, card);
    expect((await cardsOf(hub, bob)).waiting).toEqual([]);
    await opened.change(
      `UPDATE topic SET state='frozen' WHERE topic_id='${lead.topicId}'`,
    );
    const later = await pageOf(opened);
    await each(later, card);
    expect((await cardsOf(hub, later)).waitingInAll).toBe(0);
    const said = replies.map((payload) => {
      const { traceId: _trace, ...rest } = payload as Record<string, unknown>;
      return JSON.stringify(rest);
    });
    expect(new Set(said).size).toBe(1);
    expect(said[0]).toContain(TOPIC_NOT_HERE);
  }, 60_000);

  test("whoever lost the right in the question's repository answers nothing, not even a repeat", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch, {
      repositories: [WIDGETS],
    });
    const { hub } = opened;
    const { cards, lead } = await askedAlice(opened, questions(3));
    const [card, other, foreign] = cards as [
      DecisionCard,
      DecisionCard,
      DecisionCard,
    ];
    const about = (askId: string, id: string) =>
      opened.change(`INSERT INTO subject_link (p,topic_id,entry_id,source_p,item,role)
        VALUES ('work','${lead.topicId}','${askId}','repo:["github.com","${id}"]','issue:7','about')`);
    await about(card.askId, WIDGETS.repositoryId);
    await about(other.askId, WIDGETS.repositoryId);
    await about(foreign.askId, "999");
    const page = await pageOf(opened);
    const sent = answerTo(card);
    expect((await pressAnswer(hub, page, sent)).status).toBe(200);
    // A repository that this Hub does not know is closed to everybody.
    expect((await cardOf(hub, page, foreign.askId)).closedBy).toBe(
      "repository",
    );
    await refusedAndUnwritten(
      opened,
      () => pressAnswer(hub, page, answerTo(foreign)),
      403,
      "outside-scope",
    );
    // The card was shown while the right was there.
    expect((await cardOf(hub, page, other.askId)).closedBy).toBeNull();
    await hub.admin.allowViewer({ ...terms, capabilities: ["work.read"] });
    const narrowed = await pageOf(opened);
    for (const payload of [sent, answerTo(other)])
      await refusedAndUnwritten(
        opened,
        () => pressAnswer(hub, narrowed, payload),
        403,
        "outside-scope",
      );
    await refusedAndUnwritten(
      opened,
      () => press(hub, narrowed, "decision.tell", wordsTo(other)),
      403,
      "outside-scope",
    );
    // Putting it aside decides nothing, and nobody else sees it.
    const before = await stores(opened);
    const aside = { askId: other.askId, later: true };
    expect(await press(hub, narrowed, "decision.later", aside)).toMatchObject({
      status: 200,
    });
    expect(await stores(opened)).toEqual(before);
    expect(await cardOf(hub, narrowed, other.askId)).toMatchObject({
      closedBy: "repository",
      laterUntilMs: scratch.clock.now() + LATER_MS,
    });
  }, 60_000);

  test("of two people at once one counts, and the other sees whose answer it was", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { cards, lead } = await askedAlice(opened);
    const { askId } = cards[0] as DecisionCard;
    await bobsPage(opened);
    await askBobToo(opened, lead.topicId, askId);
    const pages = [await pageOf(opened), await pageOf(opened, asBob)] as const;
    const shown = await Promise.all(
      pages.map((page) => cardOf(hub, page, askId)),
    );
    const replies = await Promise.all(
      pages.map((page, index) =>
        pressAnswer(
          hub,
          page,
          answerTo(shown[index] as DecisionCard, `o${index + 1}`),
        ),
      ),
    );
    expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
    const loser = replies.findIndex(({ status }) => status === 409);
    expect(replies[loser]).toEqual(refused(409, "already-consumed"));
    expect(await opened.rows("ask_answer")).toHaveLength(1);
    const now = await cardOf(hub, pages[loser] ?? {}, askId);
    const day = scratch.clock.now() - (scratch.clock.now() % DAY);
    expect(now.answer).toMatchObject({
      you: false,
      option: `o${2 - loser}`,
      atMs: day,
    });
  }, 60_000);

  test("another wording or evidence, a late press, a closed one and a waiting one are refused", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { cards, lead } = await askedAlice(opened, questions(5));
    const [changed, late, closed, waits, cites] = cards as [
      DecisionCard,
      DecisionCard,
      DecisionCard,
      DecisionCard,
      DecisionCard,
    ];
    // The second version has the words of another question, whose text is there.
    await opened.change(`INSERT INTO ask_revision (p,ask_id,revision,content_digest,text_object,asked_ms)
      SELECT p,'${changed.askId}',2,content_digest,text_object,asked_ms FROM ask_revision
      WHERE ask_id='${closed.askId}'`);
    await opened.change(
      `UPDATE ask SET revision=2,content_digest='${closed.digest}' WHERE ask_id='${changed.askId}'`,
    );
    // The words are the same here, and the question cites another version.
    await opened.change(`INSERT INTO ask_revision (p,ask_id,revision,content_digest,text_object,asked_ms)
      SELECT p,ask_id,2,content_digest,text_object,asked_ms FROM ask_revision
      WHERE ask_id='${cites.askId}'`);
    await opened.change(
      `UPDATE ask SET revision=2 WHERE ask_id='${cites.askId}'`,
    );
    await opened.change(
      `UPDATE ask SET state='withdrawn',closed_ms=asked_ms WHERE ask_id='${closed.askId}'`,
    );
    await opened.change(`INSERT INTO ask_link (p,topic_id,ask_id,relation,peer_id,option_id,closes)
      VALUES ('work','${lead.topicId}','${late.askId}','blocks','${waits.askId}','',0)`);
    const page = await pageOf(opened);
    const no = (payload: object, status: number, code: string) =>
      refusedAndUnwritten(
        opened,
        () => pressAnswer(hub, page, payload),
        status,
        code,
      );
    await no(answerTo(changed), 409, "stale-revision");
    await no(answerTo(cites), 409, "stale-revision");
    await no(answerTo({ ...changed, revision: 2 }), 409, "stale-revision");
    await no(answerTo(closed), 409, "attempt-closed");
    await no(answerTo(waits), 409, "exclusivity-held");
    // Own words and a request to explain free nothing, so it takes them.
    for (const act of ["words", "explain"]) {
      const { text, ...rest } = wordsTo(waits);
      const said = act === "words" ? { ...rest, act, text } : { ...rest, act };
      expect(await press(hub, page, "decision.tell", said)).toMatchObject({
        status: 200,
      });
    }
    await no(answerTo(waits), 409, "exclusivity-held");
    await no(answerTo(late, "o3"), 400, "invalid-request");
    await no(answerTo(late, "o1", { answerSeen: 1 }), 409, "already-consumed");
    await refusedAndUnwritten(
      opened,
      () => press(hub, page, "decision.tell", wordsTo(changed)),
      409,
      "stale-revision",
    );
    // What the page then shows beside what it had.
    const now = await cardOf(hub, page, changed.askId);
    expect(now.revision).toBe(2);
    expect(now.words?.wording.call.question).toBe("Which way for Q3?");
    expect(changed.words?.wording.call.question).toBe("Which way for Q1?");
    expect((await cardOf(hub, page, waits.askId)).closedBy).toBe("waits");
    expect((await cardOf(hub, page, closed.askId)).closedBy).toBe("settled");

    expect((await pressAnswer(hub, page, answerTo(late))).status).toBe(200);
    const shown = await cardOf(hub, page, late.askId);
    expect(
      (await pressAnswer(hub, page, answerTo(shown, "o2"))).payload,
    ).toMatchObject({ answerNo: 2, changes: 1 });
    // Two presses that still show what was there before.
    await no(answerTo(late), 409, "already-consumed");
    await no(answerTo(shown), 409, "already-consumed");
    // The question that waited is free now.
    expect((await pressAnswer(hub, page, answerTo(waits))).status).toBe(200);
  }, 90_000);

  test("a protected question takes no answer and no words past the page", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, cards, agent, lead } = await askedAlice(opened, [
      question("Q1", { act: "Merge" }),
    ]);
    const card = cards[0] as DecisionCard;
    expect(card).toMatchObject({ policy: "protected", closedBy: "protected" });
    const { reason } = await refusedAndUnwritten(
      opened,
      () => pressAnswer(hub, page, answerTo(card)),
      403,
      "effect-forbidden",
    );
    expect(reason).toContain("protected");
    await refusedAndUnwritten(
      opened,
      () => press(hub, page, "decision.tell", wordsTo(card)),
      403,
      "effect-forbidden",
    );
    const { askId, revision, digest } = card;
    const explain = {
      act: "explain",
      askId,
      revision,
      digest,
      answerSeen: 0,
    };
    expect(
      await press(hub, page, "decision.tell", {
        ...explain,
        idempotencyKey: "e",
      }),
    ).toMatchObject({ status: 200 });
    expect((await cardOf(hub, page, askId)).state).toBe("open");
    const read = await send<TopicAnswers>(hub, agent, "topic.read", {
      view: "answers",
      topicId: lead.topicId,
    });
    expect(read.payload.entries).toMatchObject([
      { what: "explain", number: 1 },
    ]);
  }, 60_000);

  test("a repeat gets the same receipt, also after a newer answer, and another request under its key nothing", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, cards } = await askedAlice(opened);
    const card = cards[0] as DecisionCard;
    const sent = answerTo(card);
    const both = await Promise.all([
      pressAnswer(hub, page, sent),
      pressAnswer(hub, page, sent),
    ]);
    expect(both.map(({ status }) => status)).toEqual([200, 200]);
    expect(both[1]).toEqual(both[0]);
    const words = wordsTo(card);
    const told = await press(hub, page, "decision.tell", words);
    expect(await press(hub, page, "decision.tell", words)).toEqual(told);
    await pressAnswer(
      hub,
      page,
      answerTo(await cardOf(hub, page, card.askId), "o2"),
    );
    scratch.advance(HOUR);
    const before = await stores(opened);
    await hub.restart();
    expect(await pressAnswer(hub, await pageOf(opened), sent)).toEqual(
      both[0] as never,
    );
    expect((await stores(opened)).rows).toEqual(before.rows);
    await refusedAndUnwritten(
      opened,
      async () =>
        pressAnswer(hub, await pageOf(opened), { ...sent, option: "o2" }),
      409,
      "key-reused",
    );
  }, 60_000);

  test("the leading session gets every answer in order, once, and the next lead gets what is left", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, cards, lead } = await askedAlice(opened);
    const [card, second] = cards as [DecisionCard, DecisionCard];
    const { topicId, term, leadKey } = lead;
    const read = async (more: object = {}) =>
      (
        await send<TopicAnswers>(hub, agent, "topic.read", {
          view: "answers",
          topicId,
          ...more,
        })
      ).payload;
    const unread = async () =>
      (
        await send<ResumedTopic>(hub, agent, "topic.read", {
          view: "resume",
          topicId,
        })
      ).payload.unread;
    expect(await read()).toMatchObject({ entries: [], more: false });
    await pressAnswer(hub, page, answerTo(card));
    await pressAnswer(
      hub,
      page,
      answerTo(await cardOf(hub, page, card.askId), "o2"),
    );
    await press(hub, page, "decision.tell", wordsTo(second));
    const { entries, through } = await read();
    expect(entries).toEqual([
      {
        what: "answered",
        revision: 3,
        atMs: scratch.clock.now(),
        number: 1,
        answerNo: 1,
        changes: null,
        option: "b",
        name: "Right",
      },
      {
        what: "answered",
        revision: 4,
        atMs: scratch.clock.now(),
        number: 1,
        answerNo: 2,
        changes: 1,
        option: "a",
        name: "Left",
      },
      {
        what: "own-words",
        revision: 5,
        atMs: scratch.clock.now(),
        number: 2,
        text: "Neither of them. Draw it once more.",
      },
    ]);
    expect(through).toBe(5);
    expect(await unread()).toBe(3);
    // Reading alone says nothing, since the reply may be lost.
    expect((await read()).entries).toHaveLength(3);
    const hear = (changed: object = {}) =>
      send(hub, agent, "topic.write", {
        act: "heard",
        topicId,
        term,
        leadKey,
        through: 4,
        idempotencyKey: "heard",
        ...changed,
      });
    await refusedAndUnwritten(
      opened,
      () => hear({ leadKey: "x".repeat(43) }),
      409,
      "lease-lost",
    );
    await refusedAndUnwritten(
      opened,
      () => hear({ through: 6 }),
      409,
      "stale-revision",
    );
    expect(await hear()).toEqual({
      status: 200,
      payload: { topicId, revision: 5, term },
    });
    expect((await cardOf(hub, page, card.askId)).answer?.received).toBe(true);
    expect(await unread()).toBe(1);
    const after = await stores(opened);
    expect((await hear({ through: 3 })).status).toBe(200);
    expect(await stores(opened)).toEqual(after);
    // The answer moved the topic, so a write that did not read it is refused.
    expect(
      await send(hub, agent, "topic.write", {
        act: "journal",
        ...led(lead),
        text: "I go left.",
        idempotencyKey: "journal",
      }),
    ).toEqual(refused(409, "stale-revision"));
    const taken = await send(hub, agent, "topic.write", {
      act: "lead",
      topicId,
      revision: 5,
      idempotencyKey: "again",
    });
    expect(taken.status).toBe(200);
    expect(await unread()).toBe(1);
    expect((await read()).entries).toMatchObject([{ what: "own-words" }]);
    expect((await read({ after: 0 })).entries).toHaveLength(3);
    const history = await send<TopicHistory>(hub, agent, "topic.read", {
      view: "history",
      topicId,
      after: 2,
    });
    expect(history.payload.entries).toMatchObject([
      { what: "answered", numbers: [1] },
      { what: "answered", numbers: [1] },
      {
        what: "own-words",
        numbers: [2],
        text: "Neither of them. Draw it once more.",
      },
      { what: "lead-taken" },
    ]);
  }, 60_000);

  test("later is this person's alone, in a file of its own and in no log", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { cards, lead } = await askedAlice(opened, [
      ...questions(1),
      question("Q2", { dueAtMs: scratch.clock.now() + HOUR }),
    ]);
    const [card, due] = cards as [DecisionCard, DecisionCard];
    await bobsPage(opened);
    await askBobToo(opened, lead.topicId, card.askId);
    const page = await pageOf(opened);
    const file = `${hub.config.databasePath}.topics`;
    expect(existsSync(file)).toBe(false);
    const before = await stores(opened);
    const later = (askId: string, put = true) =>
      press(hub, page, "decision.later", { askId, later: put });
    const now = scratch.clock.now();
    expect((await later(card.askId)).payload).toEqual({
      askId: card.askId,
      untilMs: now + LATER_MS,
    });
    expect((await later(due.askId)).payload.untilMs).toBe(now + HOUR);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await cardOf(hub, page, card.askId)).laterUntilMs).toBe(
      now + LATER_MS,
    );
    const bob = await pageOf(opened, asBob);
    expect((await cardOf(hub, bob, card.askId)).laterUntilMs).toBeNull();
    expect(await stores(opened)).toEqual(before);
    await hub.restart();
    const again = await pageOf(opened);
    expect((await cardOf(hub, again, card.askId)).laterUntilMs).toBe(
      now + LATER_MS,
    );
    scratch.advance(HOUR);
    expect((await cardOf(hub, again, due.askId)).laterUntilMs).toBeNull();
    await press(hub, again, "decision.later", {
      askId: card.askId,
      later: false,
    });
    expect((await cardOf(hub, again, card.askId)).laterUntilMs).toBeNull();
    expect((await stores(opened)).rows).toEqual(before.rows);
  }, 60_000);

  test("the order is stopped work, then what is due, then the oldest", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const soon = scratch.clock.now() + HOUR;
    const { agent, lead, page } = await askedAlice(opened, [
      question("Q1"),
      question("Q2", { dueAtMs: soon + 1 }),
      question("Q3", { stopped: true }),
      question("Q4", { dueAtMs: soon }),
    ]);
    scratch.advance(1_000);
    const other = await newTopic(hub, agent, { title: "Another" });
    await asked(hub, agent, other, [
      question("Q1"),
      question("Q2", { stopped: true, dueAtMs: soon }),
    ]);
    const { waiting, waitingInAll } = await cardsOf(hub, page);
    expect(waitingInAll).toBe(6);
    expect(
      waiting.map(({ topicId, number }) =>
        topicId === lead.topicId ? number : `other ${number}`,
      ),
    ).toEqual(["other 2", 3, 4, 2, 1, "other 1"]);
  }, 60_000);

  test("a person has an hourly end of their own, and neither end stops the other", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, cards, lead } = await askedAlice(opened);
    const [card, second] = cards as [DecisionCard, DecisionCard];
    // As many answers as a topic takes writes, and the agent still asks.
    await opened.change(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<240)
      INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
      SELECT 'work','topic-event','filler',i,'${lead.topicId}',${scratch.clock.now()},'{"what":"answered"}' FROM n`);
    await asked(hub, agent, lead, questions(1, 9));
    const alice = await numberOf(opened, principalOfAlice);
    const told = (count: number, from: number) =>
      opened.change(`WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i+1 FROM n WHERE i<${from + count - 1})
        INSERT INTO entry_comment (p,comment_id,topic_id,entry_id,entry_version,author,session_id,to_agent,text_rev,text_digest,created_ms,removed_ms)
        SELECT 'work','tell_planted_'||i,'${lead.topicId}','${card.askId}',1,'${alice}',NULL,1,1,'sha256:${"0".repeat(64)}',${scratch.clock.now()},NULL FROM n`);
    await told(MAX_PERSON_WRITES_PER_HOUR - 1, 1);
    const page = await pageOf(opened);
    expect((await pressAnswer(hub, page, answerTo(card))).status).toBe(200);
    for (const [kind, payload] of [
      ["decision.answer", answerTo(second)],
      ["decision.tell", wordsTo(second)],
    ] as const)
      await refusedAndUnwritten(
        opened,
        () => press(hub, page, kind, payload),
        429,
        "rate-limited",
      );
    // Another topic of hers has no room of its own.
    const elsewhere = await askedAlice(opened);
    const [other] = elsewhere.cards as [DecisionCard];
    await refusedAndUnwritten(
      opened,
      () => press(hub, page, "decision.tell", wordsTo(other)),
      429,
      "rate-limited",
    );
    scratch.advance(HOUR);
    expect((await pressAnswer(hub, page, answerTo(second))).status).toBe(200);
  }, 60_000);

  test("an erased question takes no answer and no words, and an erased person answers nothing", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, cards } = await askedAlice(opened);
    const [card, second] = cards as [DecisionCard, DecisionCard];
    const [row] = await opened.rows("ask_revision", `ask_id='${card.askId}'`);
    expect(
      await hub.anchor.purgeEvidence(hub.hub.fence, {
        objectId: String(row?.text_object),
        throughRevision: 1,
      }),
    ).toMatchObject({ ok: true });
    expect(await cardOf(hub, page, card.askId)).toMatchObject({
      words: null,
      closedBy: "erased",
    });
    const { text: _text, ...rest } = wordsTo(card);
    for (const [kind, payload] of [
      ["decision.answer", answerTo(card)],
      ["decision.tell", wordsTo(card)],
      ["decision.tell", { ...rest, act: "explain" }],
    ] as const)
      await refusedAndUnwritten(
        opened,
        () => press(hub, page, kind, payload),
        409,
        "attempt-closed",
      );
    const alice = await numberOf(opened, principalOfAlice);
    expect(await hub.hub.removeTopicPerson(alice)).toMatchObject({ ok: true });
    await refusedAndUnwritten(
      opened,
      () => pressAnswer(hub, page, answerTo(second)),
      404,
      "not-found",
    );
  }, 60_000);

  test("the log holds the answers without a name, a key or a word, and gives them all back", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    await opened.keep();
    const { cards } = await askedAlice(opened);
    const page = await pageOf(opened);
    const [card, second] = cards as [DecisionCard, DecisionCard];
    const sent = answerTo(card, "o1", { idempotencyKey: "a-key-of-hers" });
    const first = await pressAnswer(hub, page, sent);
    await pressAnswer(
      hub,
      page,
      answerTo(await cardOf(hub, page, card.askId), "o2"),
    );
    await press(hub, page, "decision.tell", wordsTo(second));
    const { entries, payloads, texts } = opened.log();
    const said = Buffer.concat(
      [...entries, ...payloads].flatMap((row) =>
        Object.values(row).map((value) =>
          value instanceof Uint8Array ? value : Buffer.from(String(value)),
        ),
      ),
    ).toString("latin1");
    for (const never of ["a-key-of-hers", "Neither of them", "Which way"])
      expect({ never, there: said.includes(never) }).toEqual({
        never,
        there: false,
      });
    const events = (await opened.rows("event_record", "family='topic-event'"))
      .map(({ body }) => String(body))
      .join();
    expect(events).not.toMatch(/person:|alice/i);
    expect(
      texts.some(({ bytes }) =>
        Buffer.from(bytes).toString().includes("Neither of them"),
      ),
    ).toBe(true);
    const before = await opened.state();
    await opened.rebuild();
    expect(await opened.state()).toEqual(before);
    expect(await pressAnswer(hub, await pageOf(opened), sent)).toEqual(first);
  }, 90_000);

  test("somebody else's answer shows their name and only the day", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { cards, lead } = await askedAlice(opened);
    const { askId } = cards[0] as DecisionCard;
    await bobsPage(opened);
    await askBobToo(opened, lead.topicId, askId);
    const bob = await pageOf(opened, asBob);
    const card = await cardOf(hub, bob, askId);
    const named = (displayName: string) =>
      hub.viewers.openSession(principalOfBob, {
        groups: [],
        profile: { displayName },
      });
    await named("Sam");
    expect((await pressAnswer(hub, bob, answerTo(card))).status).toBe(200);
    const page = await pageOf(opened);
    const { answer } = await cardOf(hub, page, askId);
    expect(answer).toMatchObject({ you: false, name: "Sam" });
    expect((answer?.atMs ?? 1) % DAY).toBe(0);
    // Bob was asked one question, and sees nothing else of the topic.
    expect((await cardsOf(hub, bob)).waiting).toEqual([]);
    expect(
      await press(hub, bob, "decision.list", { askId: cards[1]?.askId }),
    ).toEqual(refused(404, "not-found"));
    expect(await numberOf(opened, principalOfBob)).toMatch(/^person:/);
  }, 60_000);
});

test("a session that ended while the answer waited writes nothing, and hidden characters are refused", async () => {
  using scratch = enrollmentScratch();
  await using opened = await openTopicHub("SQLite", scratch);
  const { hub } = opened;
  const { page, cards } = await askedAlice(opened);
  const card = cards[0] as DecisionCard;
  const by = {
    person: await numberOf(opened, principalOfAlice),
    operation: "decision.answer",
    keyMark: "mark",
    requestMark: `sha256:${"0".repeat(64)}`,
    decidesIn: () => true,
  } as const;
  const before = await stores(opened);
  expect(
    await hub.hub.answerTopicQuestion(
      { ...by, stands: () => false },
      answerTo(card),
    ),
  ).toEqual({ ok: false, code: "grant-unavailable" });
  expect(await stores(opened)).toEqual(before);
  await refusedAndUnwritten(
    opened,
    () =>
      press(
        hub,
        page,
        "decision.tell",
        wordsTo(card, { text: "Left\u202e and right" }),
      ),
    400,
    "invalid-request",
  );
});

test("a program's token that is not an agent's reads no answers", async () => {
  using scratch = enrollmentScratch();
  await using opened = await openTopicHub("SQLite", scratch);
  const { hub } = opened;
  const { lead } = await askedAlice(opened);
  const program = await tokenOf(hub);
  expect(
    await send(hub, program.headers, "topic.read", {
      view: "answers",
      topicId: lead.topicId,
    }),
  ).toEqual(refused(403, "outside-scope"));
  const other = await tokenOf(hub, AGENT);
  expect(
    await send(hub, other.headers, "topic.read", {
      view: "answers",
      topicId: lead.topicId,
    }),
  ).toEqual(refused(404, "not-found"));
});
