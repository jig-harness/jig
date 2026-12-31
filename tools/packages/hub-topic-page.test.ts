// Scope: the pages of topics on a whole Hub: who gets which part, that absent
// and hidden read the same, that a journal never reaches a member who may not
// lead, that a question shows the wording that was answered, and what archiving
// does to the person's Inbox and to the agent. On SQLite, and on PostgreSQL
// where a test server is given.
import { strict as assert } from "node:assert";
import { describe, expect, test } from "bun:test";
import {
  TOPIC_ARCHIVED,
  TOPIC_NOT_HERE,
} from "../../packages/protocol/src/topic-calls.ts";
import {
  MAX_ARCHIVINGS_PER_HOUR,
  type TopicArchived,
  type TopicPage,
  type TopicPageCall,
  type TopicPaged,
  type TopicQuestionRecord,
  type TopicsListed,
} from "../../packages/protocol/src/topic-page.ts";
import {
  answerTo,
  askBobToo,
  askedAlice,
  bobsPage,
  cardOf,
  cardsOf,
  numberOf,
  press,
  pressAnswer,
  principalOfAlice,
  principalOfBob,
} from "./hub-decision-fixture.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { standing } from "./hub-topic-between-fixture.ts";
import {
  AGENT,
  asked,
  ENGINES,
  everyCall,
  type Lead,
  led,
  newTopic,
  openTopicHub,
  ownTopics,
  question,
  questions,
  send,
  tokenOf,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";
import {
  ALICE,
  DAY,
  HOUR,
  refused,
  signIn,
  terms,
} from "./hub-viewer-requests.ts";

type Headers = Record<string, string>;
const ABSENT = `topic_${"0".repeat(32)}`;
const NOT_HERE = {
  status: 404,
  payload: { code: "not-found", reason: TOPIC_NOT_HERE },
};
const HOSTILE = `<img src=x onerror="alert(1)"> [open](javascript:alert(1))`;

async function read<Answer>(
  hub: TestHub,
  page: Headers,
  kind: TopicPageCall,
  payload: object,
): Promise<Answer> {
  const told = await press<Answer>(hub, page, kind, payload);
  assert.equal(told.status, 200, JSON.stringify(told.payload));
  return told.payload;
}
const listed = (hub: TestHub, page: Headers, payload: object = {}) =>
  read<TopicsListed>(hub, page, "topic.list", payload);
const pageOf = async (hub: TestHub, page: Headers, topicId: string) => {
  const shown = await read<TopicPaged>(hub, page, "topic.page", { topicId });
  assert(shown.view === "topic");
  return shown satisfies TopicPage;
};
const recordOf = (
  hub: TestHub,
  page: Headers,
  topicId: string,
  number: number,
) =>
  read<TopicQuestionRecord>(hub, page, "topic.question", { topicId, number });

let keys = 0;
const archiving = (topicId: string, archived = true) => {
  keys += 1;
  return { topicId, archived, idempotencyKey: `archive-${keys}` };
};

async function noted(hub: TestHub, headers: Headers, lead: Lead, text: string) {
  keys += 1;
  const { status, payload } = await send<Lead>(hub, headers, "topic.write", {
    act: "journal",
    ...led(lead),
    text,
    idempotencyKey: `journal-${keys}`,
  });
  assert.equal(status, 200, JSON.stringify(payload));
  return { ...lead, ...payload };
}
const BRIEF = {
  nextAct: "Draw the page",
  owed: "The numbers",
  running: "The build",
  cautions: HOSTILE,
};

/** A topic of Alice with a brief, three entries and three questions, of which
 * she answered the first. */
async function filled(opened: TopicHub) {
  const { hub } = opened;
  const agent = await tokenOf(hub, AGENT);
  let lead = await newTopic(hub, agent.headers);
  const brief = await send<Lead>(hub, agent.headers, "topic.write", {
    act: "brief",
    ...led(lead),
    brief: BRIEF,
    idempotencyKey: `brief-${lead.topicId}`,
  });
  lead = { ...lead, ...brief.payload };
  for (const text of ["First", HOSTILE, "Third"])
    lead = await noted(hub, agent.headers, lead, text);
  const all = await asked(hub, agent.headers, lead, questions(3));
  const [first] = all.asked;
  assert(first);
  const card = await cardOf(hub, agent.page, first.askId);
  const answered = await pressAnswer(hub, agent.page, answerTo(card, "o2"));
  assert.equal(answered.status, 200);
  return { agent: agent.headers, page: agent.page, lead: all, card };
}
const share = (opened: TopicHub, bob: string, topicId: string, role: string) =>
  opened.change(
    `INSERT INTO topic_member (p,principal,topic_id,role) VALUES ('work','${bob}','${topicId}','${role}')`,
  );
const everyRead = (topicId: string) =>
  [
    ["topic.page", { topicId }],
    ["topic.page", { topicId, more: { part: "settled", after: 1 } }],
    ["topic.page", { topicId, more: { part: "journal", after: 9 } }],
    ["topic.question", { topicId, number: 1 }],
    ["topic.archive", archiving(topicId)],
  ] as const;

describe.each(ENGINES)("on %s", (engine) => {
  test("the owner reads the brief, what waits, what is settled and the journal", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, lead, card } = await filled(opened);
    const { topicId } = lead;
    const at = scratch.clock.now();
    const list = await listed(hub, page);
    expect(list).toEqual({
      serverTimeMs: at,
      topics: [
        {
          topicId,
          title: "Where the shelf goes",
          role: "owner",
          waiting: 2,
          changedAtMs: at,
        },
      ],
      archivedInAll: 0,
    });
    const shown = await pageOf(hub, page, topicId);
    expect(shown).toMatchObject({
      view: "topic",
      topicId,
      role: "owner",
      title: "Where the shelf goes",
      state: "active",
      brief: BRIEF,
      lead: { you: true, name: null, sinceMs: at },
      reportedAtMs: at,
      settledInAll: 1,
      settled: { more: false },
      journal: { more: false },
    });
    expect(shown.waiting.map(({ number }) => number)).toEqual([2, 3]);
    expect(shown.waiting[0]).toMatchObject({
      question: "Which way for Q2?",
      policy: "ordinary",
      waits: false,
    });
    expect(shown.settled.entries).toEqual([
      {
        number: 1,
        question: "Which way for Q1?",
        state: "answered",
        answer: { option: "Left", you: true, name: null, atMs: at },
      },
    ]);
    // Neither the lead, the brief, the questions nor the answer stand in it.
    expect(shown.journal?.entries.map(({ text }) => text)).toEqual([
      "Third",
      HOSTILE,
      "First",
    ]);
    expect(await recordOf(hub, page, topicId, 1)).toMatchObject({
      askId: card.askId,
      topicTitle: "Where the shelf goes",
      state: "answered",
      wording: 1,
      newest: 1,
      answer: { option: "o2", you: true, name: null, atMs: at, how: "browser" },
      replacedBy: [],
      yours: true,
      archived: false,
    });
  }, 60_000);

  test("an answer that the person did not press in Jig never reads as theirs", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, lead, cards } = await askedAlice(opened);
    // With a name, one that should not be told would show.
    await hub.viewers.openSession(principalOfAlice, {
      groups: [],
      profile: { displayName: "Ada" },
    });
    const { topicId } = lead;
    for (const card of cards) await pressAnswer(hub, page, answerTo(card));
    const reads = async () => ({
      entries: (await pageOf(hub, page, topicId)).settled.entries,
      records: [
        await recordOf(hub, page, topicId, 1),
        await recordOf(hub, page, topicId, 2),
      ],
    });
    const before = await reads();
    // A later release writes such a row. This one can meet it on the way back.
    await opened.changeNow(
      `UPDATE ask_answer SET how='reported',reporter='session:${"2".repeat(32)}' WHERE ask_id='${cards[1]?.askId}'`,
    );
    const now = scratch.clock.now();
    const somebodys = { you: false, name: null, atMs: now - (now % DAY) };
    const { entries, records } = await reads();
    // The person's own press reads as before, and of the other one only whose
    // it is, when and how it came.
    expect(entries).toEqual(
      before.entries.map((entry) =>
        entry.number === 2 && entry.answer
          ? { ...entry, answer: { ...entry.answer, ...somebodys } }
          : entry,
      ),
    );
    const [own, reported] = before.records;
    assert(reported?.answer, "no answer");
    const answer = {
      ...reported.answer,
      ...somebodys,
      how: "reported" as const,
    };
    expect(records).toEqual([own, { ...reported, answer }] as typeof records);
  }, 60_000);

  test("each role gets its own parts, and nobody else learns that the topic is there", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { lead } = await filled(opened);
    const { topicId } = lead;
    const bobs = await bobsPage(opened);
    const bob = await numberOf(opened, principalOfBob);
    scratch.advance(5 * HOUR);

    const outside = async () => {
      expect((await listed(hub, bobs)).topics.map((one) => one.title)).toEqual([
        "Where the shelf goes",
      ]);
      expect(
        (await listed(hub, bobs)).topics.some((one) => one.topicId === topicId),
      ).toBe(false);
      const [hidden, absent] = [everyRead(topicId), everyRead(ABSENT)];
      for (const [index, [kind, payload]] of hidden.entries()) {
        const told = await press(hub, bobs, kind, payload);
        expect({ kind, ...told }).toEqual({ kind, ...NOT_HERE });
        expect(await press(hub, bobs, kind, absent[index]?.[1] ?? {})).toEqual(
          told,
        );
      }
    };
    await outside();
    await share(opened, bob, topicId, "asked");
    await outside();

    await opened.change(
      `UPDATE topic_member SET role='member' WHERE principal='${bob}' AND topic_id='${topicId}'`,
    );
    const day = (atMs: number) => atMs - (atMs % DAY);
    const shown = await pageOf(hub, bobs, topicId);
    expect(shown).toMatchObject({ role: "member", brief: BRIEF });
    expect(shown.waiting).toHaveLength(2);
    expect("journal" in shown).toBe(false);
    expect(JSON.stringify(shown)).not.toContain("Third");
    // Nobody reads when somebody else works.
    for (const time of [
      shown.changedAtMs,
      ...shown.waiting.map(({ askedAtMs }) => askedAtMs),
      (await recordOf(hub, bobs, topicId, 2)).askedAtMs,
      shown.reportedAtMs ?? 1,
      shown.lead?.sinceMs ?? 1,
      shown.settled.entries[0]?.answer?.atMs ?? 1,
    ])
      expect(time).toBe(day(time));
    expect(shown.lead).toMatchObject({ you: false });
    for (const [kind, payload] of everyRead(topicId)) {
      const told = await press(hub, bobs, kind, payload);
      const closed =
        kind === "topic.archive" || "part" in Object(Object(payload).more)
          ? Object(payload).more?.part !== "settled"
          : false;
      expect({ kind, payload, status: told.status }).toEqual({
        kind,
        payload,
        status: closed ? 404 : 200,
      });
      if (closed) expect(told).toEqual(NOT_HERE);
      expect(JSON.stringify(told)).not.toContain("Third");
    }
    expect(await recordOf(hub, bobs, topicId, 1)).toMatchObject({
      yours: false,
      answer: { you: false },
    });

    await opened.change(
      `UPDATE topic_member SET role='may-lead' WHERE principal='${bob}' AND topic_id='${topicId}'`,
    );
    expect(
      (await pageOf(hub, bobs, topicId)).journal?.entries.map(
        ({ text }) => text,
      ),
    ).toEqual(["Third", HOSTILE, "First"]);
    expect(await press(hub, bobs, "topic.archive", archiving(topicId))).toEqual(
      NOT_HERE,
    );
    for (const state of ["frozen", "deleted"]) {
      await opened.change(
        `UPDATE topic SET state='${state}' WHERE topic_id='${topicId}'`,
      );
      await outside();
    }
  }, 60_000);

  test("the time of a question is exact only for whoever led when it was asked, also for the owner", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, lead } = await filled(opened);
    const { topicId } = lead;
    const atMs = scratch.clock.now();
    const bobs = await bobsPage(opened);
    const bob = await numberOf(opened, principalOfBob);
    await share(opened, bob, topicId, "may-lead");
    // Bob led for a while, and his agent asked question 2 then.
    await opened.change(
      `INSERT INTO topic_lead (p,topic_id,term,principal,session_id,key_digest,seen_seq,taken_ms,ended_ms,ended_why)
        SELECT p,topic_id,2,'${bob}','session:${"3".repeat(32)}',key_digest,0,taken_ms,taken_ms,'released' FROM topic_lead
        WHERE topic_id='${topicId}' AND term=1`,
    );
    await opened.change(
      `UPDATE ask SET term=2 WHERE topic_id='${topicId}' AND number=2`,
    );
    const timesOf = async (who: Headers) => {
      const { waiting } = await pageOf(hub, who, topicId);
      const records = [
        await recordOf(hub, who, topicId, 2),
        await recordOf(hub, who, topicId, 3),
      ];
      expect(JSON.stringify([waiting, records])).not.toContain("person:");
      expect(records.map(({ askedAtMs }) => askedAtMs)).toEqual(
        waiting.map(({ askedAtMs }) => askedAtMs),
      );
      return waiting.map(({ number, askedAtMs }) => [number, askedAtMs]);
    };
    const day = atMs - (atMs % DAY);
    expect(day).not.toBe(atMs);
    expect(await timesOf(page)).toEqual([
      [2, day],
      [3, atMs],
    ]);
    expect(await timesOf(bobs)).toEqual([
      [2, atMs],
      [3, day],
    ]);
  }, 60_000);

  test("the time of a change is the day also once somebody who had a part is gone", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, lead } = await filled(opened);
    const { topicId } = lead;
    const atMs = scratch.clock.now();
    const day = atMs - (atMs % DAY);
    await bobsPage(opened);
    const bob = await numberOf(opened, principalOfBob);
    const times = async () => [
      (await pageOf(hub, page, topicId)).changedAtMs,
      (await listed(hub, page)).topics[0]?.changedAtMs,
    ];
    expect(await times()).toEqual([atMs, atMs]);
    // Bob is no member. He once led, answered, or wrote to the leading agent.
    for (const [trace, undo] of [
      [
        `INSERT INTO topic_lead (p,topic_id,term,principal,session_id,key_digest,seen_seq,taken_ms,ended_ms,ended_why)
          SELECT p,topic_id,2,'${bob}','session:${"3".repeat(32)}',key_digest,0,taken_ms,taken_ms,'released' FROM topic_lead
          WHERE topic_id='${topicId}' AND term=1`,
        `DELETE FROM topic_lead WHERE principal='${bob}'`,
      ],
      [
        `UPDATE ask_answer SET actor='${bob}'`,
        `UPDATE ask_answer SET actor=(SELECT principal FROM topic_member WHERE topic_id='${topicId}')`,
      ],
      [
        `INSERT INTO entry_comment (p,comment_id,topic_id,entry_id,entry_version,author,
            session_id,to_agent,text_rev,text_digest,created_ms,removed_ms)
          SELECT p,'tell_${"4".repeat(32)}',topic_id,ask_id,1,'${bob}',NULL,1,1,'d',asked_ms,NULL FROM ask
          WHERE topic_id='${topicId}' AND number=2`,
        `DELETE FROM entry_comment WHERE author='${bob}'`,
      ],
    ] as const) {
      await opened.change(trace);
      expect(await times()).toEqual([day, day]);
      await opened.change(undo);
      expect(await times()).toEqual([atMs, atMs]);
    }
  }, 60_000);

  test("words that were erased are gone at the next read, though the topic stands still", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, lead } = await filled(opened);
    const { topicId } = lead;
    const before = await pageOf(hub, page, topicId);
    const [row] = await opened.rows("ask_revision", "asked_ms>0");
    const objectId = String(row?.text_object);
    expect(
      await hub.anchor.purgeEvidence(hub.hub.fence, {
        objectId,
        throughRevision: 1,
      }),
    ).toMatchObject({ ok: true });
    const after = await pageOf(hub, page, topicId);
    expect(after.revision).toBe(before.revision);
    const erased = ({ waiting, settled }: TopicPage) =>
      [...waiting, ...settled.entries].filter((one) => one.question === null);
    expect([erased(before).length, erased(after).length]).toEqual([0, 1]);
  }, 60_000);

  test("a question that was asked again shows the wording that was answered", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, lead } = await filled(opened);
    const { topicId } = lead;
    const [one, two, three] = lead.asked;
    assert(one && two && three);
    // No operation revises a question yet. These are the rows of one that does,
    // with the words of question 3 as the new wording of question 1.
    await opened.change(
      `INSERT INTO ask_revision (p,ask_id,revision,content_digest,text_object,asked_ms)
        SELECT p,'${one.askId}',2,content_digest,text_object,asked_ms FROM ask_revision WHERE ask_id='${three.askId}'`,
    );
    await opened.change(
      `UPDATE ask SET revision=2,content_digest=(SELECT content_digest FROM ask WHERE ask_id='${three.askId}')
        WHERE ask_id='${one.askId}'`,
    );
    await opened.change(
      `INSERT INTO ask_link (p,topic_id,ask_id,relation,peer_id,option_id,closes)
        VALUES ('work','${topicId}','${two.askId}','replaces','${one.askId}','',0)`,
    );
    const { settled } = await pageOf(hub, page, topicId);
    expect(settled.entries[0]).toMatchObject({
      number: 1,
      question: "Which way for Q1?",
      answer: { option: "Left" },
    });
    const record = await recordOf(hub, page, topicId, 1);
    expect(record).toMatchObject({ wording: 1, newest: 2, replacedBy: [2] });
    expect(record.words?.wording.call.question).toBe("Which way for Q1?");
    expect(await recordOf(hub, page, topicId, 2)).toMatchObject({
      state: "open",
      answer: null,
    });
    expect(
      await press(hub, page, "topic.question", { topicId, number: 4 }),
    ).toEqual(NOT_HERE);
  }, 60_000);

  test("a long topic comes page by page, and each page asks for access again", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const agent = await tokenOf(hub, AGENT);
    let lead = await newTopic(hub, agent.headers);
    const { topicId } = lead;
    const texts = Array.from({ length: 45 }, (_, at) => `Entry ${at + 1}`);
    for (const text of texts)
      lead = await noted(hub, agent.headers, lead, text);
    for (let from = 1; from <= 25; from += 5)
      lead = await asked(hub, agent.headers, lead, questions(5, from));
    const { waiting } = await cardsOf(hub, agent.page);
    expect(waiting).toHaveLength(25);
    for (const card of waiting) {
      scratch.advance(1_000);
      expect((await pressAnswer(hub, agent.page, answerTo(card))).status).toBe(
        200,
      );
    }
    const page = await pageOf(hub, agent.page, topicId);
    const entries = [...(page.journal?.entries ?? [])];
    const answered = [...page.settled.entries];
    expect([entries.length, answered.length]).toEqual([20, 20]);
    expect(page.settledInAll).toBe(25);
    let more = true;
    while (more) {
      const after = entries.at(-1)?.revision;
      const next = await read<TopicPaged>(hub, agent.page, "topic.page", {
        topicId,
        more: { part: "journal", after },
      });
      assert(next.view === "journal");
      entries.push(...next.journal.entries);
      ({ more } = next.journal);
    }
    expect(entries.map(({ text }) => text)).toEqual(texts.toReversed());
    const rest = await read<TopicPaged>(hub, agent.page, "topic.page", {
      topicId,
      more: { part: "settled", after: answered.at(-1)?.number },
    });
    assert(rest.view === "settled");
    expect(rest.settled.more).toBe(false);
    expect(
      [...answered, ...rest.settled.entries].map(({ number }) => number),
    ).toEqual(waiting.map(({ number }) => number).toReversed());

    // Bob read the first page. He is a member no more when he asks for the next.
    const bobs = await bobsPage(opened);
    const bob = await numberOf(opened, principalOfBob);
    await share(opened, bob, topicId, "may-lead");
    expect((await pageOf(hub, bobs, topicId)).journal?.more).toBe(true);
    await opened.change(
      `DELETE FROM topic_member WHERE principal='${bob}' AND topic_id='${topicId}'`,
    );
    for (const part of ["journal", "settled"])
      expect(
        await press(hub, bobs, "topic.page", {
          topicId,
          more: { part, after: 20 },
        }),
      ).toEqual(NOT_HERE);
  }, 60_000);

  test("more topics than one page holds are all listed, each once", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    let agent = await tokenOf(hub, AGENT);
    const made: string[] = [];
    for (let at = 0; at < 53; at += 1) {
      if (at % 20 === 0) {
        scratch.advance(HOUR + 1);
        agent = await tokenOf(hub, AGENT);
      }
      // Three at a time have the same moment.
      if (at % 3 === 0) scratch.advance(1);
      const { topicId } = await newTopic(hub, agent.headers, {
        title: `Topic ${at}`,
      });
      made.push(topicId);
    }
    const { page } = agent;
    const first = await listed(hub, page);
    expect(first.topics).toHaveLength(50);
    const { next = "" } = first;
    // Nobody can read the time in the place, or use somebody else's.
    const last = first.topics.at(-1);
    const bare = Buffer.from(next, "base64url").toString("latin1");
    for (const secret of [last?.topicId, last?.changedAtMs])
      expect(bare).not.toContain(String(secret));
    const bobs = await bobsPage(opened);
    for (const [who, payload] of [
      [bobs, { after: next }],
      [page, { after: next, archived: true }],
      [page, { after: `${next.slice(0, -4)}AAAA` }],
    ] as const)
      expect(await press(hub, who, "topic.list", payload)).toMatchObject({
        status: 400,
        payload: { code: "invalid-cursor" },
      });
    const second = await listed(hub, page, { after: next });
    expect([second.topics.length, second.next]).toEqual([3, undefined]);
    // The place stays where it was when its own topic changes or goes.
    const where = `topic_id='${last?.topicId}'`;
    for (const change of [
      `UPDATE topic SET changed_ms=changed_ms+${HOUR} WHERE ${where}`,
      `UPDATE topic SET state='frozen' WHERE ${where}`,
      `DELETE FROM topic_member WHERE ${where}`,
    ]) {
      await opened.change(change);
      expect((await listed(hub, page, { after: next })).topics).toEqual(
        second.topics,
      );
    }
    const all = [...first.topics, ...second.topics];
    expect(new Set(all.map(({ topicId }) => topicId))).toEqual(new Set(made));
    expect(all.map(({ changedAtMs }) => changedAtMs)).toEqual(
      all.map(({ changedAtMs }) => changedAtMs).toSorted((a, b) => b - a),
    );
  }, 60_000);

  test("an archived topic stays readable and asks nothing, and all of it is back once it is taken back", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead } = await filled(opened);
    const { topicId } = lead;
    const stranger = await tokenOf(hub, AGENT);
    await opened.keep();
    const before = await cardsOf(hub, page);
    expect(before.waitingInAll).toBe(2);
    const wanted = archiving(topicId);
    const done = await press<TopicArchived>(hub, page, "topic.archive", wanted);
    expect(done).toEqual({
      status: 200,
      payload: { topicId, archived: true, revision: expect.any(Number) },
    });
    // The lost reply comes again, and to archive it twice changes nothing.
    expect(await press(hub, page, "topic.archive", wanted)).toEqual(done);
    // Asked again with new keys it is no news, and the topic stands as it was.
    const told = () =>
      Promise.all(
        ["topic", "event_record"].map((table) => opened.rows(table, "1=1")),
      );
    const quiet = await told();
    for (let turn = 0; turn < 5; turn += 1)
      expect(
        await press(hub, page, "topic.archive", archiving(topicId)),
      ).toEqual(done);
    expect(await told()).toEqual(quiet);
    const [event] = await opened.rows(
      "event_record",
      `family='topic-event' AND revision=${done.payload.revision}`,
    );
    expect(JSON.parse(String(event?.body))).toEqual({
      version: 1,
      what: "archived",
      term: lead.term,
    });
    expect(
      await press(hub, page, "topic.archive", { ...wanted, archived: false }),
    ).toMatchObject({ status: 409, payload: { code: "key-reused" } });

    expect(await cardsOf(hub, page)).toMatchObject({
      waiting: [],
      waitingInAll: 0,
    });
    const now = await listed(hub, page);
    expect(now).toMatchObject({ topics: [], archivedInAll: 1 });
    // The token form offers it to no next agent.
    expect((await ownTopics(hub, page)).topics).toEqual([]);
    expect(await listed(hub, page, { archived: true })).toMatchObject({
      topics: [{ topicId }],
    });
    expect(await pageOf(hub, page, topicId)).toMatchObject({
      state: "archived",
      brief: BRIEF,
      waiting: [{ number: 2 }, { number: 3 }],
    });
    expect(await recordOf(hub, page, topicId, 2)).toMatchObject({
      archived: true,
      yours: false,
    });
    const closed = {
      status: 409,
      payload: { code: "attempt-closed", reason: TOPIC_ARCHIVED },
    };
    const calls = everyCall({ ...lead, revision: done.payload.revision });
    for (const [kind, payload] of calls) {
      expect({ kind, ...(await send(hub, agent, kind, payload)) }).toEqual({
        kind,
        ...closed,
      });
      // A token that doesn't use this topic learns nothing.
      expect(await send(hub, stranger.headers, kind, payload)).toEqual(
        NOT_HERE,
      );
    }
    const state = await opened.state();
    await opened.rebuild();
    expect(await opened.state()).toEqual(state);

    const back = await press<TopicArchived>(
      hub,
      page,
      "topic.archive",
      archiving(topicId, false),
    );
    expect(back.payload).toEqual({
      topicId,
      archived: false,
      revision: done.payload.revision + 1,
    });
    expect((await cardsOf(hub, page)).waiting).toEqual(before.waiting);
    expect((await ownTopics(hub, page)).topics).toMatchObject([{ topicId }]);
    // The agent goes on with its lead, once it has read the new revision.
    const again = { ...lead, revision: back.payload.revision };
    await asked(hub, agent, again, [question("Later")]);
    // Its history names no kind that an older command doesn't know.
    const { payload } = await send(hub, agent, "topic.read", {
      view: "history",
      topicId,
    });
    const kinds = (payload.entries as { what: string }[]).map(
      ({ what }) => what,
    );
    expect(kinds).not.toContain("archived");
    expect(kinds).not.toContain("taken-back");
    expect(kinds.at(-1)).toBe("asked");
  }, 60_000);

  test("a press for the state that a topic has is kept and counted like any other", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, lead } = await askedAlice(opened);
    const { topicId } = lead;
    const archive = (asked: ReturnType<typeof archiving>) =>
      press<TopicArchived>(hub, page, "topic.archive", asked);
    await archive(archiving(topicId));
    // Its reply is lost, the topic is taken back, and then it comes again.
    const idle = archiving(topicId);
    const said = await archive(idle);
    expect(said).toMatchObject({ status: 200, payload: { archived: true } });
    expect((await archive(archiving(topicId, false))).status).toBe(200);
    expect(await archive(idle)).toEqual(said);
    expect(await opened.rows("topic", "state='active'")).toHaveLength(1);
    // Nobody writes without an end, also not by changing nothing.
    const statuses: number[] = [];
    for (let turn = 0; turn < 100; turn += 1)
      statuses.push((await archive(archiving(topicId, false))).status);
    const left = MAX_ARCHIVINGS_PER_HOUR - 3;
    expect(statuses.filter((status) => status === 200)).toHaveLength(left);
    expect(new Set(statuses.slice(left))).toEqual(new Set([429]));
    // A repeat is no new press, and the limit ends with the hour.
    expect(await archive(idle)).toEqual(said);
    scratch.advance(HOUR + 1);
    const { page: later } = await tokenOf(hub, AGENT);
    expect(
      (await press(hub, later, "topic.archive", archiving(topicId))).status,
    ).toBe(200);
  }, 60_000);

  test("archiving and an agent's writes have a limit each, and neither uses up the other", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead } = await askedAlice(opened);
    const { topicId } = lead;
    // As many events as the topic takes from agents in an hour, of its owner.
    for (const [at, what] of ["archived", "taken-back"].entries())
      await opened.change(
        `INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
        SELECT 'work','topic-event','older-${at}',n,'${topicId}',${scratch.clock.now()},'{"what":"${what}"}'
        FROM (WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<240) SELECT n FROM s) x`,
      );
    await noted(hub, agent, lead, "Still written");
    await opened.change("DELETE FROM event_record WHERE entity LIKE 'older-%'");
    // As many events as the topic takes from agents in an hour.
    await opened.change(
      `INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
        SELECT 'work','inbox-message','filler',n,'${topicId}',${scratch.clock.now()},'{"version":1}'
        FROM (WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<250) SELECT n FROM s) x`,
    );
    for (let turn = 0; turn < MAX_ARCHIVINGS_PER_HOUR; turn += 1)
      expect(
        (
          await press(
            hub,
            page,
            "topic.archive",
            archiving(topicId, turn % 2 === 0),
          )
        ).status,
      ).toBe(200);
    const state = await opened.state();
    expect(
      await press(hub, page, "topic.archive", archiving(topicId)),
    ).toMatchObject({ status: 429, payload: { code: "rate-limited" } });
    expect(await opened.state()).toEqual(state);
    scratch.advance(HOUR + 1);
    const { page: later } = await tokenOf(hub, AGENT);
    expect(
      (await press(hub, later, "topic.archive", archiving(topicId))).status,
    ).toBe(200);
  }, 60_000);

  test("whoever lost access while the words were read gets none of them", async () => {
    using scratch = enrollmentScratch();
    const log = standing();
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: log.wrap,
    });
    const { hub } = opened;
    const { page, lead } = await filled(opened);
    const { topicId } = lead;
    const reads = [
      ["topic-brief", "topic.list", {}],
      ["topic-brief", "topic.page", { topicId }],
      ["topic-text", "topic.page", { topicId }],
      [
        "topic-text",
        "topic.page",
        { topicId, more: { part: "journal", after: 99 } },
      ],
      [
        "topic-text",
        "topic.page",
        { topicId, more: { part: "settled", after: 99 } },
      ],
      ["topic-text", "topic.question", { topicId, number: 1 }],
    ] as const;
    for (const [at, kind, payload] of reads) {
      await hub.admin.allowViewer(terms);
      const held = log.arm(at);
      const reading = press(hub, page, kind, payload);
      await held.reached;
      await hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
      held.open();
      const told = await reading;
      expect({ kind, status: told.status }).toEqual({ kind, status: 403 });
      expect(Object.keys(told.payload).sort()).toEqual(["code", "reason"]);
    }
    // Her number is gone, while her session still stands.
    await hub.admin.allowViewer(terms);
    const number = await numberOf(opened, principalOfAlice);
    const held = log.arm("topic-text");
    const reading = press(hub, page, "topic.page", { topicId });
    await held.reached;
    expect(await hub.hub.removeTopicPerson(number)).toMatchObject({ ok: true });
    held.open();
    expect(await reading).toEqual(NOT_HERE);
  }, 60_000);

  test("whoever lost access while a name was looked up gets nothing, and a lower role no journal", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { lead } = await filled(opened);
    const { topicId } = lead;
    const page = await bobsPage(opened);
    const bob = await numberOf(opened, principalOfBob);
    await share(opened, bob, topicId, "may-lead");
    const storage = hub.hub;
    const find = storage.findTopicPrincipal;
    const bobs = `principal='${bob}' AND topic_id='${topicId}'`;
    let during: string | undefined;
    Object.assign(storage, {
      async findTopicPrincipal(...asked: Parameters<typeof find>) {
        const found = await find(...asked);
        const change = during;
        during = undefined;
        if (change) await opened.changeNow(change);
        return found;
      },
    });
    during = `UPDATE topic_member SET role='member' WHERE ${bobs}`;
    const lower = await pageOf(hub, page, topicId);
    expect(lower.role).toBe("member");
    expect(lower).not.toHaveProperty("journal");
    for (const payload of [
      { topicId },
      { topicId, more: { part: "settled", after: 99 } },
      { topicId, number: 1 },
    ]) {
      during = `DELETE FROM topic_member WHERE ${bobs}`;
      const kind = "number" in payload ? "topic.question" : "topic.page";
      expect((await press(hub, page, kind, payload)) as object, kind).toEqual(
        NOT_HERE,
      );
      expect(during).toBeUndefined();
      // Unlike `share`, this doesn't restart the Hub that is watched here.
      await opened.changeNow(
        `INSERT INTO topic_member (p,principal,topic_id,role) VALUES ('work','${bob}','${topicId}','member')`,
      );
    }
  }, 60_000);

  test("no token opens a page of topics, and a sign-in needs its own proof", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead } = await filled(opened);
    const { cookie, write } = await signIn(hub);
    const program = await tokenOf(hub);
    const before = await opened.state();
    for (const [kind, payload] of [
      ["topic.list", {}] as const,
      ...everyRead(lead.topicId),
    ]) {
      for (const [headers, status] of [
        [agent, 403],
        [program.headers, 403],
        [{ Authorization: `Bearer ${"x".repeat(43)}` }, 401],
        [{}, 401],
      ] as const)
        expect({
          kind,
          status: (await press(hub, headers, kind, payload)).status,
        }).toEqual({ kind, status });
      expect(await press(hub, cookie, kind, payload, "auth")).toEqual(
        refused(403, "csrf-failed"),
      );
      if (kind !== "topic.archive")
        expect((await press(hub, write, kind, payload, "auth")).status).toBe(
          200,
        );
    }
    expect(await opened.state()).toEqual(before);
  }, 60_000);

  test("a question for Bob is his to answer, and the topic stays closed to him", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { lead } = await filled(opened);
    const bobs = await bobsPage(opened);
    const [, second] = lead.asked;
    assert(second);
    await askBobToo(opened, lead.topicId, second.askId);
    expect((await cardsOf(hub, bobs)).waitingInAll).toBe(1);
    expect(
      await press(hub, bobs, "topic.question", {
        topicId: lead.topicId,
        number: 2,
      }),
    ).toEqual(NOT_HERE);
  }, 60_000);
});
