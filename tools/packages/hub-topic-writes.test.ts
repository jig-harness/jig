// Scope: an agent opens a topic and asks up to five questions, over the Hub's
// real listener: what is kept, what a refusal leaves, what a repeat answers,
// and what a rebuild from the permanent log brings back. On SQLite, and on
// PostgreSQL where a test server is given.
import { describe, expect, test } from "bun:test";
import {
  MAX_ASK_TEXT_BYTES,
  MAX_BRIEF_CHARACTERS,
  MAX_OPEN_QUESTIONS,
  MAX_QUESTION_TEXT_BYTES,
  MAX_QUESTIONS_PER_HOUR,
  MAX_RESUME_BYTES,
  MAX_TOPICS_PER_HOUR,
  NO_CHANGES,
  type OneQuestion,
  type ResumedTopic,
  type TopicHistory,
} from "../../packages/protocol/src/topic-calls.ts";
import { MAX_ENTRY_EVIDENCE_BYTES } from "../../packages/hub/src/recovery-log/port.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  AGENT,
  asked,
  ENGINES,
  type Lead,
  led,
  newTopic,
  openTopicHub,
  question,
  questions,
  send,
  tokenOf,
} from "./hub-topic-write-fixture.ts";
import { HOUR, principalOfAlice } from "./hub-viewer-requests.ts";

const BRIEF = {
  nextAct: "Draw the page again",
  owed: "The figures of May",
  running: "Nothing",
  cautions: "The old page stays until June",
};

describe.each(ENGINES)("on %s", (engine) => {
  test("a topic takes five questions, and four are left when one is erased", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, headers, { brief: BRIEF });
    expect(topic).toEqual({
      topicId: expect.stringMatching(/^topic_[0-9a-f]{32}$/),
      revision: 1,
      term: 1,
      leadKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    const list = questions(5);
    const { asked: receipt, revision } = await asked(hub, headers, topic, list);
    expect(revision).toBe(2);
    expect(receipt.map(({ number }) => number)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(receipt.map(({ policy }) => policy))).toEqual(
      new Set(["ordinary"]),
    );

    const { topicId } = topic;
    const one = (number: number) =>
      send<OneQuestion>(hub, headers, "topic.read", {
        view: "question",
        topicId,
        number,
      });
    for (const [index, sent] of list.entries()) {
      const { status, payload } = await one(index + 1);
      expect(status).toBe(200);
      expect(payload).toMatchObject({
        askId: receipt[index]?.askId ?? "",
        number: index + 1,
        state: "open",
        device: "unstated",
        dueAtMs: null,
      });
      const { call } = sent.wording;
      const [left, right] = call.options;
      // The recommended option comes first, and the Hub names each itself.
      expect(payload.words).toEqual({
        wording: {
          ...sent.wording,
          call: { ...call, options: [right, left] },
        },
        holdsUp: sent.holdsUp,
        effects: sent.effects,
        combinedOptions: {},
        act: null,
        optionKeys: { o1: "b", o2: "a" },
      } as never);
    }

    const [, , third] = await opened.rows("ask_revision");
    const objectId = String(third?.text_object);
    const number = Number(/\.(\d)\./.exec(objectId)?.[1]);
    expect(
      await hub.anchor.purgeEvidence(hub.hub.fence, {
        objectId,
        throughRevision: 1,
      }),
    ).toMatchObject({ ok: true });
    for (const when of ["at once", "after a restart"]) {
      for (let at = 1; at <= 5; at++) {
        const { status, payload } = await one(at);
        expect({ when, at, status, erased: payload.words === null }).toEqual({
          when,
          at,
          status: 200,
          erased: at === number,
        });
      }
      await hub.restart();
    }
    expect(
      (await send(hub, headers, "topic.read", { view: "brief", topicId }))
        .payload,
    ).toMatchObject({ title: "Where the shelf goes", brief: BRIEF });
  }, 60_000);

  test("one bad question refuses the call, and nothing of it is kept", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, headers);
    const before = await opened.state();
    const log = opened.log();
    const [good, other] = questions(2);
    const { wording } = question("Q3");
    const bad: Readonly<Record<string, object>> = {
      "no effect for an option": question("Q3", { effects: { a: "Left." } }),
      "an effect for no option": question("Q3", {
        effects: { a: "Left.", b: "Right.", c: "None." },
      }),
      "a name that is there twice": question("Q1"),
      "a recommended option that is not there": {
        ...question("Q3"),
        wording: { ...wording, call: { ...wording.call, recommended: "z" } },
      },
      "one option only": {
        ...question("Q3"),
        wording: {
          ...wording,
          call: {
            ...wording.call,
            options: wording.call.options.slice(1),
          },
        },
      },
      "a hidden character": question("Q3", { holdsUp: ["The \u202e page"] }),
      "a name of an option that shows less": {
        ...question("Q3"),
        wording: {
          ...wording,
          call: {
            ...wording.call,
            options: wording.call.options.map((one, index) =>
              index ? one : { ...one, name: "Left\u3164" },
            ),
          },
        },
      },
      "a question that shows less": {
        ...question("Q3"),
        wording: {
          ...wording,
          call: { ...wording.call, question: "Which\u00ad way for Q3?" },
        },
      },
      "a wording that is no question": { ...question("Q3"), wording: {} },
      "an unknown field": { ...question("Q3"), links: [], assignee: "bob" },
      "an answer": { ...question("Q3"), answer: "a" },
      "a text above the limit of one": question("Q3", {
        holdsUp: Array.from({ length: 32 }, () => "é".repeat(256)),
      }),
    };
    for (const [name, one] of Object.entries(bad)) {
      const { status, payload } = await send(hub, headers, "decision.ask", {
        ...led(topic),
        idempotencyKey: name.replaceAll(" ", "-"),
        questions: [good, other, one],
      });
      expect({ name, status, code: payload.code }).toEqual({
        name,
        status: 400,
        code: "invalid-request",
      });
      // A refusal names the place and never the words.
      expect(JSON.stringify(payload)).not.toContain("Which way");
    }
    for (const list of [[], questions(6)])
      expect(
        (
          await send(hub, headers, "decision.ask", {
            ...led(topic),
            idempotencyKey: `count-${list.length}`,
            questions: list,
          })
        ).status,
      ).toBe(400);
    expect(await opened.state()).toEqual(before);
    expect(opened.log()).toEqual(log);
    // No number was used, and the Hub goes on.
    const { asked: receipt } = await asked(hub, headers, topic, questions(2));
    expect(receipt.map(({ number }) => number)).toEqual([1, 2]);
    expect(hub.hub.serving()).toBe(true);
  }, 60_000);

  test("texts above the limits of the call are refused before the write", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, headers);
    const before = [await opened.state(), opened.log()];
    // Each fits by itself, and the five do not fit together.
    const long = questions(5).map((one) => ({
      ...one,
      holdsUp: Array.from({ length: 32 }, () => "é".repeat(150)),
    }));
    const bytes = Buffer.byteLength(JSON.stringify(long));
    expect(bytes).toBeGreaterThan(MAX_ASK_TEXT_BYTES);
    expect(bytes / 5).toBeLessThan(MAX_QUESTION_TEXT_BYTES);
    const refusals = [
      await send(hub, headers, "decision.ask", {
        ...led(topic),
        idempotencyKey: "long",
        questions: long,
      }),
      await send(hub, headers, "topic.write", {
        act: "brief",
        ...led(topic),
        idempotencyKey: "brief",
        brief: { ...BRIEF, owed: "x".repeat(MAX_BRIEF_CHARACTERS) },
      }),
      await send(hub, headers, "topic.write", {
        act: "journal",
        ...led(topic),
        idempotencyKey: "journal",
        text: "x".repeat(4_001),
      }),
      await send(hub, headers, "topic.write", {
        act: "create",
        title: "Shelf\u200d",
        idempotencyKey: "title",
      }),
      // A text that shows a person something else than it says.
      await send(hub, headers, "topic.write", {
        act: "journal",
        ...led(topic),
        idempotencyKey: "hidden",
        text: "Pay \u202e001",
      }),
    ];
    expect(refusals.map(({ status }) => status)).toEqual(
      Array.from(refusals, () => 400),
    );
    for (const [kind, size] of [
      ["decision.ask", 64],
      ["topic.write", 32],
    ] as const)
      expect(
        (
          await send(hub, headers, kind, {
            act: "journal",
            text: "x".repeat(size * 1024),
          })
        ).status,
      ).toBe(413);
    expect([await opened.state(), opened.log()]).toEqual(before);
    expect((await asked(hub, headers, topic, questions(5))).revision).toBe(2);
  }, 60_000);

  test("the largest call stays far below what an entry of the log may hold", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, headers, { firstDecision: 1_000_000 });
    const ids = Array.from({ length: 64 }, (_, index) => `o${index}`);
    const pads = Array.from({ length: 5 }, () => 0);
    /** As many options as a question takes, and `pads` bytes of notes. */
    const largest = () =>
      questions(5).map((one, index) => ({
        ...one,
        wording: {
          ...one.wording,
          call: {
            ...one.wording.call,
            options: ids.map((id) => ({
              id,
              name: id,
              summary: id,
              pay: [id],
              reversible: true,
            })),
            recommended: "o63",
          },
        },
        effects: Object.fromEntries(ids.map((id) => [id, id])),
        holdsUp: Array.from({ length: 32 }, (_, note) =>
          "x".repeat(
            1 + Math.min(255, Math.max(0, (pads[index] ?? 0) - note * 255)),
          ),
        ),
        stopped: true,
        device: "computer" as const,
        dueAtMs: 9_999_999_999_999,
      }));
    const size = () =>
      largest().reduce(
        (sum, one) => sum + Buffer.byteLength(JSON.stringify(one)),
        0,
      );
    const missing = MAX_ASK_TEXT_BYTES - size();
    pads.fill(Math.floor(missing / 5));
    pads[0] = missing - 4 * Math.floor(missing / 5);
    expect(size()).toBe(MAX_ASK_TEXT_BYTES);
    const ask = (key: string) =>
      send(hub, headers, "decision.ask", {
        ...led(topic),
        idempotencyKey: key.padEnd(128, "k"),
        questions: largest(),
      });
    /** Rows and texts together, as the log holds them. */
    const held = () =>
      Object.values(opened.log())
        .flat()
        .flatMap((row) => Object.values(row))
        .reduce<number>(
          (sum, value) =>
            sum +
            (value instanceof Uint8Array
              ? value.byteLength
              : Buffer.byteLength(String(value))),
          0,
        );

    pads[0] += 1;
    const before = [await opened.state(), opened.log()];
    expect((await ask("over")).status).toBe(400);
    expect([await opened.state(), opened.log()]).toEqual(before);

    pads[0] -= 1;
    const empty = held();
    const { status, payload } = await ask("at");
    expect(status, JSON.stringify(payload)).toBe(200);
    const entry = held() - empty;
    expect(entry).toBeGreaterThan(MAX_ASK_TEXT_BYTES);
    expect(entry).toBeLessThan(MAX_ENTRY_EVIDENCE_BYTES / 500);

    const next = { ...topic, revision: 2 };
    expect((await asked(hub, headers, next, questions(5))).revision).toBe(3);
  }, 60_000);

  test("each write answers its repeat, and its key serves nothing else", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const create = {
      act: "create",
      title: "Repeats",
      idempotencyKey: "key-create",
    };
    const first = await send<Lead>(hub, headers, "topic.write", create);
    let lead = first.payload;
    const writes: [
      "topic.write" | "decision.ask",
      (at: Lead) => object,
      object,
    ][] = [
      ["topic.write", () => create, { title: "Another title" }],
      [
        "topic.write",
        ({ topicId, revision }) => ({
          act: "lead",
          topicId,
          revision,
          idempotencyKey: "key-lead",
        }),
        { revision: 99 },
      ],
      [
        "topic.write",
        (at) => ({
          act: "brief",
          ...led(at),
          brief: BRIEF,
          idempotencyKey: "key-brief",
        }),
        { brief: { ...BRIEF, owed: "Nothing" } },
      ],
      [
        "topic.write",
        (at) => ({
          act: "journal",
          ...led(at),
          text: "Drew it",
          idempotencyKey: "key-journal",
        }),
        { text: "Drew it twice" },
      ],
      [
        "decision.ask",
        (at) => ({
          ...led(at),
          questions: questions(2),
          idempotencyKey: "key-ask",
        }),
        { questions: questions(1) },
      ],
    ];
    for (const [kind, body, other] of writes) {
      const payload = body(lead);
      const answer = await send<Lead>(hub, headers, kind, payload);
      expect(answer.status).toBe(200);
      lead = { ...lead, ...answer.payload };
      const kept = [await opened.state(), opened.log()];
      // The key of a lead comes again too, because the first answer may be lost.
      expect(await send<Lead>(hub, headers, kind, payload)).toEqual(answer);
      await hub.restart();
      expect(await send<Lead>(hub, headers, kind, payload)).toEqual(answer);
      expect(
        await send(hub, headers, kind, { ...payload, ...other }),
      ).toMatchObject({ status: 409, payload: { code: "key-reused" } });
      expect([await opened.state(), opened.log()]).toEqual(kept);
    }
    expect(lead).toMatchObject({ revision: 5, term: 2 });
    const names = opened.log().texts.map(({ object_id }) => object_id);
    // The brief keeps one name, and each of its revisions has its own text.
    const once = names.filter((name) => name.startsWith("topic-text:"));
    expect(once).toHaveLength(3);
    expect(new Set(once).size).toBe(once.length);
  }, 120_000);

  test("no text name comes back after a repeat, a refusal or a restart", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    let lead = await newTopic(hub, headers);
    for (let round = 0; round < 4; round++) {
      const body = {
        ...led(lead),
        questions: questions(3),
        idempotencyKey: `round-${round}`,
      };
      const answer = await send<Lead>(hub, headers, "decision.ask", body);
      expect(answer.status).toBe(200);
      await send(hub, headers, "decision.ask", body);
      expect(
        (
          await send(hub, headers, "decision.ask", {
            ...body,
            idempotencyKey: `late-${round}`,
          })
        ).payload.code,
      ).toBe("stale-revision");
      lead = { ...lead, ...answer.payload };
      if (round % 2) await hub.restart();
    }
    const rows = await opened.rows("ask_revision");
    const names = rows.map(({ text_object }) => String(text_object));
    expect(new Set(names).size).toBe(12);
    // Each name says which entry of the log it came with, once for each place.
    const places = names.map((name) => name.split(".").slice(0, 2).join("."));
    expect(new Set(places).size).toBe(12);
    expect(
      opened
        .log()
        .texts.map(({ object_id }) => object_id)
        .filter((name) => name.startsWith("topic-text:"))
        .sort(),
    ).toEqual([...names].sort());
  }, 120_000);

  test("a topic takes 240 writes an hour, and equal words leave no equal digest", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    let lead = await newTopic(hub, headers);
    const journal = async (idempotencyKey: string) =>
      await send<Lead>(hub, headers, "topic.write", {
        act: "journal",
        ...led(lead),
        text: "Yes",
        idempotencyKey,
      });
    for (const key of ["one", "two"])
      lead = { ...lead, ...(await journal(key)).payload };
    const { topicId } = lead;
    const digests = (await opened.state()).events?.flatMap(
      (event) => /digest\W+(sha256:[0-9a-f]{64})/.exec(event)?.[1] ?? [],
    );
    expect(digests).toHaveLength(3);
    expect(new Set(digests).size).toBe(3);

    // 239 writes in this hour, and then two more.
    await opened.changeNow(`WITH RECURSIVE n(i) AS (SELECT 4 UNION ALL SELECT i+1 FROM n WHERE i<239)
      INSERT INTO event_record SELECT e.p,e.family,e.entity,n.i,e.binding,e.occurred_ms,e.body
      FROM event_record e CROSS JOIN n WHERE e.entity='${topicId}' AND e.revision=3`);
    await opened.changeNow(
      `UPDATE topic SET seq=239 WHERE topic_id='${topicId}'`,
    );
    lead = { ...lead, revision: 239 };
    lead = { ...lead, ...(await journal("three")).payload };
    expect(lead.revision).toBe(240);
    const kept = [await opened.state(), opened.log()];
    expect(await journal("four")).toMatchObject({
      status: 429,
      payload: { code: "rate-limited" },
    });
    expect([await opened.state(), opened.log()]).toEqual(kept);
  }, 60_000);

  test("who takes the lead ends every write of the session before", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const old = await newTopic(hub, headers);
    const { topicId, revision } = old;
    // A second session, with a token of its own that the topic is named for.
    const second = await tokenOf(hub, { ...AGENT, topics: [topicId] });
    const taken = await send<Lead>(hub, second.headers, "topic.write", {
      act: "lead",
      topicId,
      revision,
      idempotencyKey: "take",
    });
    expect(taken).toMatchObject({
      status: 200,
      payload: { revision: 2, term: 2 },
    });
    const now = taken.payload;
    expect(now.leadKey).not.toBe(old.leadKey);
    const kept = [await opened.state(), opened.log()];
    for (const stale of [
      { ...old, revision: 2 },
      { ...now, term: 1 },
      { ...now, leadKey: old.leadKey },
      { ...old, revision: 2, term: 3 },
    ])
      for (const [kind, body] of [
        ["topic.write", { act: "brief", brief: BRIEF }],
        ["topic.write", { act: "journal", text: "Late" }],
        ["decision.ask", { questions: questions(1) }],
      ] as const)
        expect(
          await send(hub, headers, kind, {
            ...body,
            ...led(stale),
            idempotencyKey: `stale-${kind}-${stale.term}`,
          }),
        ).toMatchObject({ status: 409, payload: { code: "lease-lost" } });
    expect([await opened.state(), opened.log()]).toEqual(kept);
    expect((await asked(hub, second.headers, now, questions(1))).revision).toBe(
      3,
    );
    const leads = await opened.rows("topic_lead");
    expect(leads.map(({ ended_why }) => ended_why).sort()).toEqual(
      ["taken-over", null].sort(),
    );
  }, 60_000);

  test("a question is protected whatever the agent says of it", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, headers);
    const { asked: receipt } = await asked(hub, headers, topic, [
      question("Q1"),
      question("Q2", { cls: "spend-money", act: "Decide" }),
      question("Q3", { act: "Authorize" }),
      question("Q4", { options: { reversible: false } }),
      question("Q5", { options: { reversible: undefined } }),
    ]);
    expect(receipt.map(({ policy }) => policy)).toEqual([
      "ordinary",
      "protected",
      "protected",
      "protected",
      "protected",
    ]);
    const rows = await opened.rows("ask", "policy='protected'");
    expect(rows).toHaveLength(4);
    // The agent has no field to say it with.
    expect(
      (
        await send(hub, headers, "decision.ask", {
          ...led({ ...topic, revision: 2 }),
          idempotencyKey: "own-policy",
          questions: [{ ...question("Q6"), policy: "ordinary" }],
        })
      ).status,
    ).toBe(400);
  }, 60_000);

  test("numbers go on from the ones that the topic was given", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    let lead: Lead = await newTopic(hub, headers, {
      firstDecision: 41,
      firstTask: 8,
    });
    const numbers: number[] = [];
    for (const count of [2, 1, 3]) {
      const next = await asked(hub, headers, lead, questions(count));
      numbers.push(...next.asked.map(({ number }) => number));
      lead = next;
      await hub.restart();
    }
    expect(numbers).toEqual([41, 42, 43, 44, 45, 46]);
    const [row] = await opened.rows("topic");
    expect(Number(row?.last_task)).toBe(7);
  }, 60_000);

  test("a rebuild from the log brings back every topic, number and lead", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    await opened.keep();
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const one = await newTopic(hub, headers, { brief: BRIEF });
    const lead = await asked(hub, headers, one, questions(5));
    await newTopic(hub, headers, { title: "The second one" });
    const state = await opened.state();
    const views = async () => {
      const shown: unknown[] = [];
      for (const view of [
        { view: "find" },
        { view: "resume", topicId: one.topicId },
        { view: "history", topicId: one.topicId },
        ...[1, 2, 3, 4, 5].map((number) => ({
          view: "question",
          topicId: one.topicId,
          number,
        })),
      ])
        shown.push(await send(hub, headers, "topic.read", view));
      return shown;
    };
    const before = await views();
    await opened.rebuild();
    expect(await opened.state()).toEqual(state);
    expect(await views()).toEqual(before);
    // The session that had the lead still has it, and the numbers go on.
    const next = await asked(hub, headers, lead, questions(1));
    expect(next.asked[0]?.number).toBe(6);
  }, 120_000);

  test("neither store holds a key, a word, a name or a token in clear", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers, token, tokenId } = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, headers, {
      title: "Zebrafish",
      brief: { ...BRIEF, nextAct: "Feed the zebrafish" },
      idempotencyKey: "alice-said-zebrafish",
    });
    const zebra = question("Q1", { holdsUp: ["The zebrafish tank"] });
    const lead = await asked(hub, headers, topic, [zebra]);
    await send(hub, headers, "topic.write", {
      act: "journal",
      ...led(lead),
      text: "Zebrafish fed",
      idempotencyKey: "alice-fed-the-zebrafish",
    });
    const { entries, payloads, texts } = opened.log();
    const topicOf = (value: unknown) => JSON.stringify(value);
    const kept = topicOf([await opened.state()]);
    const logged = [...entries, ...payloads]
      .map((row) =>
        Object.values(row)
          .map((value) =>
            value instanceof Uint8Array
              ? Buffer.from(value).toString("utf8")
              : String(value),
          )
          .join("\n"),
      )
      .join("\n");
    expect(logged).toContain(topic.topicId);
    for (const secret of [topic.leadKey, token, "ebrafish", "Which way"]) {
      expect(kept).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
    for (const name of ["alice", principalOfAlice, tokenId])
      expect(kept).not.toContain(name);
    // The entries about topics name no person either.
    const about = logged
      .split("\n")
      .filter((line) => line.includes(topic.topicId));
    expect(about.length).toBeGreaterThan(0);
    for (const name of ["alice", tokenId])
      expect(about.join("\n")).not.toContain(name);
    for (const { bytes } of texts)
      expect(Buffer.from(bytes).toString("utf8")).not.toContain(topic.leadKey);
  }, 60_000);

  test("the first reply for a long topic stays short", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    let lead: Lead = await newTopic(hub, headers, {
      title: '"Wide" title '.repeat(19),
      firstDecision: 1_000_000,
      brief: { ...BRIEF, nextAct: '\n"é'.repeat(1_900) },
    });
    const { topicId } = lead;
    const wide = (id: string, stopped: boolean, dueAtMs: number | null) => {
      const one = question(id, { stopped, dueAtMs });
      const call = {
        ...one.wording.call,
        question: `${'"Ünï" '.repeat(200)}?`,
      };
      return { ...one, wording: { ...one.wording, call } };
    };
    for (let round = 0; round < MAX_OPEN_QUESTIONS / 5; round++) {
      if (round === MAX_QUESTIONS_PER_HOUR / 5) {
        const late = await send(hub, headers, "decision.ask", {
          ...led(lead),
          idempotencyKey: "too-many",
          questions: questions(1),
        });
        expect(late).toMatchObject({
          status: 429,
          payload: { code: "rate-limited" },
        });
        scratch.advance(HOUR + 1);
      }
      lead = await asked(
        hub,
        // The first token has ended by the second hour.
        round < MAX_QUESTIONS_PER_HOUR / 5
          ? headers
          : (await tokenOf(hub, { ...AGENT, topics: [topicId] })).headers,
        lead,
        [0, 1, 2, 3, 4].map((n) =>
          wide(
            `Q${n + 1}`,
            round === 7,
            round === 7 ? 1_900_000_000_000 - n : null,
          ),
        ),
      );
    }
    const { headers: later } = await tokenOf(hub, {
      ...AGENT,
      topics: [topicId],
    });
    expect(
      (
        await send(hub, later, "decision.ask", {
          ...led(lead),
          idempotencyKey: "full",
          questions: questions(1),
        })
      ).status,
    ).toBe(429);
    const { payload } = await send<ResumedTopic>(hub, later, "topic.read", {
      view: "resume",
      topicId,
    });
    const size = Buffer.byteLength(JSON.stringify(payload));
    expect(size).toBeLessThanOrEqual(MAX_RESUME_BYTES);
    expect(size).toBeGreaterThan(MAX_RESUME_BYTES / 2);
    expect(payload).toMatchObject({
      open: MAX_OPEN_QUESTIONS,
      stopping: 5,
      cut: true,
      revision: lead.revision,
      term: 1,
    });
    // What stands still comes first, and of that what is due first.
    expect(payload.waiting.map(({ number }) => number - 1_000_000)).toEqual([
      39, 38, 37,
    ]);
    expect(
      (
        await send(hub, later, "topic.read", {
          view: "resume",
          topicId,
          since: lead.revision,
        })
      ).payload,
    ).toEqual({
      view: "unchanged",
      topicId,
      revision: lead.revision,
      say: NO_CHANGES,
      unread: 0,
    });
  }, 120_000);

  test("the history comes in pages, and the search by title", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    let lead: Lead = await newTopic(hub, headers, { title: "Paper boats" });
    for (const text of ["One", "Two"]) {
      const { payload } = await send<Lead>(hub, headers, "topic.write", {
        act: "journal",
        ...led(lead),
        text,
        idempotencyKey: text,
      });
      lead = { ...lead, ...payload };
    }
    const { topicId } = lead;
    lead = await asked(hub, headers, lead, questions(2));
    const page = async (after: number) =>
      (
        await send<TopicHistory>(hub, headers, "topic.read", {
          view: "history",
          topicId,
          after,
          limit: 3,
        })
      ).payload;
    const first = await page(0);
    expect(first.more).toBe(true);
    expect(first.entries.map(({ what, text }) => [what, text])).toEqual([
      ["created", undefined],
      ["journal", "One"],
      ["journal", "Two"],
    ]);
    expect(await page(3)).toMatchObject({
      more: false,
      entries: [{ what: "asked", numbers: [1, 2], revision: 4 }],
    });
    scratch.advance(1);
    const other = await newTopic(hub, headers, { title: "Kites" });
    const find = async (title?: string) =>
      (
        await send<{ topics: { topicId: string }[]; more: boolean }>(
          hub,
          headers,
          "topic.read",
          { view: "find", ...(title ? { title } : {}) },
        )
      ).payload;
    expect((await find()).topics.map((one) => one.topicId)).toEqual([
      other.topicId,
      topicId,
    ]);
    expect((await find("paper")).topics).toEqual([
      expect.objectContaining({ topicId, title: "Paper boats" }),
    ]);
    expect((await find("submarine")).topics).toEqual([]);
    for (let n = 2; n < MAX_TOPICS_PER_HOUR; n++) await newTopic(hub, headers);
    expect(
      await send(hub, headers, "topic.write", {
        act: "create",
        title: "One more",
        idempotencyKey: "one-more",
      }),
    ).toMatchObject({ status: 429, payload: { code: "rate-limited" } });
  }, 60_000);
});
