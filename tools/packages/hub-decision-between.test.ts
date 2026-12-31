// Scope: what changes while the words of a person's answers or of their cards
// come from the log: the topic gets another owner or is frozen, the person is
// erased, the token or the session ends, another session takes the lead. The
// read asks again and shows nothing that its caller may not see any more. On
// SQLite, and on PostgreSQL where a test server is given.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { DecisionListed } from "../../packages/protocol/src/decision-calls.ts";
import {
  TOPIC_NOT_HERE,
  type TopicAnswers,
} from "../../packages/protocol/src/topic-calls.ts";
import {
  ALICE,
  answerTo,
  askedAlice,
  bobsPage,
  cardOf,
  numberOf,
  press,
  pressAnswer,
  principalOfBob,
  wordsTo,
} from "./hub-decision-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  CHANGES,
  CLOSED,
  settled,
  standing,
} from "./hub-topic-between-fixture.ts";
import { report } from "./hub-topic-report-fixture.ts";
import {
  ENGINES,
  type Lead,
  openTopicHub,
  send,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";

/** Each read, and the text at which it is held. */
const READS = [
  ["topic-text", "answers"],
  ["topic-brief", "every card"],
  ["topic-text", "every card"],
  ["topic-brief", "one card"],
  ["topic-text", "one card"],
] as const;
type Read = (typeof READS)[number][1];

/** A topic of Alice whose first question is answered and whose second one got
 * her own words, and what each read of it tells. */
async function answered(opened: TopicHub) {
  const { hub } = opened;
  const { agent, page, token, lead, cards } = await askedAlice(opened);
  const [one, two] = cards;
  if (!one || !two) throw new Error("no cards");
  const pressed = await pressAnswer(hub, page, answerTo(one));
  expect(pressed.status).toBe(200);
  const said = await press(hub, page, "decision.tell", wordsTo(two));
  expect(said.status).toBe(200);
  const read = (kind: Read) =>
    kind === "answers"
      ? send<TopicAnswers>(hub, agent, "topic.read", {
          view: "answers",
          topicId: lead.topicId,
        })
      : press<DecisionListed>(
          hub,
          page,
          "decision.list",
          kind === "one card" ? { askId: one.askId } : {},
        );
  return { agent, page, token, lead, one, read };
}

describe.each(ENGINES)("on %s", (engine) => {
  test("a topic that closed while its answers or cards were read is not shown", async () => {
    using scratch = enrollmentScratch();
    const log = standing();
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: log.wrap,
    });
    const other = await askedAlice(opened);
    const hidden = { status: 404, reason: TOPIC_NOT_HERE };
    // The person is erased last, and the other topic is closed with them.
    for (const [name, { close, rest }] of Object.entries(CLOSED)) {
      const told: Record<string, unknown> = {};
      for (const [at, kind] of READS) {
        scratch.advance(1);
        const { lead, read } = await answered(opened);
        const held = log.arm(at);
        const reading = read(kind);
        await held.reached;
        await close(opened, lead.topicId);
        held.open();
        const { status, payload } = await reading;
        told[`${kind} at ${at}`] =
          "waiting" in payload
            ? {
                shown: [...payload.waiting, ...payload.settled].map((card) =>
                  card.topicId === other.lead.topicId
                    ? "the other one"
                    : "this one",
                ),
                waitingInAll: payload.waitingInAll,
              }
            : { status, ...payload, code: undefined };
      }
      const left = {
        shown: rest.flatMap((one) => [one, one]),
        waitingInAll: rest.length * 2,
      };
      expect({ name, told }).toEqual({
        name,
        told: {
          "answers at topic-text": hidden,
          "every card at topic-brief": left,
          "every card at topic-text": left,
          "one card at topic-brief": hidden,
          "one card at topic-text": hidden,
        },
      });
    }
  }, 60_000);

  test.each(Object.entries(CHANGES))(
    "answers and cards that waited while %s are shown to nobody who lost them",
    async (name, { change, status }) => {
      using scratch = enrollmentScratch();
      const log = standing();
      await using opened = await openTopicHub(engine, scratch, {
        wrapLog: log.wrap,
      });
      for (const kind of ["answers", "every card"] as const) {
        await opened.hub.admin.allowViewer(terms);
        const { read, token } = await answered(opened);
        const held = log.arm("topic-text");
        const reading = read(kind);
        await held.reached;
        await change(opened, token);
        held.open();
        const told = await reading;
        // A page is signed in by itself, whatever becomes of an agent's token.
        const isPage = kind !== "answers" && name === "the token is revoked";
        expect({ kind, status: told.status }).toEqual({
          kind,
          status: isPage ? 200 : status,
        });
        if (!isPage)
          expect(Object.keys(told.payload).sort()).toEqual(["code", "reason"]);
      }
    },
    60_000,
  );

  test("a session that lost the lead while it read the answers takes none from the next one", async () => {
    using scratch = enrollmentScratch();
    const log = standing();
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: log.wrap,
    });
    const { hub } = opened;
    const { agent, page, lead, one, read } = await answered(opened);
    const held = log.arm("topic-text");
    const reading = read("answers");
    await held.reached;
    const next = await send<Lead>(hub, agent, "topic.write", {
      act: "lead",
      topicId: lead.topicId,
      revision: lead.revision + 2,
      idempotencyKey: "next",
    });
    expect(next.payload).toMatchObject({ term: 2 });
    held.open();
    // Reading takes no lead, and both sessions are the same person's.
    const answers = await reading;
    expect(answers.status).toBe(200);
    const { entries, through } = answers.payload as TopicAnswers;
    expect(entries).toHaveLength(2);
    const heard = ({ topicId, term, leadKey }: Lead, key: string) =>
      send(hub, agent, "topic.write", {
        act: "heard",
        topicId,
        term,
        leadKey,
        through,
        idempotencyKey: key,
      });
    const late = await heard(lead, "late");
    expect(late.payload).toMatchObject({ code: "lease-lost" });
    expect((await cardOf(hub, page, one.askId)).answer?.received).toBe(false);
    expect((await read("answers")).payload).toMatchObject({ entries });
    expect((await heard(next.payload, "next-heard")).status).toBe(200);
    expect((await cardOf(hub, page, one.askId)).answer?.received).toBe(true);
  }, 60_000);

  test.each(["press", "report"] as const)(
    "a question that is erased while an answer, by a %s, or words wait for the writer takes neither",
    async (way) => {
      using scratch = enrollmentScratch();
      const log = standing();
      const erasure = {
        reached: Promise.withResolvers<void>(),
        go: Promise.withResolvers<void>(),
        objectId: "",
      };
      await using opened = await openTopicHub(engine, scratch, {
        wrapLog: (inner) => ({
          ...log.wrap(inner),
          // No operation erases a text yet. This one lets the Hub's own erasure
          // of another entry, which holds the writer, erase the text instead.
          async purgeEvidence(fence, marker) {
            erasure.reached.resolve();
            await erasure.go.promise;
            const { objectId } = erasure;
            Object.assign(marker, { objectId });
            return await inner.purgeEvidence(fence, marker);
          },
        }),
      });
      const { hub, rows } = opened;
      const { page, agent, lead, cards } = await askedAlice(opened);
      const [card] = cards;
      if (!card) throw new Error("no card");
      await bobsPage(opened);
      const bob = await numberOf(opened, principalOfBob);
      const [row] = await rows("ask_revision", `ask_id='${card.askId}'`);
      erasure.objectId = String(row?.text_object);
      const reading = log.arm("topic-text");
      const answering =
        way === "press"
          ? pressAnswer(hub, page, answerTo(card))
          : report(hub, agent, lead);
      await reading.reached;
      const erasing = hub.hub.removeTopicPerson(bob);
      await erasure.reached.promise;
      // Own words take the same way: a look at the question, then the writer.
      const telling = press(hub, page, "decision.tell", wordsTo(card));
      // It reads the words, which still stand, and then waits for the writer.
      reading.open();
      await settled();
      erasure.go.resolve();
      expect(await erasing).toMatchObject({ ok: true });
      for (const pressed of [answering, telling])
        expect(await pressed).toMatchObject({
          status: 409,
          payload: { code: "attempt-closed" },
        });
      expect(await rows("ask_answer")).toEqual([]);
      expect(await rows("entry_comment")).toEqual([]);
    },
    60_000,
  );

  test("a session that ended while the person's number was read puts nothing aside", async () => {
    using scratch = enrollmentScratch();
    const log = standing();
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: log.wrap,
    });
    const { hub } = opened;
    const { page, cards } = await askedAlice(opened);
    const [card] = cards;
    if (!card) throw new Error("no card");
    // A Hub that has just started reads the numbers of all people once.
    await hub.restart();
    const held = log.arm("topic-person");
    const later = press(hub, page, "decision.later", {
      askId: card.askId,
      later: true,
    });
    await held.reached;
    await hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
    held.open();
    expect((await later).status).toBe(403);
    expect(existsSync(`${hub.config.databasePath}.topics`)).toBe(false);
  }, 60_000);
});
