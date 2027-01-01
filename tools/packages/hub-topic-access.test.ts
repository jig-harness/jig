// Scope: who works with a topic, and what everybody else is told: each
// operation with each kind of credential, over the Hub's real listeners. What a
// caller does not reach answers like what does not exist, byte for byte. On
// SQLite, and on PostgreSQL where a test server is given.
import { describe, expect, test } from "bun:test";
import {
  AGENT_TOKEN_NEEDED,
  DECISION_ASK_PATH,
  TASK_WRITE_PATH,
  TOPIC_ARCHIVED,
  TOPIC_NOT_HERE,
  TOPIC_READ_PATH,
  TOPIC_WAIT_PATH,
  TOPIC_WRITE_PATH,
  type TopicCalls,
} from "../../packages/protocol/src/topic-calls.ts";
import {
  enrollmentScratch,
  openHost,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import {
  AGENT,
  asBob,
  asked,
  ENGINES,
  everyCall,
  type Lead,
  newTopic,
  openTopicHub,
  questions,
  send,
  tokenOf,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";
import {
  ALICE,
  bearer,
  browser,
  frame,
  HOUR,
  principalOfAlice,
  refreshOf,
  revokeOf,
  signIn,
  tokens,
} from "./hub-viewer-requests.ts";

const PATHS = {
  "topic.read": TOPIC_READ_PATH,
  "topic.wait": TOPIC_WAIT_PATH,
  "topic.write": TOPIC_WRITE_PATH,
  "decision.ask": DECISION_ASK_PATH,
  "task.write": TASK_WRITE_PATH,
} as const satisfies Record<keyof TopicCalls, string>;
const ABSENT = `topic_${"0".repeat(32)}`;
const create = (key: string) => ({
  act: "create",
  title: "A topic of theirs",
  idempotencyKey: key,
});

/** What the caller gets for each operation, as the bytes that say why. */
async function answers(
  { hub }: TopicHub,
  headers: Record<string, string>,
  lead: Lead,
) {
  const told: string[] = [];
  for (const [kind, payload] of everyCall(lead)) {
    const answer = await send(hub, headers, kind, payload);
    told.push(`${answer.status} ${JSON.stringify(answer.payload)}`);
  }
  return told;
}
const hidden = `404 ${JSON.stringify({ code: "not-found", reason: TOPIC_NOT_HERE })}`;

const archived = `409 ${JSON.stringify({ code: "attempt-closed", reason: TOPIC_ARCHIVED })}`;

/** A topic of Alice with one question, and the token that made it. */
async function topicOfAlice(opened: TopicHub) {
  const alice = await tokenOf(opened.hub, AGENT);
  const topic = await newTopic(opened.hub, alice.headers, {
    title: "Nobody hears of this",
  });
  const lead = await asked(opened.hub, alice.headers, topic, questions(1));
  return { alice, lead };
}

describe.each(ENGINES)("on %s", (engine) => {
  test("no other kind of credential reads or writes a topic, or hears of one", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { lead } = await topicOfAlice(opened);
    const byAdministrator = async (
      tokenClass: "human-cli" | "human-mcp",
      label: string,
    ) =>
      bearer(
        (
          await hub.admin.issueToken({
            viewer: ALICE,
            tokenClass,
            label,
            lifetimeMs: HOUR,
          })
        ).token,
      );
    const program = await tokenOf(hub);
    const cookie = (await signIn(hub)).write;
    const callers: Readonly<Record<string, Record<string, string>>> = {
      administrator: await byAdministrator("human-cli", "ops"),
      "private tool": await byAdministrator("human-mcp", "tool"),
      program: program.headers,
    };
    const kept = [await opened.state(), opened.log()];
    for (const [name, headers] of Object.entries(callers)) {
      // The topic makes no difference: neither one nor the other is looked up.
      const told = await answers(opened, headers, lead);
      expect(told).toEqual(
        await answers(opened, headers, { ...lead, topicId: ABSENT }),
      );
      for (const one of told)
        expect({ name, one }).toEqual({
          name,
          one: expect.stringMatching(/^403 .*"outside-scope"/),
        });
      if (name !== "private tool")
        for (const one of told) expect(one).toContain(AGENT_TOKEN_NEEDED);
      expect(
        (await send(hub, headers, "topic.write", create(name))).status,
      ).toBe(403);
      expect(
        (await send(hub, headers, "topic.read", { view: "find" })).status,
      ).toBe(403);
    }
    // The person's own page has no such call either.
    for (const one of await answers(opened, await browser(hub), lead))
      expect(one).toMatch(/^403 /);
    // This listener takes no cookie, and nobody without a proof.
    for (const nobody of [cookie, {}])
      for (const one of await answers(opened, nobody, lead))
        expect(one).toMatch(/^401 /);
    expect([await opened.state(), opened.log()]).toEqual(kept);
  }, 60_000);

  test("an agent of somebody else, or one the topic is not open to, finds nothing", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { lead } = await topicOfAlice(opened);
    const bob = await tokenOf(hub, AGENT, asBob);
    const others = {
      "Bob's": bob.headers,
      "Alice's other": (await tokenOf(hub, AGENT)).headers,
      "Alice's, for no topic": (await tokenOf(hub, { createTopics: false }))
        .headers,
    };
    const unable = await tokenOf(hub, { createTopics: false }, asBob);
    const kept = [await opened.state(), opened.log()];
    for (const headers of Object.values(others)) {
      expect(await answers(opened, headers, lead)).toEqual(
        everyCall(lead).map(() => hidden),
      );
      expect(
        await answers(opened, headers, { ...lead, topicId: ABSENT }),
      ).toEqual(everyCall(lead).map(() => hidden));
      expect(
        (await send(hub, headers, "topic.read", { view: "find" })).payload,
      ).toEqual({ view: "find", topics: [], more: false });
    }
    // A token without the right creates none, and its person gets no number.
    expect(
      await send(hub, unable.headers, "topic.write", create("no-right")),
    ).toMatchObject({ status: 403, payload: { code: "outside-scope" } });
    expect([await opened.state(), opened.log()]).toEqual(kept);
    // Bob now has a topic of his own, and still finds only that one.
    const own = await newTopic(hub, bob.headers, { title: "Of Bob" });
    expect(
      (await send(hub, bob.headers, "topic.read", { view: "find" })).payload,
    ).toMatchObject({ topics: [{ topicId: own.topicId, title: "Of Bob" }] });
    expect(await answers(opened, bob.headers, lead)).toEqual(
      everyCall(lead).map(() => hidden),
    );
    // Nobody names a topic of somebody else, and hears the same of an absent one.
    const named = async (topicId: string) => {
      const page = await browser(hub, asBob);
      const { status, payload } = await tokens(
        hub,
        page,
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
    const refusal = await named(lead.topicId);
    expect(refusal).toEqual(await named(ABSENT));
    expect(refusal[0]).toBe(404);
  }, 60_000);

  test("a topic closes to its own token with the person's part in it", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { lead: other, alice } = await topicOfAlice(opened);
    const making = { act: "create", title: "Mine", idempotencyKey: "again" };
    const topic = await newTopic(opened.hub, alice.headers, making);
    const lead = { ...other, ...topic };
    const { topicId } = lead;
    expect((await answers(opened, alice.headers, lead))[0]).toMatch(/^200 /);
    await opened.changeNow(
      `UPDATE topic SET state='archived' WHERE topic_id='${other.topicId}'`,
    );
    const stale = { ...lead, revision: 3, term: 2 };
    const [member] = await opened.rows("topic_member");
    const owner = (person: string) =>
      `UPDATE topic_member SET principal='${person}' WHERE topic_id='${topicId}'`;
    for (const [change, back] of [
      // The topic is somebody else's, though this token made it.
      [`person:${"b".repeat(32)}`, String(member?.principal)].map(owner),
      ...["asked", "member", "may-lead"].map((role) => [
        `UPDATE topic_member SET role='${role}' WHERE topic_id='${topicId}'`,
        `UPDATE topic_member SET role='owner' WHERE topic_id='${topicId}'`,
      ]),
      ...["archived", "frozen", "deleted"].map((state) => [
        `UPDATE topic SET state='${state}' WHERE topic_id='${topicId}'`,
        `UPDATE topic SET state='active' WHERE topic_id='${topicId}'`,
      ]),
    ] as [string, string][]) {
      await opened.changeNow(change);
      const kept = [await opened.state(), opened.log()];
      // Its own agent is told that the person archived it. hub-topic-page.test.ts
      // holds that a token of another topic is not.
      expect(await answers(opened, alice.headers, stale)).toEqual(
        everyCall(lead).map(() =>
          change.includes("'archived'") ? archived : hidden,
        ),
      );
      expect(
        (await send(opened.hub, alice.headers, "topic.read", { view: "find" }))
          .payload,
      ).toEqual({ view: "find", topics: [], more: false });
      // Nor does the repeat of the call that made it give its receipt and key.
      expect(
        await send(opened.hub, alice.headers, "topic.write", making),
      ).toMatchObject({ status: 404, payload: { reason: TOPIC_NOT_HERE } });
      expect([await opened.state(), opened.log()]).toEqual(kept);
      await opened.changeNow(back);
    }
    expect(
      (
        await send(opened.hub, alice.headers, "topic.read", {
          view: "brief",
          topicId,
        })
      ).status,
    ).toBe(200);
  }, 120_000);

  test("a token that ended is told only that, and its successor goes on", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { lead, alice } = await topicOfAlice(opened);
    const next = await tokens(
      hub,
      alice.page,
      "refresh",
      refreshOf(alice.tokenId, "again"),
    );
    expect(next.status).toBe(200);
    const headers = bearer(next.payload.token);
    expect(
      (
        await send(hub, headers, "topic.read", {
          view: "brief",
          topicId: lead.topicId,
        })
      ).status,
    ).toBe(200);
    expect(
      await tokens(hub, alice.page, "revoke", revokeOf(next.payload.tokenId)),
    ).toMatchObject({ status: 200 });
    const kept = await opened.state();
    for (const ended of [headers, alice.headers])
      for (const topicId of [lead.topicId, ABSENT])
        for (const one of await answers(opened, ended, { ...lead, topicId }))
          expect(one).toMatch(/^401 .*"token-revoked"/);
    const short = await tokenOf(hub, { ...AGENT, topics: [lead.topicId] });
    scratch.advance(HOUR + 1);
    for (const one of await answers(opened, short.headers, lead))
      expect(one).toMatch(/^401 /);
    expect(await opened.state()).toEqual(kept);
  }, 60_000);

  test("a run that the Hub started has no way to a topic", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { lead } = await topicOfAlice(opened);
    const enrollment = await openHost(scratch, hub).join();
    const kept = [await opened.state(), opened.log()];
    for (const [kind, payload] of everyCall(lead)) {
      const signed = signedBy(
        enrollment,
        hub.pin,
        scratch.clock,
        PATHS[kind],
        frame(kind, payload),
      );
      expect(await signed()).toMatchObject({
        status: 404,
        payload: { code: "not-found" },
      });
      expect(
        (await send(hub, bearer(enrollment.credentialId), kind, payload))
          .status,
      ).toBe(401);
    }
    expect([await opened.state(), opened.log()]).toEqual(kept);
  }, 60_000);

  test("no entry of the log leads from a topic to its person", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const first = await tokenOf(hub, AGENT);
    const next = await tokens(
      hub,
      first.page,
      "refresh",
      refreshOf(first.tokenId, "again"),
    );
    const headers = bearer(next.payload.token);
    const before = new Set(
      opened.log().entries.map(({ payload_digest }) => String(payload_digest)),
    );
    const made = await newTopic(hub, headers);
    let lead: Lead = made;
    const { topicId } = made;
    for (const act of ["lead", "brief", "journal", "ask"]) {
      const call = everyCall(lead, "own").find(
        ([, payload]) =>
          "idempotencyKey" in payload && payload.idempotencyKey.endsWith(act),
      );
      const { status, payload } = await send<Lead>(
        hub,
        headers,
        call?.[0] ?? "topic.read",
        call?.[1] ?? {},
      );
      expect({ act, status }).toEqual({ act, status: 200 });
      lead = { ...lead, ...payload };
    }
    const other = await newTopic(hub, headers);
    const { entries, payloads } = opened.log();
    const text = (row: Readonly<Record<string, unknown>>) =>
      Object.values(row)
        .map((value) =>
          value instanceof Uint8Array
            ? Buffer.from(value).toString("utf8")
            : String(value),
        )
        .join("\n");
    const written = [
      ...entries.filter(
        ({ payload_digest }) => !before.has(String(payload_digest)),
      ),
      ...payloads.filter(({ digest }) => !before.has(String(digest))),
    ].map(text);
    expect(written).toHaveLength(12);
    expect(written.join("\n")).toContain(topicId);
    for (const name of [
      "alice",
      principalOfAlice,
      first.tokenId,
      next.payload.tokenId,
      "own-journal",
    ])
      expect(written.join("\n")).not.toContain(name);
    // Two topics of one token do not carry the same mark.
    const marks = (await opened.rows("event_record", "family='topic-event'"))
      .map(({ body }) => JSON.parse(String(body)) as { by?: string })
      .flatMap(({ by }) => (by === undefined ? [] : [by]));
    expect(marks).toHaveLength(2);
    expect(new Set(marks).size).toBe(2);
    expect(other.topicId).not.toBe(topicId);
  }, 60_000);
});
