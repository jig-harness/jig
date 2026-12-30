// Scope: what changes between the moment the Hub looks at a call and the moment
// it writes: the token is revoked, the person's rights are cut, the person is
// revoked or erased, a title is erased. The write asks again and writes nothing.
// A read asks again after it has the words. On SQLite, and on PostgreSQL where a
// test server is given.
import { describe, expect, test } from "bun:test";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { TOPIC_NOT_HERE } from "../../packages/protocol/src/topic-calls.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  AGENT,
  asBob,
  asked,
  ENGINES,
  everyCall,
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
  browser,
  revokeOf,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";

type At = "append" | "topic-brief" | "topic-text";

/** A log that stands still at one call until it is let go. */
function standing() {
  let armed: { at: At; hit: () => void; go: Promise<void> } | undefined;
  const pause = async (at: At) => {
    if (armed?.at !== at) return;
    const { hit, go } = armed;
    armed = undefined;
    hit();
    await go;
  };
  return {
    arm(at: At) {
      const reached = Promise.withResolvers<void>();
      const go = Promise.withResolvers<void>();
      armed = { at, hit: reached.resolve, go: go.promise };
      return { reached: reached.promise, open: go.resolve };
    },
    wrap: (log: HostedRecoveryLog): HostedRecoveryLog => ({
      ...log,
      async append(entry) {
        await pause("append");
        return await log.append(entry);
      },
      async readEvidence(fence, key) {
        for (const at of ["topic-brief", "topic-text"] as const)
          if (key.objectId.startsWith(at)) await pause(at);
        return await log.readEvidence(fence, key);
      },
    }),
  };
}

type Token = Awaited<ReturnType<typeof tokenOf>>;

/** Each change, and how the refused call names it. */
const CHANGES = {
  "the token is revoked": {
    change: ({ hub }: TopicHub, token: Token) =>
      tokens(hub, token.page, "revoke", {
        ...revokeOf(token.tokenId),
        payload: {
          idempotencyKey: `revoke-${token.tokenId}`,
          tokenId: token.tokenId,
        },
      }),
    status: 401,
  },
  "the person's rights are cut": {
    change: ({ hub }: TopicHub) =>
      hub.admin.allowViewer({
        ...terms,
        capabilities: ["health.read"],
        repositories: [],
      }),
    status: 403,
  },
  "the person is revoked": {
    change: ({ hub }: TopicHub) =>
      hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" }),
    status: 403,
  },
} as const;
/** Each way in which a topic closes to its caller, whose token stays good, and
 * what a list of the caller's topics still holds then. */
const CLOSED = {
  "it got another owner": {
    close: ({ changeNow }: TopicHub, topicId: string) =>
      changeNow(
        `UPDATE topic_member SET principal='person:${"b".repeat(32)}' WHERE topic_id='${topicId}'`,
      ),
    rest: ["the other one"],
  },
  "it was frozen": {
    close: ({ changeNow }: TopicHub, topicId: string) =>
      changeNow(`UPDATE topic SET state='frozen' WHERE topic_id='${topicId}'`),
    rest: ["the other one"],
  },
  "its person was erased": {
    async close({ hub, rows }: TopicHub, topicId: string) {
      const [member] = await rows("topic_member", `topic_id='${topicId}'`);
      const gone = await hub.hub.removeTopicPerson(String(member?.principal));
      expect(gone).toMatchObject({ ok: true });
    },
    rest: [],
  },
} as const;
interface Listed {
  readonly topics: readonly { readonly topicId: string }[];
}
/** Each read, and the text at which it is held. */
const READS = [
  ["topic-brief", { view: "brief" }],
  ["topic-brief", { view: "resume" }],
  ["topic-text", { view: "resume" }],
  ["topic-text", { view: "question", number: 1 }],
  ["topic-text", { view: "history" }],
  ["topic-brief", { view: "find" }],
  ["topic-brief", { view: "find", title: "shelf" }],
  ["topic-brief", { view: "own" }],
] as const;
const WRITES = ["create", "lead", "brief", "journal", "ask"] as const;

/** Time for a call to come to the Hub's one writer, where it waits. */
const settled = () => Bun.sleep(150);

describe.each(ENGINES)("on %s", (engine) => {
  test.each(Object.entries(CHANGES))(
    "a write that waited while %s writes nothing",
    async (_name, { change, status }) => {
      using scratch = enrollmentScratch();
      const log = standing();
      await using opened = await openTopicHub(engine, scratch, {
        wrapLog: log.wrap,
      });
      const { hub } = opened;
      const bob = await tokenOf(hub, AGENT, asBob);
      for (const act of WRITES) {
        await hub.admin.allowViewer(terms);
        const alice = await tokenOf(hub, AGENT);
        const topic = await newTopic(hub, alice.headers);
        const [kind, payload] =
          act === "create"
            ? ([
                "topic.write",
                { act, title: "Mine", idempotencyKey: "mine" },
              ] as const)
            : (everyCall(topic, "mine").find(
                ([, one]) =>
                  "idempotencyKey" in one &&
                  one.idempotencyKey === `mine-${act}`,
              ) ?? ["topic.read", {}]);
        const before = await opened.state();
        // Bob's entry holds the writer. The change waits for it, then the call,
        // which has looked at the token by then and found it good.
        const held = log.arm("append");
        const bobs = send(hub, bob.headers, "topic.write", {
          act: "create",
          title: "Of Bob",
          idempotencyKey: `held-${act}`,
        });
        await held.reached;
        const changing = change(opened, alice);
        await settled();
        const calling = send(hub, alice.headers, kind, payload);
        await settled();
        held.open();
        const [mine, his] = await Promise.all([calling, bobs, changing]);
        expect({ act, status: mine.status }).toEqual({ act, status });
        expect(his.status).toBe(200);
        // Only Bob's topic is new.
        const after = await opened.state();
        const added = Object.entries(after).flatMap(([table, rows]) =>
          rows.length === before[table]?.length ? [] : [table],
        );
        expect({ act, added }).toEqual({
          act,
          added: ["topic", "topic_member", "topic_lead", "events", "receipts"],
        });
        expect(
          (await opened.rows("topic", `topic_id='${topic.topicId}'`))[0],
        ).toMatchObject({ seq: expect.anything() });
        expect(
          await opened.rows("event_record", `binding='${topic.topicId}'`),
        ).toHaveLength(1);
        expect(
          await opened.rows(
            "topic_lead",
            `topic_id='${topic.topicId}' AND ended_ms IS NULL AND term=1`,
          ),
        ).toHaveLength(1);
        for (const table of ["topic", "events", "receipts", "topic_lead"])
          expect({ table, n: after[table]?.length }).toEqual({
            table,
            n: (before[table]?.length ?? 0) + 1,
          });
      }
    },
    60_000,
  );

  test.each(Object.entries(CHANGES))(
    "a read that waited while %s shows nothing",
    async (_name, { change, status }) => {
      using scratch = enrollmentScratch();
      const log = standing();
      await using opened = await openTopicHub(engine, scratch, {
        wrapLog: log.wrap,
      });
      const { hub } = opened;
      for (const [at, view] of [
        ["topic-brief", { view: "find" }],
        ["topic-brief", { view: "brief" }],
        ["topic-brief", { view: "resume" }],
        ["topic-text", { view: "question", number: 1 }],
        ["topic-text", { view: "history" }],
      ] as const) {
        await hub.admin.allowViewer(terms);
        const alice = await tokenOf(hub, AGENT);
        const topic = await newTopic(hub, alice.headers);
        const lead = await asked(hub, alice.headers, topic, questions(1));
        const noted = await send(hub, alice.headers, "topic.write", {
          act: "journal",
          ...led(lead),
          text: "A secret",
          idempotencyKey: `journal-${view.view}`,
        });
        expect(noted.status).toBe(200);
        const held = log.arm(at);
        const reading = send(hub, alice.headers, "topic.read", {
          ...view,
          ...(view.view === "find" ? {} : { topicId: topic.topicId }),
        });
        await held.reached;
        await change(opened, alice);
        held.open();
        const { status: told, payload } = await reading;
        expect({ view: view.view, told }).toEqual({
          view: view.view,
          told: status,
        });
        expect(Object.keys(payload).sort()).toEqual(["code", "reason"]);
      }
    },
    60_000,
  );

  test("a topic that closed to its caller while it was read is not shown", async () => {
    using scratch = enrollmentScratch();
    const log = standing();
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: log.wrap,
    });
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const page = await browser(hub);
    const other = await newTopic(hub, headers, { title: "The other one" });
    const hidden = { status: 404, reason: TOPIC_NOT_HERE };
    // The person is erased last, and the other topic is closed with them.
    for (const [name, { close, rest }] of Object.entries(CLOSED)) {
      const told: Record<string, unknown> = {};
      for (const [at, view] of READS) {
        scratch.advance(1);
        const topic = await newTopic(hub, headers);
        const { topicId } = topic;
        const lead = await asked(hub, headers, topic, questions(1));
        const noted = await send(hub, headers, "topic.write", {
          act: "journal",
          ...led(lead),
          text: "A secret",
          idempotencyKey: `journal-${topicId}`,
        });
        expect(noted.status).toBe(200);
        const names = ({ topics }: Listed) =>
          topics.map((one) =>
            one.topicId === other.topicId ? "the other one" : "this one",
          );
        const read = async () => {
          if (view.view === "own") return names(await ownTopics(hub, page));
          const { status, payload } = await send(hub, headers, "topic.read", {
            ...view,
            ...(view.view === "find" ? {} : { topicId }),
          });
          return "topics" in payload
            ? names(payload as unknown as Listed)
            : { status, reason: payload.reason };
        };
        const held = log.arm(at);
        const reading = read();
        await held.reached;
        await close(opened, topicId);
        held.open();
        told[`${JSON.stringify(view)} at ${at}`] = await reading;
      }
      expect({ name, told }).toEqual({
        name,
        told: {
          '{"view":"brief"} at topic-brief': hidden,
          '{"view":"resume"} at topic-brief': hidden,
          '{"view":"resume"} at topic-text': hidden,
          '{"view":"question","number":1} at topic-text': hidden,
          '{"view":"history"} at topic-text': hidden,
          '{"view":"find"} at topic-brief': rest,
          '{"view":"find","title":"shelf"} at topic-brief': [],
          '{"view":"own"} at topic-brief': rest,
        },
      });
    }
  }, 60_000);

  test("a list of topics that waited while its person was revoked shows none", async () => {
    using scratch = enrollmentScratch();
    const log = standing();
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: log.wrap,
    });
    const { hub } = opened;
    const alice = await tokenOf(hub, AGENT);
    await newTopic(hub, alice.headers);
    const page = await browser(hub);
    const held = log.arm("topic-brief");
    const listing = ownTopics(hub, page).then(
      () => "shown",
      () => "refused",
    );
    await held.reached;
    await hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
    held.open();
    expect(await listing).toBe("refused");
  }, 60_000);

  test("a person who was erased while the write waited leaves no row", async () => {
    using scratch = enrollmentScratch();
    const log = standing();
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: log.wrap,
    });
    const { hub } = opened;
    const alice = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, alice.headers);
    const [member] = await opened.rows(
      "topic_member",
      `topic_id='${topic.topicId}'`,
    );
    const before = await opened.state();
    // The call has her number, and reads the title before it writes.
    const held = log.arm("topic-brief");
    const late = send(hub, alice.headers, "topic.write", {
      act: "brief",
      ...led(topic),
      brief: { nextAct: "Late", owed: "", running: "", cautions: "" },
      idempotencyKey: "late",
    });
    await held.reached;
    expect(
      await hub.hub.removeTopicPerson(String(member?.principal)),
    ).toMatchObject({ ok: true });
    held.open();
    expect((await late).status).toBe(404);
    expect(await opened.state()).toEqual(before);
  }, 60_000);

  test("a title that was erased since it was read does not come back with a brief", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const alice = await tokenOf(hub, AGENT);
    const topic = await newTopic(hub, alice.headers);
    const { topicId } = topic;
    // No operation erases a title yet. This is the row that such a one leaves,
    // with the text itself still to go, as in the moment between the two.
    await opened.change(
      `INSERT INTO applied_purge (object_id,through_rev) VALUES ('topic-brief:${topicId}',1)`,
    );
    const [member] = await opened.rows("topic_member");
    // The call had read the title before that.
    const written = await hub.hub.writeTopicBrief(
      {
        operation: "topic.write",
        keyMark: "a".repeat(64),
        requestMark: `sha256:${"b".repeat(64)}`,
        person: String(member?.principal),
        reaches: () => () => true,
      },
      led(topic),
      "Where the shelf goes",
      { nextAct: "Go on", owed: "", running: "", cautions: "" },
    );
    expect(written).toMatchObject({ ok: true });
    expect(
      (await send(hub, alice.headers, "topic.read", { view: "brief", topicId }))
        .payload,
    ).toMatchObject({ title: null, brief: { nextAct: "Go on" } });
  }, 60_000);
});
