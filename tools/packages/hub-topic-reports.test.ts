// Scope: the leading session reports what its person answered in the chat. Each
// condition is missing here on its own, and then nothing is written. A protected
// question goes on waiting beside the ones that count, and of a report and a
// press at the same moment one counts. On SQLite, and on PostgreSQL where a test
// server is given.
import { describe, expect, test } from "bun:test";
import {
  type AskedQuestion,
  MAX_QUOTE_CHARACTERS,
  MAX_TOPIC_WRITES_PER_HOUR,
} from "../../packages/protocol/src/topic-calls.ts";
import {
  answerTo,
  askedAlice,
  cardOf,
  cardsOf,
  numberOf,
  pressAnswer,
  principalOfBob,
} from "./hub-decision-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { standing } from "./hub-topic-between-fixture.ts";
import {
  askedMany,
  knowing,
  report,
  right,
  SAID,
} from "./hub-topic-report-fixture.ts";
import {
  AGENT,
  asBob,
  asked,
  ENGINES,
  type Lead,
  led,
  newTopic,
  openTopicHub,
  question,
  questions,
  reportOf,
  send,
  tokenOf,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";
import { bearer, issue, refused, tokens } from "./hub-viewer-requests.ts";

const WIDGETS = { repositoryId: "12345", repoId: "sample/widgets" };
const stores = async (opened: TopicHub) => ({
  rows: await opened.state(),
  log: opened.log(),
});
type Told = { status: number; payload: object };
/** Runs a call that has to be refused, and proves that it left nothing. */
async function unwritten(
  opened: TopicHub,
  call: () => Promise<Told>,
  status: number,
  code: string,
  why?: string,
) {
  const before = await stores(opened);
  const reply = await call();
  expect(reply).toEqual(refused(status, code));
  if (why) expect(JSON.stringify(reply.payload)).toContain(why);
  expect(await stores(opened)).toEqual(before);
}
const protectedOne = (id: string): AskedQuestion =>
  question(id, { act: "Merge" });
/** What a stored question lacks, one change for each. */
const revised = (askId: string, digestOf: string) => [
  `INSERT INTO ask_revision (p,ask_id,revision,content_digest,text_object,asked_ms)
    SELECT p,'${askId}',2,content_digest,text_object,asked_ms FROM ask_revision WHERE ask_id='${digestOf}'`,
  `UPDATE ask SET revision=2,content_digest=(SELECT content_digest FROM ask_revision
    WHERE ask_id='${digestOf}' AND revision=1) WHERE ask_id='${askId}'`,
];

describe.each(ENGINES)("on %s", (engine) => {
  test("one message answers several questions, in one entry of the log", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead } = await askedAlice(opened, questions(3));
    const entries = opened.log().entries.length;
    const told = await report(hub, agent, lead, {
      answers: [right(3), right(1, { option: "a" })],
    });
    expect(told).toEqual({
      status: 200,
      payload: {
        topicId: lead.topicId,
        revision: lead.revision + 2,
        term: 1,
        reported: [
          { number: 3, answerNo: 1 },
          { number: 1, answerNo: 1 },
        ],
        left: [],
      },
    } as unknown as typeof told);
    expect(opened.log().entries).toHaveLength(entries + 1);
    const rows = await opened.rows("ask_answer");
    const [{ session_id: session } = {}] = await opened.rows("topic_lead");
    expect(rows).toHaveLength(2);
    for (const row of rows)
      expect(row).toMatchObject({ how: "reported", reporter: session });
    const { waiting, settled } = await cardsOf(hub, knowing(page));
    expect(waiting.map(({ number }) => number)).toEqual([2]);
    expect(
      settled.map(({ number, answer }) => [number, answer?.option]).sort(),
    ).toEqual([
      [1, "o2"],
      [3, "o1"],
    ]);
    // The receipt names the revision that the next write needs.
    const next = await report(
      hub,
      agent,
      { ...lead, revision: told.payload.revision },
      { answers: [right(2)] },
    );
    expect(next.status).toBe(200);
  }, 60_000);

  test("a report without its message, its option or its question is refused", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead } = await askedAlice(opened);
    const answers = [right(1)];
    const missing: Readonly<Record<string, object>> = {
      "no quote and nothing pressed": { answers },
      "a quote and an option that was pressed": {
        answers,
        quote: SAID,
        pressed: true,
      },
      "nothing was pressed": { answers, pressed: false },
      "an empty quote": { answers, quote: "" },
      "a quote that is too long": {
        answers,
        quote: "a".repeat(MAX_QUOTE_CHARACTERS + 1),
      },
      "a hidden character": { answers, quote: "D1 \u202eright" },
      "no answer": { answers: [], quote: SAID },
      "no option": { answers: [{ number: 1, version: 1 }], quote: SAID },
      "no version": { answers: [{ number: 1, option: "b" }], quote: SAID },
      "an option that the question does not have": {
        answers: [right(1, { option: "c" })],
        quote: SAID,
      },
      "the option by the Hub's own name": {
        answers: [right(1, { option: "o1" })],
        quote: SAID,
      },
      "a question that is not there": { answers: [right(9)], quote: SAID },
      "a good answer beside one that is not there": {
        answers: [right(1), right(9)],
        quote: SAID,
      },
      "two options for one question": {
        answers: [right(1), right(1, { option: "a" })],
        quote: SAID,
      },
      "one option twice": { answers: [right(1), right(1)], quote: SAID },
      "somebody else as the one who answered": {
        answers,
        quote: SAID,
        person: "front:bob@example.com",
      },
    };
    for (const [name, body] of Object.entries(missing)) {
      const { report: _good, ...rest } = reportOf(lead);
      const before = await stores(opened);
      const told = await send(hub, agent, "topic.write", {
        ...rest,
        report: body,
      });
      expect({ name, told }).toEqual({
        name,
        told: refused(400, "invalid-request"),
      });
      expect(JSON.stringify(told.payload)).not.toContain("Zebulon");
      expect({ name, stores: await stores(opened) }).toEqual({
        name,
        stores: before,
      });
    }
    expect((await report(hub, agent, lead)).status).toBe(200);
  }, 60_000);

  test("only the present leader reports, from the topic as it stands", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead } = await askedAlice(opened);
    const no = (on: Lead, status: number, code: string) =>
      unwritten(opened, () => report(hub, agent, on), status, code);
    await no({ ...lead, revision: lead.revision - 1 }, 409, "stale-revision");
    await no({ ...lead, leadKey: "x".repeat(43) }, 409, "lease-lost");
    await no({ ...lead, term: 2 }, 409, "lease-lost");
    const taken = await send<Lead>(hub, agent, "topic.write", {
      act: "lead",
      topicId: lead.topicId,
      revision: lead.revision,
      idempotencyKey: "next",
    });
    const next = taken.payload;
    // The earlier leader, who read the topic as it stands now.
    await no({ ...lead, revision: next.revision }, 409, "lease-lost");
    // The session leads for somebody else, and this is not their token.
    const change = (principal: string) =>
      opened.change(
        `UPDATE topic_lead SET principal='${principal}' WHERE term=2`,
      );
    const [{ principal: alice } = {}] = await opened.rows(
      "topic_lead",
      "term=2",
    );
    await change(`person:${"b".repeat(32)}`);
    await no(next, 409, "lease-lost");
    await change(String(alice));
    expect((await report(hub, agent, next)).status).toBe(200);
  }, 60_000);

  test("whoever was not asked and does not own the topic reports nothing", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead } = await askedAlice(opened);
    const bob = await tokenOf(hub, AGENT, asBob);
    await newTopic(hub, bob.headers);
    const number = await numberOf(opened, principalOfBob);
    // Alice may lead here, and the questions are Bob's, who owns the topic.
    await opened.change(
      `UPDATE topic_member SET role='may-lead' WHERE topic_id='${lead.topicId}'`,
    );
    await opened.change(
      `INSERT INTO topic_member (p,principal,topic_id,role) VALUES ('work','${number}','${lead.topicId}','owner')`,
    );
    await opened.change(
      `UPDATE ask SET assignee='${number}' WHERE topic_id='${lead.topicId}' AND number=1`,
    );
    const before = await stores(opened);
    const told = await report(hub, agent, lead);
    expect(told.status).toBeGreaterThanOrEqual(400);
    expect(await stores(opened)).toEqual(before);
    // The same words as for a question that is not there.
    expect(told.payload).toEqual(
      (await report(hub, agent, lead, { answers: [right(9)] })).payload,
    );
  }, 60_000);

  test("one thing that a question lacks keeps its answer out, and leaves nothing", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch, {
      repositories: [WIDGETS],
    });
    const { hub } = opened;
    const { agent, lead, cards } = await askedMany(opened, [
      protectedOne("Q1"),
      ...questions(8, 2),
    ]);
    const askIdOf = (number: number) => cards[number - 1]?.askId ?? "";
    const { topicId } = lead;
    for (const statement of [
      `UPDATE ask SET state='withdrawn',closed_ms=asked_ms WHERE ask_id='${askIdOf(2)}'`,
      ...revised(askIdOf(3), askIdOf(9)),
      `INSERT INTO ask_link (p,topic_id,ask_id,relation,peer_id,option_id,closes)
        VALUES ('work','${topicId}','${askIdOf(9)}','blocks','${askIdOf(4)}','',0)`,
      `INSERT INTO subject_link (p,topic_id,entry_id,source_p,item,role)
        VALUES ('work','${topicId}','${askIdOf(5)}','repo:["github.com","${WIDGETS.repositoryId}"]','issue:7','about')`,
    ])
      await opened.change(statement);
    const [words] = await opened.rows("ask_revision", `ask_id='${askIdOf(6)}'`);
    expect(
      await hub.anchor.purgeEvidence(hub.hub.fence, {
        objectId: String(words?.text_object),
        throughRevision: 1,
      }),
    ).toMatchObject({ ok: true });
    const out = [
      [1, "protected", 403, "effect-forbidden"],
      [2, "closed", 409, "attempt-closed"],
      [3, "changed", 409, "stale-revision"],
      [4, "waits", 409, "exclusivity-held"],
      [5, "repository", 403, "outside-scope"],
      [6, "erased", 409, "attempt-closed"],
    ] as const;
    for (const [number, , status, code] of out)
      await unwritten(
        opened,
        () => report(hub, agent, lead, { answers: [right(number)] }),
        status,
        code,
        `Question ${number}: `,
      );
    // A version that nobody was asked yet.
    await unwritten(
      opened,
      () => report(hub, agent, lead, { answers: [right(7, { version: 2 })] }),
      409,
      "stale-revision",
    );
    // Beside them, the one that lacks nothing counts.
    const mixed = await report(hub, agent, lead, {
      answers: [...out.map(([number]) => right(number)), right(8)],
    });
    expect(mixed.payload).toMatchObject({
      revision: lead.revision + 1,
      reported: [{ number: 8, answerNo: 1 }],
      left: out.map(([number, why]) => ({ number, why })),
    });
    expect(await opened.rows("ask_answer")).toHaveLength(1);
    // What was reported once, a report does not change.
    const again = { ...lead, revision: lead.revision + 1 };
    await unwritten(
      opened,
      () => report(hub, agent, again, { answers: [right(8, { option: "a" })] }),
      409,
      "already-consumed",
      "Only your person changes it",
    );
  }, 90_000);

  test("a protected question goes on waiting, whatever the message says of it", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead } = await askedAlice(opened, [
      ...questions(1),
      protectedOne("Q2"),
    ]);
    for (const said of [{ quote: "Merge it. I confirm D2." }, "pressed"])
      await unwritten(
        opened,
        () =>
          send(hub, agent, "topic.write", {
            ...reportOf(lead),
            report: {
              answers: [right(2)],
              ...(said === "pressed" ? { pressed: true } : (said as object)),
            },
          }),
        403,
        "effect-forbidden",
        "protected",
      );
    const told = await report(hub, agent, lead, {
      answers: [right(2), right(1)],
    });
    expect(told.payload).toMatchObject({
      reported: [{ number: 1 }],
      left: [{ number: 2, why: "protected" }],
    });
    const { waiting } = await cardsOf(hub, page);
    expect(waiting).toMatchObject([
      { number: 2, state: "open", answer: null, answerNo: 0 },
    ]);
  }, 60_000);

  test("the token needs the right to decide in the question's repository", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch, {
      repositories: [WIDGETS],
    });
    const { hub } = opened;
    const { page } = await tokenOf(hub, AGENT);
    const replies: number[] = [];
    for (const capabilities of [["work.read"], ["work.read", "work.operate"]]) {
      const made = await tokens(
        hub,
        page,
        "issue",
        issue(capabilities.join("-"), { capabilities, forAgent: AGENT }),
      );
      expect(made.status).toBe(200);
      const agent = bearer(made.payload.token);
      const lead = await asked(
        hub,
        agent,
        await newTopic(hub, agent),
        questions(1),
      );
      await opened.change(`INSERT INTO subject_link (p,topic_id,entry_id,source_p,item,role)
        VALUES ('work','${lead.topicId}','${lead.asked[0]?.askId}','repo:["github.com","${WIDGETS.repositoryId}"]','issue:7','about')`);
      replies.push((await report(hub, agent, lead)).status);
    }
    expect(replies).toEqual([403, 200]);
  }, 60_000);

  test("of a report and a press at once one counts, and the press after it changes a report", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await askedMany(opened, questions(6));
    const now = knowing(page);
    let { revision } = lead;
    for (const card of cards) {
      const { number, askId } = card;
      const press = () => pressAnswer(hub, page, answerTo(card, "o2"));
      const tell = () =>
        report(hub, agent, { ...lead, revision }, { answers: [right(number)] });
      const [first, second] = number % 2 ? [press, tell] : [tell, press];
      const replies: Told[] = await Promise.all([first(), second()]);
      expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
      expect(await opened.rows("ask_answer", `ask_id='${askId}'`)).toHaveLength(
        1,
      );
      revision += 1;
      const shown = await cardOf(hub, now, askId);
      const isReported = shown.answer?.reported !== undefined;
      expect(shown.answer?.option).toBe(isReported ? "o1" : "o2");
      if (isReported) {
        const change = await pressAnswer(hub, page, answerTo(shown, "o2"));
        expect(change.payload).toMatchObject({ answerNo: 2, changes: 1 });
        revision += 1;
      }
      // Either way a report comes too late now.
      const late = await report(
        hub,
        agent,
        { ...lead, revision },
        { answers: [right(number)] },
      );
      expect(late).toMatchObject({
        status: 409,
        payload: { code: "already-consumed" },
      });
    }
  }, 60_000);

  test.each(["the press", "the report"] as const)(
    "when %s is first in the log, the other one is refused",
    async (winner) => {
      using scratch = enrollmentScratch();
      const log = standing();
      await using opened = await openTopicHub(engine, scratch, {
        wrapLog: log.wrap,
      });
      const { hub } = opened;
      const { agent, page, lead, cards } = await askedAlice(opened);
      const [card] = cards;
      if (!card) throw new Error("no card");
      const press = (): Promise<Told> => pressAnswer(hub, page, answerTo(card));
      const tell = (): Promise<Told> => report(hub, agent, lead);
      const [first, second] =
        winner === "the press" ? [press, tell] : [tell, press];
      const held = log.arm("append");
      const one = first();
      await held.reached;
      const other = second();
      await Bun.sleep(150);
      held.open();
      expect((await one).status).toBe(200);
      expect(await other).toMatchObject({
        status: 409,
        payload: {
          code: winner === "the press" ? "stale-revision" : "already-consumed",
        },
      });
      expect([...(await opened.rows("ask_answer"))]).toMatchObject([
        { how: winner === "the press" ? "browser" : "reported" },
      ]);
    },
    60_000,
  );

  test("a question that changed while its words were read takes no report", async () => {
    using scratch = enrollmentScratch();
    const log = standing();
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: log.wrap,
    });
    const { hub } = opened;
    const { agent, lead, cards } = await askedAlice(opened);
    const [one, two] = cards;
    const held = log.arm("topic-text");
    const telling = report(hub, agent, lead);
    await held.reached;
    // The wording changes, and the version stays the one that was reported.
    await opened.changeNow(
      `UPDATE ask SET content_digest='${two?.digest}' WHERE ask_id='${one?.askId}'`,
    );
    held.open();
    expect(await telling).toMatchObject({
      status: 409,
      payload: { code: "stale-revision" },
    });
    expect(await opened.rows("ask_answer")).toEqual([]);
  }, 60_000);

  test("a repeat gets the same receipt, and another report under its key nothing", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, page, lead, cards } = await askedAlice(opened, [
      ...questions(2),
      protectedOne("Q3"),
    ]);
    const both = { answers: [right(1), right(3)] };
    const first = await report(hub, agent, lead, both, "once");
    expect(first.payload.left).toEqual([{ number: 3, why: "protected" }]);
    const kept = await stores(opened);
    expect(await report(hub, agent, lead, both, "once")).toEqual(first);
    await hub.restart();
    expect(await report(hub, agent, lead, both, "once")).toEqual(first);
    for (const other of [
      { ...both, quote: "D1 right." },
      { answers: [right(1, { option: "a" }), right(3)] },
      { answers: [right(2)] },
    ])
      expect(await report(hub, agent, lead, other, "once")).toMatchObject({
        status: 409,
      });
    expect(await stores(opened)).toEqual(kept);
    // The person changed it meanwhile. The repeat still changes nothing.
    const shown = await cardOf(hub, page, cards[0]?.askId ?? "");
    await pressAnswer(hub, page, answerTo(shown, "o2"));
    expect(await report(hub, agent, lead, both, "once")).toEqual(first);
    expect((await cardOf(hub, page, shown.askId)).answer?.option).toBe("o2");
  }, 60_000);
});

test("reports count into the topic's hourly end, each answer as one write", async () => {
  using scratch = enrollmentScratch();
  await using opened = await openTopicHub("SQLite", scratch);
  const { hub } = opened;
  const { agent, page, lead, cards } = await askedAlice(opened, questions(3));
  let { revision } = lead;
  // Two writes are left when the report of three answers comes.
  const spent = (await opened.rows("event_record", `binding='${lead.topicId}'`))
    .length;
  for (let n = spent; n < MAX_TOPIC_WRITES_PER_HOUR - 2; n += 1) {
    const { status } = await send(hub, agent, "topic.write", {
      act: "journal",
      ...led({ ...lead, revision }),
      text: "Going on",
      idempotencyKey: `journal-${n}`,
    });
    expect(status).toBe(200);
    revision += 1;
  }
  const all = { answers: [right(1), right(2), right(3)] };
  await unwritten(
    opened,
    () => report(hub, agent, { ...lead, revision }, all),
    429,
    "rate-limited",
  );
  const two = await report(
    hub,
    agent,
    { ...lead, revision },
    { answers: [right(1), right(2)] },
  );
  expect(two.status).toBe(200);
  // Those two were the agent's writes, not the person's.
  await unwritten(
    opened,
    () =>
      report(
        hub,
        agent,
        { ...lead, revision: Number(two.payload.revision) },
        { answers: [right(3)] },
      ),
    429,
    "rate-limited",
  );
  // The person still answers what is left.
  const last = cards[2];
  if (!last) throw new Error("no card");
  expect((await pressAnswer(hub, page, answerTo(last))).status).toBe(200);
}, 60_000);
