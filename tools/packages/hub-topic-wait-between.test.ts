// Scope: what changes between the moment a held wait has read its topic and its
// reply: the topic gets another owner, is frozen or archived, the person is
// erased, the token ends, another session takes the lead. The Hub asks again and tells
// nothing of a topic that closed, and neither does a command that waits or that
// takes the lead. On SQLite, and on PostgreSQL where a test server is given.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  TOPIC_ARCHIVED,
  TOPIC_NOT_HERE,
} from "../../packages/protocol/src/topic-calls.ts";
import { askedAlice, press } from "./hub-decision-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { CHANGES, CLOSED, standing } from "./hub-topic-between-fixture.ts";
import { machine } from "./hub-topic-cli-fixture.ts";
import { answer, held, until, watchReads } from "./hub-topic-wait-fixture.ts";
import {
  ENGINES,
  type Lead,
  led,
  openTopicHub,
  send,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";

const WORDS = /shelf|Which way|Left|Right|Neither/;
const HIDDEN = {
  status: 404,
  payload: { code: "not-found", reason: TOPIC_NOT_HERE },
};

/** Alice's topic with one of its two questions answered. */
async function answered(opened: TopicHub) {
  const found = await askedAlice(opened);
  const [one] = found.cards;
  if (!one) throw new Error("no card");
  await answer(opened.hub, found.page, one);
  return found;
}
/** Alice archives the topic on her page, or takes it back. */
async function archive(
  { hub }: TopicHub,
  page: Record<string, string>,
  topicId: string,
  archived = true,
) {
  const { status } = await press(hub, page, "topic.archive", {
    topicId,
    archived,
    idempotencyKey: `archive-${topicId}-${archived}`,
  });
  expect(status).toBe(200);
}
/** Another session of Alice takes the lead. */
const nextLead = (
  { hub }: TopicHub,
  headers: Record<string, string>,
  { topicId, revision }: Lead,
) =>
  send<Lead>(hub, headers, "topic.write", {
    act: "lead",
    topicId,
    revision,
    idempotencyKey: `next-${topicId}`,
  });

describe.each(ENGINES)("on %s", (engine) => {
  test("a wait whose topic closes after it was read tells nothing of it", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const seen = watchReads(opened);
    const told: Record<string, unknown> = {};
    // The person is erased last.
    for (const [name, { close }] of Object.entries(CLOSED)) {
      const { agent, lead } = await answered(opened);
      seen.after = () => close(opened, lead.topicId);
      told[name] = await held(hub, agent, lead, { waitMs: 20_000 });
      // A read that was refused has nothing to keep back.
      expect(seen.after).toBeUndefined();
    }
    expect(told).toEqual(
      Object.fromEntries(Object.keys(CLOSED).map((name) => [name, HIDDEN])),
    );
  }, 60_000);

  test("a wait that is answered at once tells nothing either of what closed after it was read", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const seen = watchReads(opened);
    const now = { waitMs: 0 };
    for (const [name, { change, status }] of Object.entries(CHANGES)) {
      await hub.admin.allowViewer(terms);
      const { agent, token, lead } = await answered(opened);
      seen.after = () => change(opened, token);
      const reply = await held(hub, agent, lead, now);
      expect({ name, status: reply.status }).toEqual({ name, status });
    }
    await hub.admin.allowViewer(terms);
    const led = await answered(opened);
    seen.after = () =>
      nextLead(opened, led.agent, {
        ...led.lead,
        revision: led.lead.revision + 1,
      });
    expect(await held(hub, led.agent, led.lead, now)).toMatchObject({
      status: 409,
      payload: { code: "lease-lost" },
    });
    for (const [name, { close }] of Object.entries(CLOSED)) {
      const { agent, lead } = await answered(opened);
      seen.after = () => close(opened, lead.topicId);
      expect(await held(hub, agent, lead, now), name).toMatchObject(HIDDEN);
    }
  }, 60_000);

  test("a topic that closes while a wait is held ends it like one that is not there", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const seen = watchReads(opened);
    const told: Record<string, unknown> = {};
    for (const [name, { close }] of Object.entries(CLOSED)) {
      const { agent, lead } = await askedAlice(opened);
      const { reads } = seen;
      const waits = held(hub, agent, lead, { waitMs: 1_500 });
      await until(() => seen.reads > reads);
      await close(opened, lead.topicId);
      told[name] = await waits;
    }
    expect(told).toEqual(
      Object.fromEntries(Object.keys(CLOSED).map((name) => [name, HIDDEN])),
    );
  }, 60_000);

  test("a wait whose session ends or loses the lead after the read tells no news", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const seen = watchReads(opened);
    for (const [name, { change, status }] of Object.entries(CHANGES)) {
      await hub.admin.allowViewer(terms);
      const { agent, token, lead } = await answered(opened);
      seen.after = () => change(opened, token);
      const reply = await held(hub, agent, lead, { waitMs: 20_000 });
      expect({ name, status: reply.status }).toEqual({ name, status });
      expect(Object.keys(reply.payload).sort()).toEqual(["code", "reason"]);
    }
    await hub.admin.allowViewer(terms);
    const { agent, lead } = await answered(opened);
    seen.after = () =>
      nextLead(opened, agent, { ...lead, revision: lead.revision + 1 });
    const reply = await held(hub, agent, lead, { waitMs: 20_000 });
    expect(reply).toMatchObject({
      status: 409,
      payload: {
        code: "lease-lost",
        reason: expect.stringContaining("term 2"),
      },
    });
  }, 60_000);

  test("a wait whose topic is archived hears that, held or read a moment before", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const seen = watchReads(opened);
    const archived: unknown = {
      status: 409,
      payload: { code: "attempt-closed", reason: TOPIC_ARCHIVED },
    };
    const news = await answered(opened);
    seen.after = () => archive(opened, news.page, news.lead.topicId);
    const read: unknown = await held(hub, news.agent, news.lead, {
      waitMs: 20_000,
    });
    expect(read).toEqual(archived);

    const { agent, page, lead } = await askedAlice(opened);
    const { reads } = seen;
    const began = performance.now();
    const waits: Promise<unknown> = held(hub, agent, lead, { waitMs: 20_000 });
    await until(() => seen.reads > reads);
    await archive(opened, page, lead.topicId);
    expect(await waits).toEqual(archived);
    // The archiving itself wakes the wait.
    expect(performance.now() - began).toBeLessThan(15_000);
    // Nobody else learns that the topic is there, let alone archived.
    const other: unknown = await held(hub, news.agent, lead, { waitMs: 0 });
    expect(other).toEqual(HIDDEN);
  }, 60_000);

  test("the command ends with archived, and goes on once the topic is taken back", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const seen = watchReads(opened);
    const { token, page, lead, cards } = await askedAlice(opened);
    const { topicId, revision } = lead;
    const { json, run, start } = machine(
      scratch.directory,
      hub.listeners.feed.origin,
      token.token,
    );
    const { lead: name } = await json(
      `topic write lead ${topicId} --revision ${revision}`.split(" "),
    );
    const wait = `topic wait 1 --lead ${name}`.split(" ");
    const { reads } = seen;
    const child = start(wait);
    await until(() => seen.reads > reads, 20_000);
    await archive(opened, page, topicId);
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, 24, "topic wait");
    const archived = { end: "archived", topicId, say: TOPIC_ARCHIVED };
    expect(JSON.parse(stdout)).toEqual(archived);
    // A wait that begins later ends the same way.
    const later = await run(wait, { exit: 24 });
    expect(JSON.parse(later.stdout)).toEqual(archived);

    await archive(opened, page, topicId, false);
    const [one] = cards;
    if (!one) throw new Error("no card");
    await answer(hub, page, one);
    const again = await run(wait);
    expect(JSON.parse(again.stdout)).toMatchObject({
      end: "answered",
      entries: [{ number: 1 }],
    });
  }, 60_000);

  test("a late write is not told who leads a topic that closed meanwhile", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { agent, lead } = await askedAlice(opened);
    expect((await nextLead(opened, agent, lead)).status).toBe(200);
    const storage = hub.hub;
    const write = storage.writeTopicJournal;
    Object.assign(storage, {
      async writeTopicJournal(...asked: Parameters<typeof write>) {
        const refused = await write(...asked);
        await CLOSED["it got another owner"].close(opened, lead.topicId);
        return refused;
      },
    });
    const late = await send(hub, agent, "topic.write", {
      act: "journal",
      ...led(lead),
      text: "Late",
      idempotencyKey: "late",
    });
    expect(late).toEqual(HIDDEN);
  }, 60_000);

  test("a command that waits or takes the lead prints no answer of a topic that closed", async () => {
    using scratch = enrollmentScratch();
    const log = standing();
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: log.wrap,
    });
    const { hub } = opened;
    const origin = hub.listeners.feed.origin;
    for (const [name, { close }] of Object.entries(CLOSED)) {
      const { token, lead } = await answered(opened);
      const { topicId, revision } = lead;
      const { run } = machine(
        join(scratch.directory, topicId),
        origin,
        token.token,
      );
      const reading = log.arm("topic-text");
      const taking = run(
        `topic write lead ${topicId} --revision ${revision + 1}`.split(" "),
      );
      await reading.reached;
      await close(opened, topicId);
      reading.open();
      const { stdout } = await taking;
      expect(stdout, name).toContain("The answers could not be read.");
      expect(stdout).not.toMatch(WORDS);
      const { lead: kept } = JSON.parse(stdout) as { lead: string };
      const late = await run(`topic wait --lead ${kept}`.split(" "), {
        exit: 23,
      });
      expect(late.stdout).not.toMatch(WORDS);
    }
  }, 60_000);
});
