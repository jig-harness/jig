// Scope: a session waits for answers against a whole Hub, on SQLite and on
// PostgreSQL: how a wait ends, what an outage does to it, that no answer falls
// between two reads, and what many waits cost the Hub.
import { describe, expect, test } from "bun:test";
import {
  EMPTY_BRIEF,
  TOPIC_NOT_HERE,
} from "../../packages/protocol/src/topic-calls.ts";
import { askedAlice, cardOf, press, wordsTo } from "./hub-decision-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  answer,
  held,
  portOf,
  QUIET,
  until,
  waiting,
  watchReads,
  wayTo,
} from "./hub-topic-wait-fixture.ts";
import {
  AGENT,
  asBob,
  asked,
  ENGINES,
  type Lead,
  led,
  newTopic,
  openTopicHub,
  questions,
  send,
  tokenOf,
} from "./hub-topic-write-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  bearer,
  frame,
  tokens,
} from "./hub-viewer-requests.ts";

const WORDS = /shelf|Which way|Left|Right|Neither/;

/** The next session of the same person takes the lead. */
async function takeLead(
  hub: Parameters<typeof send>[0],
  headers: Record<string, string>,
  { topicId }: Lead,
  revision: number,
) {
  const { status, payload } = await send<Lead>(hub, headers, "topic.write", {
    act: "lead",
    topicId,
    revision,
    idempotencyKey: `lead-${revision}`,
  });
  expect(status).toBe(200);
  return payload;
}

describe.each(ENGINES)("a wait on %s", (engine) => {
  test("two answers in a row come back together, three minutes after the last", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await askedAlice(opened, questions(3));
    const seen = watchReads(opened);
    const session = waiting(hub.listeners.feed.origin, agent, lead);
    const quiet = async () => {
      const { reads } = seen;
      await until(() => session.isDone() || seen.reads > reads + 3);
      return session.isDone();
    };
    expect(await quiet()).toBe(false);
    const [one, two, three] = cards;
    if (!one || !two || !three) throw new Error("no cards");
    await answer(hub, page, one, "o2");
    scratch.advance(QUIET - 1_000);
    expect(await quiet()).toBe(false);
    await answer(hub, page, two);
    // Three minutes after the first, and not yet after the second.
    scratch.advance(2_000);
    expect(await quiet()).toBe(false);
    await press(hub, page, "decision.tell", wordsTo(three));
    scratch.advance(QUIET - 1);
    expect(await quiet()).toBe(false);
    scratch.advance(1);
    const { shown, through } = await session.end();
    expect(shown).toMatchObject({
      end: "answered",
      topicId: lead.topicId,
      entries: [
        { what: "answered", number: 1, option: "a" },
        { what: "answered", number: 2, option: "b" },
        { what: "own-words", number: 3 },
      ],
      more: false,
      open: [3],
    });
    expect(shown.say).toContain(
      "Question 3 was still open at the Hub's check.",
    );
    expect(through).toBe(shown.revision);
    // The revision is the one that the next write names.
    const { status } = await send(hub, agent, "topic.write", {
      act: "journal",
      ...led({ ...lead, revision: shown.revision }),
      text: "Going on",
      idempotencyKey: "next",
    });
    expect(status).toBe(200);
  }, 60_000);

  test("a wait for named questions ends with the last of them, and no other answer ends it", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await askedAlice(opened, questions(3));
    const { origin } = hub.listeners.feed;
    const [one, two, three] = cards;
    if (!one || !two || !three) throw new Error("no cards");
    const seen = watchReads(opened);
    const session = waiting(origin, agent, lead, { numbers: [1, 2] });
    await answer(hub, page, three);
    scratch.advance(2 * QUIET);
    const { reads } = seen;
    await until(() => session.isDone() || seen.reads > reads + 3);
    expect(session.isDone()).toBe(false);
    await answer(hub, page, one);
    await answer(hub, page, two);
    // Nobody waits three minutes once nothing named is open.
    const { shown } = await session.end();
    expect(shown.end).toBe("answered");
    expect(shown.say).toContain("no question that you waited for was open");
    expect(shown.say).not.toContain("three minutes");
    expect(shown.entries.map(({ number }) => number)).toEqual([3, 1, 2]);
    expect(shown.open).toEqual([]);

    // A question can end without an answer. Then the wait says where to look.
    const more = await asked(
      hub,
      agent,
      { ...lead, revision: shown.revision },
      questions(1, 4),
    );
    await send(hub, agent, "topic.write", {
      act: "heard",
      topicId: lead.topicId,
      term: lead.term,
      leadKey: lead.leadKey,
      through: shown.revision,
      idempotencyKey: "heard",
    });
    for (const [state, end] of [
      ["state='withdrawn',closed_ms=5", "questions-ended"],
      ["state='open',closed_ms=NULL,expires_ms=5", "questions-ended"],
    ] as const) {
      await opened.change(
        `UPDATE ask SET ${state} WHERE number=4 AND topic_id='${lead.topicId}'`,
      );
      for (const numbers of [[4], undefined]) {
        const late = await waiting(hub.listeners.feed.origin, agent, more, {
          numbers,
        }).end();
        expect(late.shown).toMatchObject({ end, entries: [], open: [] });
        expect(late.shown.say).toContain("jig topic read question");
      }
    }
    const absent = waiting(hub.listeners.feed.origin, agent, more, {
      numbers: [9],
    });
    await expect(absent.end()).rejects.toThrow("no question with one of these");
  }, 60_000);

  test("an answer between the last read and the start of the wait is not missed", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await askedAlice(opened);
    const [one, two] = cards;
    if (!one || !two) throw new Error("no cards");
    const seen = watchReads(opened);
    // The Hub has read that there is nothing, and does not wait yet.
    seen.after = () => answer(hub, page, one);
    const began = performance.now();
    const first = await held(hub, agent, lead, { waitMs: 20_000 });
    expect(first.payload).toMatchObject({ unread: 1, open: [2] });
    expect(performance.now() - began).toBeLessThan(10_000);
    // The command has one reply and has not asked again.
    await answer(hub, page, two);
    const { newest } = first.payload;
    const next = await held(hub, agent, lead, {
      after: newest,
      waitMs: 20_000,
    });
    expect(next.payload).toMatchObject({ unread: 2, open: [] });
    expect(next.payload.newest).toBeGreaterThan(newest);
    expect(performance.now() - began).toBeLessThan(15_000);
    // Known, it is no news any more.
    const known = await held(hub, agent, lead, {
      after: next.payload.newest,
      waitMs: 300,
    });
    expect(known.payload).toMatchObject({ unread: 2, againMs: 0 });
  }, 60_000);

  test("a restart and a Hub that stands still end no wait, and the answer arrives", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await askedAlice(opened);
    const [one, two] = cards;
    if (!one || !two) throw new Error("no cards");
    // While the Hub is away, nobody answers at the port that it had.
    let port = portOf(hub);
    using way = await wayTo(() => port);
    const session = waiting(way.origin, agent, lead, { holdMs: 20_000 });
    const before = watchReads(opened);
    await until(() => before.reads === 1);
    // The held request ends with the Hub, which does not wait for it to run out.
    const stopping = performance.now();
    await hub.restart(0, "reconcile");
    port = portOf(hub);
    expect(performance.now() - stopping).toBeLessThan(15_000);
    const seen = watchReads(opened);
    await until(() => seen.reads === 1, 20_000);
    await answer(hub, page, one);
    await until(() => seen.reads >= 3, 20_000);
    way.turn("frozen");
    await answer(hub, page, two);
    scratch.advance(QUIET);
    await Bun.sleep(300);
    expect(session.isDone()).toBe(false);
    way.turn("open");
    const { shown } = await session.end();
    expect(shown.end).toBe("answered");
    expect(shown.entries).toHaveLength(2);
  }, 60_000);

  test("the time limit holds while the Hub is away, and says that answers are kept", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await askedAlice(opened);
    using way = await wayTo(() => portOf(hub));
    const seen = watchReads(opened);
    for (const [index, state] of (["cut", "frozen"] as const).entries()) {
      const session = waiting(way.origin, agent, lead, { forMs: 2_500 });
      const { reads } = seen;
      await until(() => seen.reads > reads);
      way.turn(state);
      const card = cards[index];
      if (card) await answer(hub, page, card);
      const { shown, tookMs } = await session.end();
      expect(shown).toMatchObject({ end: "time-limit", entries: [] });
      expect(shown.say).toContain("it is kept");
      expect(tookMs).toBeGreaterThan(1_400);
      expect(tookMs).toBeLessThan(4_000);
      way.turn("open");
      if (index === 0)
        await send(hub, agent, "topic.write", {
          act: "heard",
          topicId: lead.topicId,
          term: lead.term,
          leadKey: lead.leadKey,
          through: lead.revision + 1,
          idempotencyKey: "heard",
        });
    }
    // With the Hub there, the limit brings what came before the three minutes.
    const last = await waiting(way.origin, agent, lead, { forMs: 500 }).end();
    expect(last.shown).toMatchObject({
      end: "time-limit",
      entries: [{ number: 2 }],
      open: [],
    });
    expect(last.tookMs).toBeLessThan(3_000);
  }, 60_000);

  test("a wait ends shortly before its token does", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead } = await askedAlice(opened);
    scratch.advance(3_600_000 - 31_000);
    const { shown, tookMs } = await waiting(
      hub.listeners.feed.origin,
      agent,
      lead,
    ).end();
    expect(shown).toMatchObject({ end: "time-limit", open: [1, 2] });
    expect(shown.say).toContain("Ask your person for a new token");
    expect(tookMs).toBeLessThan(3_000);
  }, 60_000);

  test("the owner's next session leads and gets the answer once, and the old one is told who leads", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await askedAlice(opened);
    const { origin } = hub.listeners.feed;
    const old = waiting(origin, agent, lead, { holdMs: 20_000 });
    const seen = watchReads(opened);
    await until(() => seen.reads === 1);
    const next = await takeLead(hub, agent, lead, lead.revision);
    const { shown } = await old.end();
    expect(shown.end).toBe("lead-lost");
    expect(shown.say).toContain(
      "leads it since 2027-01-15T08:00:00Z, as term 2.",
    );
    expect(shown.entries).toBeUndefined();

    const [one] = cards;
    if (one) await answer(hub, page, one);
    scratch.advance(QUIET);
    const got = await waiting(origin, agent, next).end();
    expect(got.shown.entries).toMatchObject([{ number: 1 }]);
    const heard = {
      act: "heard",
      topicId: next.topicId,
      term: next.term,
      leadKey: next.leadKey,
      through: got.through,
      idempotencyKey: "heard",
    };
    expect((await send(hub, agent, "topic.write", heard)).status).toBe(200);
    const after = await held(hub, agent, next);
    expect(after.payload).toMatchObject({ unread: 0, newest: 0, open: [2] });

    // Everything that the old session sends is refused, also with the new
    // revision, and says who leads.
    const before = await opened.state();
    const now = led({ ...lead, revision: got.shown.revision });
    for (const [kind, payload] of [
      ["topic.write", { act: "journal", ...now, text: "Late" }],
      ["topic.write", { act: "brief", ...now, brief: EMPTY_BRIEF }],
      ["decision.ask", { ...now, questions: questions(1, 7) }],
    ] as const) {
      const late = await send<{ code: string; reason: string }>(
        hub,
        agent,
        kind,
        { ...payload, idempotencyKey: `late-${kind}` },
      );
      expect(late).toMatchObject({
        status: 409,
        payload: { code: "lease-lost" },
      });
      expect(late.payload.reason).toContain("as term 2. Nothing was written.");
    }
    expect((await held(hub, agent, lead)).status).toBe(409);
    expect(await opened.state()).toEqual(before);
  }, 60_000);

  test("a held wait ends at once with the token or the person's access, without a word of the topic", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { origin } = hub.listeners.feed;
    const ends = {
      token: ({ page, tokenId }: Awaited<ReturnType<typeof tokenOf>>) =>
        tokens(
          hub,
          page,
          "revoke",
          frame("viewer.token.revoke", { idempotencyKey: "end", tokenId }),
        ),
      person: () =>
        hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" }),
    };
    for (const [name, end] of Object.entries(ends)) {
      const token = await tokenOf(hub, AGENT);
      const topic = await newTopic(hub, token.headers);
      const lead = await asked(hub, token.headers, topic, questions(2));
      for (const { askId } of lead.asked.slice(0, 1))
        await answer(hub, token.page, await cardOf(hub, token.page, askId));
      const seen = watchReads(opened);
      const { revision: after } = lead;
      const session = waiting(origin, token.headers, lead, { holdMs: 25_000 });
      // The answer is there and the command waits out its three minutes.
      const call = held(hub, token.headers, lead, {
        after: after + 1,
        waitMs: 25_000,
      });
      await until(() => seen.reads >= 3);
      const { reads } = seen;
      const began = performance.now();
      await end(token);
      const reply = await call;
      const { shown, through } = await session.end();
      expect(performance.now() - began).toBeLessThan(3_000);
      expect([401, 403]).toContain(reply.status);
      // It hears so before the topic is read for it once more.
      expect(seen.reads).toBe(reads);
      expect(JSON.stringify(reply.payload)).not.toMatch(WORDS);
      expect(JSON.stringify(reply.payload)).not.toContain(lead.topicId);
      expect(Object.keys(shown), name).toEqual(["end", "say"]);
      expect(shown.end).toBe("access-lost");
      expect(shown.say).not.toMatch(WORDS);
      expect(through).toBeUndefined();
    }
  }, 60_000);

  test("a topic that is frozen or somebody else's ends the wait as one that is not there", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead } = await askedAlice(opened);
    const bob = await tokenOf(hub, AGENT, asBob);
    await newTopic(hub, bob.headers);
    const hidden = { code: "not-found", reason: TOPIC_NOT_HERE };
    const other = await held(hub, bob.headers, lead, { waitMs: 20_000 });
    expect(other).toMatchObject({ status: 404, payload: hidden });
    await opened.change("UPDATE topic SET state='frozen'");
    const reply = await held(hub, agent, lead, { waitMs: 20_000 });
    expect(reply).toMatchObject({ status: 404, payload: hidden });
    const { shown } = await waiting(
      hub.listeners.feed.origin,
      agent,
      lead,
    ).end();
    expect(shown.end).toBe("access-lost");
  }, 60_000);

  test("a cancelled wait reads nothing, and a second one of the same session shares the answers", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await askedAlice(opened);
    const { origin } = hub.listeners.feed;
    const seen = watchReads(opened);
    const [first, second, third] = [0, 1, 2].map(() =>
      waiting(origin, agent, lead),
    );
    if (!first || !second || !third) throw new Error("no waits");
    await until(() => seen.reads >= 3);
    first.cancel();
    expect((await first.end()).shown).toBeUndefined();
    const [one, two] = cards;
    if (!one || !two) throw new Error("no cards");
    await answer(hub, page, one);
    scratch.advance(QUIET);
    const got = await second.end();
    expect(got.shown.entries).toHaveLength(1);
    // Both may print it, for nobody has said yet that it arrived.
    expect((await third.end()).shown.entries).toHaveLength(1);
    await send(hub, agent, "topic.write", {
      act: "heard",
      topicId: lead.topicId,
      term: lead.term,
      leadKey: lead.leadKey,
      through: got.through,
      idempotencyKey: "heard",
    });
    const last = waiting(origin, agent, lead);
    await answer(hub, page, two);
    scratch.advance(QUIET);
    expect((await last.end()).shown.entries).toMatchObject([{ number: 2 }]);
  }, 60_000);

  test("two hundred waits hold 32 places, leave the pages theirs and read once each", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const alice = await askedAlice(opened);
    const bob = await tokenOf(hub, AGENT, asBob);
    const bobs = await asked(
      hub,
      bob.headers,
      await newTopic(hub, bob.headers),
      questions(1),
    );
    const seen = watchReads(opened);
    let back = 0;
    const calls = Array.from({ length: 200 }, (_, index) => {
      const [headers, lead] =
        index % 2 ? [alice.agent, alice.lead] : [bob.headers, bobs];
      return held(hub, headers, lead, { waitMs: 4_000 }).then((reply) => {
        back += 1;
        return reply;
      });
    });
    await until(() => back >= 168);
    await Bun.sleep(300);
    expect(back).toBe(168);
    // The listener takes 128 requests of all kinds at once, and refuses the
    // rest for a moment. None that it refused has read anything.
    expect(seen.reads).toBeGreaterThanOrEqual(128);
    expect(seen.reads).toBeLessThanOrEqual(200);
    const first = seen.reads;
    // A page and its poll are served beside them, and so is another call.
    const page = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", { views: ["work"], limit: 10 }),
    );
    expect(page.status).toBe(200);
    const { cursor } = page.payload as { cursor?: string };
    const polls = Array.from({ length: 8 }, () =>
      ask(
        hub,
        "feed",
        "/feed/changes",
        asAlice,
        frame("viewer.changes", { cursor, waitMs: 200 }),
      ),
    );
    for (const poll of await Promise.all(polls)) expect(poll.status).toBe(200);
    // Whatever the Hub decides meanwhile, each held wait reads once a second.
    const { reads } = seen;
    for (let index = 0; index < 10; index++)
      await send(hub, bob.headers, "topic.write", {
        act: "create",
        title: "Another",
        idempotencyKey: `other-${index}`,
      });
    const replies = await Promise.all(calls);
    expect(seen.reads - reads).toBeLessThanOrEqual(4 * 32);
    const served = replies.filter(({ status }) => status === 200);
    const again = served.map(({ payload }) => payload.againMs);
    expect(served).toHaveLength(first);
    expect(again.filter((ms) => ms === 0)).toHaveLength(32);
    expect(again.filter((ms) => ms === 30_000)).toHaveLength(first - 32);
    for (const { status, payload } of replies)
      if (status !== 200)
        expect([status, payload]).toMatchObject([503, { code: "hub-busy" }]);
    // The places are free again.
    const later = await held(hub, alice.agent, alice.lead, { waitMs: 50 });
    expect(later.payload.againMs).toBe(0);
  }, 60_000);

  test("while nothing happens a session reads once for each request that it holds", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead } = await askedAlice(opened);
    const seen = watchReads(opened);
    const session = waiting(hub.listeners.feed.origin, agent, lead, {
      holdMs: 1_000,
    });
    await Bun.sleep(3_500);
    expect(seen.reads).toBeGreaterThanOrEqual(2);
    expect(seen.reads).toBeLessThanOrEqual(4);
    session.cancel();
    await session.end();
  }, 60_000);

  test("only the token of an agent waits", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { page, lead } = await askedAlice(opened);
    const program = await tokenOf(hub);
    const seen = watchReads(opened);
    for (const headers of [program.headers, bearer("unknown"), page, {}])
      expect([401, 403]).toContain((await held(hub, headers, lead)).status);
    const wrong = { ...lead, leadKey: "k".repeat(43) };
    const { agent } = await askedAlice(opened);
    expect(seen.reads).toBe(0);
    expect((await held(hub, agent, wrong)).status).toBe(404);
  }, 60_000);
});
