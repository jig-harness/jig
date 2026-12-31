// Scope: a topic outlives the token that made it. A signed-in person lists their
// own topics and names some for the next token, no token lists them, and what a
// token's row keeps of the names leads from no topic to the person. On SQLite,
// and on PostgreSQL where a test server is given.
import { describe, expect, test } from "bun:test";
import {
  MAX_OWN_TOPICS,
  TOPIC_OWN_PATH,
} from "../../packages/protocol/src/topic-own.ts";
import {
  type FoundTopics,
  MAX_FOUND_TOPICS,
  MAX_TOPIC_MS,
  MAX_TOPICS_PER_HOUR,
} from "../../packages/protocol/src/topic-calls.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  signedBy,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  AGENT,
  asBob,
  asked,
  ENGINES,
  type Lead,
  led,
  newTopic,
  openTopicHub,
  ownTopics,
  questions,
  send,
  tokenOf,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";
import {
  ALICE,
  ask,
  bearer,
  browser,
  frame,
  HOUR,
  principalOfAlice,
  refreshOf,
  signIn,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";

const mine = frame("topic.own", {});
const NOTHING = { topics: [], more: false };
const goOn = { createTopics: false };

/** The rows of the log that hold all of these names in one entry. */
function entriesWith(opened: TopicHub, ...names: readonly string[]) {
  const { entries, payloads } = opened.log();
  return [...entries, ...payloads].filter((row) => {
    const text = Object.values(row)
      .map((value) =>
        value instanceof Uint8Array
          ? Buffer.from(value).toString("utf8")
          : String(value),
      )
      .join("\n");
    return names.every((name) => text.includes(name));
  }).length;
}

describe.each(ENGINES)("on %s", (engine) => {
  test("a topic goes on with the next token once the person names it", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const first = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, first.headers);
    const lead = await asked(hub, first.headers, topic, questions(5));
    const { topicId } = topic;
    scratch.advance(HOUR + 1);
    const resume = { view: "resume", topicId };
    expect((await send(hub, first.headers, "topic.read", resume)).status).toBe(
      401,
    );
    // A new token as the form makes it by itself reaches nothing of before.
    const bare = await tokenOf(hub, AGENT);
    expect((await send(hub, bare.headers, "topic.read", resume)).status).toBe(
      404,
    );

    const page = await browser(hub);
    const offered = await ownTopics(hub, page);
    expect(offered).toEqual({
      topics: [
        {
          topicId,
          title: "Where the shelf goes",
          changedAtMs: expect.any(Number),
        },
      ],
      more: false,
    });
    const next = await tokenOf(hub, { ...goOn, topics: [topicId] });
    expect(
      (await send(hub, next.headers, "topic.read", resume)).payload,
    ).toMatchObject({ topicId, open: 5, revision: lead.revision });
    const taken = await send<Lead>(hub, next.headers, "topic.write", {
      act: "lead",
      topicId,
      revision: lead.revision,
      idempotencyKey: "next-lead",
    });
    expect(taken.status).toBe(200);
    // What the session before had not read is unread for this one too.
    expect(
      (await opened.rows("topic_lead")).map(({ seen_seq }) => Number(seen_seq)),
    ).toEqual([1, 1]);
    const more = await asked(hub, next.headers, taken.payload, questions(1, 6));
    expect(more.asked[0]?.number).toBe(6);
    // Named only: it creates none.
    expect(
      (
        await send(hub, next.headers, "topic.write", {
          act: "create",
          title: "Another",
          idempotencyKey: "another",
        })
      ).status,
    ).toBe(403);
    // Its replacement goes on too, and so does a Hub that starts again.
    const after = await tokens(
      hub,
      next.page,
      "refresh",
      refreshOf(next.tokenId, "once-more"),
    );
    await hub.restart();
    expect(
      (await send(hub, bearer(after.payload.token), "topic.read", resume))
        .status,
    ).toBe(200);
  }, 60_000);

  test("a person lists their own active topics and nobody else's, and no token lists any", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const alice = await tokenOf(hub, AGENT);
    const bob = await tokenOf(hub, AGENT, asBob);
    expect(await ownTopics(hub, bob.page)).toEqual(NOTHING);
    const ids: string[] = [];
    for (const title of ["One", "Two", "Three"]) {
      const { topicId } = await newTopic(hub, alice.headers, { title });
      ids.push(topicId);
      scratch.advance(1);
    }
    const [one = "", two = "", three = ""] = ids;
    await opened.changeNow(
      `UPDATE topic SET state='archived' WHERE topic_id='${two}'`,
    );
    await opened.changeNow(
      `UPDATE topic_member SET role='may-lead' WHERE topic_id='${one}'`,
    );
    const log = opened.log();
    const aliceNow = await browser(hub);
    const listed = await ownTopics(hub, aliceNow);
    expect(listed.topics.map(({ topicId }) => topicId)).toEqual([three]);
    expect(await ownTopics(hub, await browser(hub, asBob))).toEqual(NOTHING);
    // What is not offered cannot be named either, in the same words.
    const naming = async (topicId: string) => {
      const { status, payload } = await tokens(
        hub,
        aliceNow,
        "issue",
        frame("viewer.token.issue", {
          idempotencyKey: `name-${topicId}`,
          label: "laptop",
          tokenClass: "human-cli",
          capabilities: ["work.read"],
          ttlMs: HOUR,
          forAgent: { createTopics: false, topics: [topicId] },
        }),
      );
      return [status, payload];
    };
    const refusal = await naming(`topic_${"0".repeat(32)}`);
    expect(refusal[0]).toBe(404);
    for (const closed of [one, two])
      expect(await naming(closed)).toEqual(refusal);

    // No token of any kind lists a topic, and no field asks for another person.
    const byAdministrator = await hub.admin.issueToken({
      viewer: ALICE,
      tokenClass: "human-mcp",
      label: "tool",
      lifetimeMs: HOUR,
    });
    for (const headers of [
      alice.headers,
      (await tokenOf(hub)).headers,
      bearer(byAdministrator.token),
    ])
      expect(
        await ask(hub, "feed", TOPIC_OWN_PATH, headers, mine),
      ).toMatchObject({ status: 403, payload: { code: "outside-scope" } });
    expect((await ask(hub, "feed", TOPIC_OWN_PATH, {}, mine)).status).toBe(401);
    const enrollment = await openHost(scratch, hub).join();
    expect(
      await signedBy(
        enrollment,
        hub.pin,
        scratch.clock,
        TOPIC_OWN_PATH,
        mine,
      )(),
    ).toMatchObject({ status: 404 });
    for (const payload of [{ viewer: ALICE }, { principalId: "x" }])
      expect(
        (
          await ask(
            hub,
            "feed",
            TOPIC_OWN_PATH,
            aliceNow,
            frame("topic.own", payload),
          )
        ).status,
      ).toBe(400);
    // A session of the Hub's own signs the request, and ends with its person.
    const { write } = await signIn(hub);
    const own = () => ask(hub, "auth", TOPIC_OWN_PATH, write, mine);
    expect(await own()).toMatchObject({
      status: 200,
      payload: { topics: [{ topicId: three, title: "Three" }] },
    });
    const { "X-Jig-Csrf": _token, ...unsigned } = write;
    expect(
      (await ask(hub, "auth", TOPIC_OWN_PATH, unsigned, mine)).status,
    ).toBe(403);
    await hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
    expect((await own()).status).toBeGreaterThanOrEqual(401);
    // A read leaves nothing in the topics' part of the permanent log.
    expect(opened.log().texts.length).toBeGreaterThanOrEqual(log.texts.length);
    expect(entriesWith(opened, "topic.own")).toBe(0);
  }, 60_000);

  test("no entry of the log joins a named topic to its person", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const first = await tokenOf(hub, AGENT);
    const { topicId } = await newTopic(hub, first.headers);
    const named = await tokenOf(hub, { ...goOn, topics: [topicId] });
    const twin = await tokenOf(hub, { ...goOn, topics: [topicId] });
    const last = await tokens(
      hub,
      named.page,
      "refresh",
      refreshOf(named.tokenId, "again"),
    );
    expect(last.status).toBe(200);
    // The rows are there, and none holds the topic beside a name of the person.
    expect(entriesWith(opened, named.tokenId)).toBeGreaterThan(0);
    expect(entriesWith(opened, topicId)).toBeGreaterThan(0);
    for (const name of [
      principalOfAlice,
      first.tokenId,
      named.tokenId,
      last.payload.tokenId,
    ])
      expect({ name, joined: entriesWith(opened, topicId, name) }).toEqual({
        name,
        joined: 0,
      });
    // Nor does a mark stand in both, or in the rows of two tokens made apart.
    const marks = [named, twin].map(
      ({ tokenId }) => hub.hub.findToken(tokenId)?.forAgent?.topics ?? [],
    );
    const events = JSON.stringify(
      await opened.rows("event_record", "family='topic-event'"),
    );
    expect(marks.map((each) => each.length)).toEqual([1, 1]);
    expect(new Set(marks.flat()).size).toBe(2);
    for (const one of marks.flat()) {
      expect(one).toMatch(/^[0-9a-f]{64}$/);
      expect(events).not.toContain(one);
    }
  }, 60_000);

  test("a token stored with a topic's plain ID, as before there were marks, opens nothing", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const first = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, first.headers);
    const { topicId } = topic;
    const old = await tokenOf(hub, { ...goOn, topics: [topicId] });
    const mark = hub.hub.findToken(old.tokenId)?.forAgent?.topics[0] ?? "";
    const read = () =>
      send(hub, old.headers, "topic.read", { view: "brief", topicId });
    expect((await read()).status).toBe(200);
    await opened.changeNow(
      `UPDATE credential SET scope_body=replace(scope_body,'${mark}','${topicId}') WHERE credential_id='${old.tokenId}'`,
    );
    expect(hub.hub.findToken(old.tokenId)?.forAgent?.topics).toEqual([topicId]);
    const absent = { view: "brief", topicId: `topic_${"0".repeat(32)}` };
    expect(await read()).toEqual(
      await send(hub, old.headers, "topic.read", absent),
    );
    expect(
      (
        await send(hub, old.headers, "topic.write", {
          act: "journal",
          ...led(topic),
          text: "Mine",
          idempotencyKey: "old",
        })
      ).status,
    ).toBe(404);
    // The token itself is live, and naming the topic again opens it.
    expect(
      (await send(hub, old.headers, "topic.read", { view: "find" })).payload,
    ).toEqual({ view: "find", ...NOTHING });
    const again = await tokenOf(hub, { ...goOn, topics: [topicId] });
    expect(
      (await send(hub, again.headers, "topic.read", { view: "brief", topicId }))
        .status,
    ).toBe(200);
  }, 60_000);

  test("a long list is cut short and says so, also while its topics close", async () => {
    using scratch = enrollmentScratch();
    // What happens once a title is read, after the Hub looked for the topics.
    let meanwhile: (() => Promise<void>) | undefined;
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: (log) => ({
        ...log,
        async readEvidence(fence, key) {
          if (key.objectId.startsWith("topic-brief")) await meanwhile?.();
          return await log.readEvidence(fence, key);
        },
      }),
    });
    const { hub } = opened;
    const made: string[] = [];
    const makeUpTo = async (count: number) => {
      while (made.length < count) {
        scratch.advance(HOUR + 1);
        const { headers } = await tokenOf(hub, AGENT);
        const room = Math.min(count - made.length, MAX_TOPICS_PER_HOUR);
        for (let n = 0; n < room; n++) {
          scratch.advance(1);
          const title = `Topic ${made.length + 1}`;
          made.push((await newTopic(hub, headers, { title })).topicId);
        }
      }
    };
    await makeUpTo(MAX_OWN_TOPICS);
    expect((await ownTopics(hub, await browser(hub))).more).toBe(false);
    await makeUpTo(MAX_OWN_TOPICS + 1);
    const { topics, more } = await ownTopics(hub, await browser(hub));
    expect(more).toBe(true);
    expect(topics.map(({ topicId }) => topicId)).toEqual(
      made.toReversed().slice(0, MAX_OWN_TOPICS),
    );
    // An agent finds its topics page by page, also far behind topics that its
    // token does not open, and no mark names one of those.
    const old = made.slice(0, MAX_FOUND_TOPICS * 2 + 5);
    const finder = await tokenOf(hub, { ...goOn, topics: old });
    const pages: FoundTopics[] = [];
    let after: string | undefined;
    do {
      const { payload } = await send<FoundTopics>(
        hub,
        finder.headers,
        "topic.read",
        { view: "find", ...(after ? { after } : {}) },
      );
      pages.push(payload);
      after = payload.next;
    } while (after && pages.length < 9);
    expect(pages.map((page) => page.topics.length)).toEqual([20, 20, 5]);
    expect(pages.map((page) => page.more)).toEqual([true, true, false]);
    expect(
      pages.flatMap((page) => page.topics.map(({ topicId }) => topicId)),
    ).toEqual(old.toReversed());
    for (const page of pages.slice(0, 2))
      expect(page.next).toEndWith(`.${page.topics.at(-1)?.topicId}`);
    // One search reads a hundred titles, so the oldest is on the next page.
    const [member] = await opened.rows("topic_member");
    const reader = {
      person: String(member?.principal),
      reaches: () => () => true,
    };
    const search = async (from?: string) => {
      const found = await hub.hub.findTopics(reader, {
        title: "topic 1",
        most: MAX_OWN_TOPICS,
        ...(from ? { after: from } : {}),
      });
      if (!found.ok) throw new Error(found.code);
      return found.value;
    };
    const newer = await search();
    expect(newer.topics.map(({ title }) => title)).toEqual(
      [101, 100, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10].map(
        (n) => `Topic ${n}`,
      ),
    );
    expect(newer.more).toBe(true);
    expect(await search(newer.next)).toEqual({
      view: "find",
      topics: [expect.objectContaining({ title: "Topic 1" })],
      more: false,
    });
    // The last topic of a page closes while the titles are read: neither the page
    // nor its mark names it, and the next page goes on behind it.
    const newest = made.toReversed();
    const closed = newest[MAX_FOUND_TOPICS - 1] ?? "";
    let looks = 0;
    const cut = await hub.hub.findTopics({
      ...reader,
      reaches: () => {
        const before = looks++ === 0;
        return ({ topicId }) => before || topicId !== closed;
      },
    });
    if (!cut.ok) throw new Error(cut.code);
    expect(JSON.stringify(cut.value)).not.toContain(closed);
    expect(cut.value.topics).toHaveLength(MAX_FOUND_TOPICS - 1);
    expect(cut.value.next).toEndWith(`.${newest[MAX_FOUND_TOPICS - 2]}`);
    // The oldest is not in the list, and a hand-made request still names it.
    const { headers } = await tokenOf(hub, {
      ...goOn,
      topics: [made[0] ?? ""],
    });
    expect(
      (
        await send(hub, headers, "topic.read", {
          view: "brief",
          topicId: made[0] ?? "",
        })
      ).payload,
    ).toMatchObject({ title: "Topic 1" });

    // From here on, topics close between the look and the reply.
    const turn = (state: "active" | "frozen", ids: readonly string[]) =>
      opened.changeNow(
        `UPDATE topic SET state='${state}' WHERE topic_id IN ('${ids.join("','")}')`,
      );
    /** What a list says while these close, one group at each look of the Hub. */
    async function whileClosing<Told>(
      read: () => Promise<Told>,
      size: number,
      ...groups: readonly (readonly string[])[]
    ): Promise<Told> {
      let titles = 0;
      meanwhile = async () => {
        const group = titles % size ? undefined : groups[titles / size];
        titles += 1;
        if (group?.length) await turn("frozen", group);
      };
      const told = await read();
      meanwhile = undefined;
      for (const id of groups.flat())
        expect(JSON.stringify(told)).not.toContain(id);
      return told;
    }
    const idsOf = (page: { topics: readonly { topicId: string }[] }) =>
      page.topics.map(({ topicId }) => topicId);
    const find = async (after?: string) =>
      (
        await send<FoundTopics>(hub, finder.headers, "topic.read", {
          view: "find",
          ...(after ? { after } : {}),
        })
      ).payload;
    const page = await browser(hub);

    // A whole first page closes. The reply is the page behind it.
    const listed = await whileClosing(
      () => ownTopics(hub, page),
      MAX_OWN_TOPICS,
      newest.slice(0, MAX_OWN_TOPICS),
    );
    expect({ ids: idsOf(listed), more: listed.more }).toEqual({
      ids: newest.slice(MAX_OWN_TOPICS),
      more: false,
    });
    await turn("active", made);
    const usable = old.toReversed();
    const second = await whileClosing(
      find,
      MAX_FOUND_TOPICS,
      usable.slice(0, MAX_FOUND_TOPICS),
    );
    expect(idsOf(second)).toEqual(usable.slice(20, 40));
    expect(idsOf(await find(second.next))).toEqual(usable.slice(40));
    await turn("active", made);

    // Everything closes. The reply is that of a person without a topic.
    expect(
      await whileClosing(() => ownTopics(hub, page), MAX_OWN_TOPICS, made),
    ).toEqual(NOTHING);
    await turn("active", made);
    expect(await whileClosing(find, MAX_FOUND_TOPICS, made)).toEqual({
      view: "find",
      ...NOTHING,
    });
    await turn("active", made);

    // Topics close in each call of one search: the last one, the whole page, the
    // first half, every other one. The rest is shown once and in order.
    const list = async (after?: string) => {
      const told = await hub.hub.findTopics(reader, after ? { after } : {});
      if (!told.ok) throw new Error(told.code);
      return told.value;
    };
    const shown: string[] = [];
    const gone = new Set<string>();
    let from: string | undefined;
    for (const closes of [
      (at: number) => at === 19,
      () => true,
      (at: number) => at < 10,
      (at: number) => at % 2 === 0,
      () => false,
    ]) {
      const last = shown.at(-1);
      const ahead = newest
        .slice(last ? newest.indexOf(last) + 1 : 0)
        .filter((id) => !gone.has(id));
      const group = ahead
        .slice(0, MAX_FOUND_TOPICS)
        .filter((_id, at) => closes(at));
      for (const id of group) gone.add(id);
      const told = await whileClosing(
        () => list(from),
        MAX_FOUND_TOPICS,
        group,
      );
      shown.push(...idsOf(told));
      from = told.next;
      if (!told.more) break;
    }
    expect(from).toBeUndefined();
    expect(gone.size).toBeGreaterThan(MAX_FOUND_TOPICS);
    expect(shown).toEqual(newest.filter((id) => !gone.has(id)));
    await turn("active", made);

    // Page after page closes. The Hub stops looking, and its mark goes on from the
    // beginning, or from where the call began.
    const three = [0, 20, 40].map((at) => newest.slice(at, at + 20));
    const none = await whileClosing(list, MAX_FOUND_TOPICS, ...three);
    expect(none).toEqual({
      view: "find",
      topics: [],
      more: true,
      next: expect.any(String),
    });
    expect(made.some((id) => none.next?.includes(id))).toBe(false);
    // It also stands before a topic of the last moment that the contract has.
    const [latest] = await opened.rows("topic", `topic_id='${newest[60]}'`);
    const changedAt = (ms: unknown) =>
      opened.changeNow(
        `UPDATE topic SET changed_ms=${ms} WHERE topic_id='${newest[60]}'`,
      );
    await changedAt(MAX_TOPIC_MS);
    expect(idsOf(await list(none.next))).toEqual(newest.slice(60, 80));
    // The route takes that mark too.
    expect(await find(none.next)).toEqual(await find());
    await changedAt(latest?.changed_ms);
    await turn("active", made);
    const start = (await list()).next;
    const later = [20, 40, 60].map((at) => newest.slice(at, at + 20));
    expect(
      await whileClosing(() => list(start), MAX_FOUND_TOPICS, ...later),
    ).toEqual({
      view: "find",
      topics: [],
      more: true,
      next: start ?? "",
    });
    expect(idsOf(await list(start))).toEqual(newest.slice(80, 100));
    await turn("active", made);

    // The person's own list looks at a hundred at once. It has no mark, so after
    // three such pages it says only that there is more. On SQLite only: the pages
    // above close on both, and 200 more topics take PostgreSQL seconds.
    if (engine !== "SQLite") return;
    await makeUpTo(MAX_OWN_TOPICS * 3 + 1);
    const all = made.toReversed();
    const hundreds = [0, 1, 2].map((at) =>
      all.slice(at * MAX_OWN_TOPICS, (at + 1) * MAX_OWN_TOPICS),
    );
    const again = await browser(hub);
    expect(
      await whileClosing(
        () => ownTopics(hub, again),
        MAX_OWN_TOPICS,
        ...hundreds,
      ),
    ).toEqual({ topics: [], more: true });
    const left = await ownTopics(hub, again);
    expect({ ids: idsOf(left), more: left.more }).toEqual({
      ids: made.slice(0, 1),
      more: false,
    });
  }, 120_000);
});

test("a new signing key closes each topic until it is named again, and a repeated create makes another", async () => {
  using scratch = enrollmentScratch();
  const create = (hub: TestHub, headers: Record<string, string>) =>
    send<Lead>(hub, headers, "topic.write", {
      act: "create",
      title: "Shelf",
      idempotencyKey: "one-key",
    });
  const topics: string[] = [];
  let earlier: Record<string, string>[] = [];
  for (const when of ["with the first key", "with another key"]) {
    await using hub = await openHub(scratch, "hub", { seed: when });
    if (!topics.length) await hub.admin.allowViewer(terms);
    const [topicId = ""] = topics;
    const resume = { view: "resume", topicId };
    for (const headers of earlier)
      expect((await send(hub, headers, "topic.read", resume)).status).toBe(404);
    const maker = await tokenOf(hub, AGENT);
    const { status, payload } = await create(hub, maker.headers);
    expect(status).toBe(200);
    expect(topics).not.toContain(payload.topicId);
    topics.push(payload.topicId);
    const named = await tokenOf(hub, {
      ...goOn,
      topics: [topics[0] ?? ""],
    });
    expect(
      (
        await send(hub, named.headers, "topic.read", {
          ...resume,
          topicId: topics[0],
        })
      ).status,
    ).toBe(200);
    earlier = [maker.headers, named.headers];
  }
  expect(topics).toHaveLength(2);
}, 60_000);
