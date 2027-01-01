// Scope: `jig topic wait` as an agent's session leaves it behind: a process
// against a whole Hub, on SQLite and on PostgreSQL. What it prints and how it
// exits, and that an answer counts as read only once it was printed.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { DecisionCard } from "../../packages/protocol/src/decision-calls.ts";
import { cardOf, cardsOf, press, wordsTo } from "./hub-decision-fixture.ts";
import { enrollmentScratch, type Scratch } from "./hub-enrollment-fixture.ts";
import { machine, type Shown, shownIn } from "./hub-topic-cli-fixture.ts";
import { answer, QUIET, until, watchReads } from "./hub-topic-wait-fixture.ts";
import {
  AGENT,
  ENGINES,
  openTopicHub,
  questions,
  tokenOf,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";
import { HOUR, revokeOf, tokens } from "./hub-viewer-requests.ts";

/** A way to the Hub that stops one kind of call, before or after the Hub saw
 * it, until the test lets it go. */
function gateway(origin: string) {
  let armed:
    | { body: string; when: "before" | "after"; released: Promise<void> }
    | undefined;
  const stopped = { here: false };
  const refused = { body: "", times: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request) {
      const body = await request.text();
      const mine = armed && body.includes(armed.body) ? armed : undefined;
      if (body.includes(refused.body) && refused.times > 0) {
        refused.times -= 1;
        return new Response(null, { status: 502 });
      }
      const halt = async (when: "before" | "after") => {
        if (mine?.when !== when) return;
        stopped.here = true;
        await mine.released;
      };
      await halt("before");
      const { pathname } = new URL(request.url);
      const reply = await fetch(`${origin}${pathname}`, {
        method: request.method,
        headers: request.headers,
        body,
      });
      const text = await reply.text();
      await halt("after");
      return new Response(text, reply);
    },
  });
  return {
    origin: server.url.origin,
    stopped,
    arm(body: string, when: "before" | "after") {
      const { promise, resolve } = Promise.withResolvers<void>();
      armed = { body, when, released: promise };
      stopped.here = false;
      return resolve;
    },
    /** Refuses that many of the calls, and then lets them all through. */
    refuse(body: string, times: number) {
      Object.assign(refused, { body, times });
      return () => refused.times === 0;
    },
    open() {
      armed = undefined;
    },
    [Symbol.asyncDispose]: () => server.stop(true),
  };
}

/** Alice's session with a topic and two questions, asked with the command. */
async function sessionOf(opened: TopicHub, scratch: Scratch, url?: string) {
  const { hub } = opened;
  const { token, page, tokenId } = await tokenOf(hub, AGENT);
  const session = machine(
    scratch.directory,
    url ?? hub.listeners.feed.origin,
    token,
  );
  const { lead, topicId } = await session.json([
    ..."topic write create --title".split(" "),
    "Where the shelf goes",
  ]);
  await session.json(
    `decision ask --revision 1 --file - --lead ${lead}`.split(" "),
    JSON.stringify(questions(2)),
  );
  const { waiting } = await cardsOf(hub, page);
  const cards = waiting.toSorted((one, two) => one.number - two.number);
  const [one, two] = cards;
  if (!one || !two) throw new Error("no cards");
  return { ...session, lead, topicId, page, token, tokenId, one, two };
}
const words = (line: string) => line.split(" ");
const received = async (
  { hub }: TopicHub,
  page: Record<string, string>,
  { askId }: DecisionCard,
) => (await cardOf(hub, page, askId)).answer?.received;

describe.each(ENGINES)("jig topic wait on %s", (engine) => {
  test("it prints the answers, says that they arrived, and exits by its end", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const session = await sessionOf(opened, scratch);
    const { run, json, lead, topicId, page, one, two } = session;
    await answer(hub, page, one);
    scratch.advance(QUIET);
    const { stdout, stderr } = await run(words(`topic wait --lead ${lead}`));
    const first = shownIn(stdout);
    expect(first).toMatchObject({
      end: "answered",
      topicId,
      revision: 3,
      entries: [{ number: 1, option: "b", name: "Right" }],
      open: [2],
    });
    expect(stderr).toMatch(/^Waiting for your person's answers, until \S+Z at/);
    expect(await received(opened, page, one)).toBe(true);
    expect(
      await json(words(`topic read answers --lead ${lead}`)),
    ).toMatchObject({ entries: [] });

    await answer(hub, page, two);
    const both = await run(words(`topic wait 1 2 --lead ${lead}`));
    expect(JSON.parse(both.stdout)).toMatchObject({
      end: "answered",
      entries: [{ number: 2 }],
    });
    // Asked again, the same session has nothing new.
    const again = await run(words(`topic wait 2 --lead ${lead}`), { exit: 20 });
    expect(JSON.parse(again.stdout)).toMatchObject({ entries: [], open: [] });
    const [file = ""] = readdirSync(join(session.home, "topic-leads"));
    const { leadKey } = JSON.parse(
      readFileSync(join(session.home, "topic-leads", file), "utf8"),
    ) as { leadKey: string };
    expect(session.printed.join("")).not.toContain(leadKey);
  }, 60_000);

  test("what came after the Hub's check is not called quiet, and a later choice makes the write stale", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    await using way = gateway(hub.listeners.feed.origin);
    const { run, json, lead, topicId, page, one, two } = await sessionOf(
      opened,
      scratch,
      way.origin,
    );
    const message = wordsTo(one);
    const { text: _text, ...about } = message;
    const tell = async (payload: object) =>
      expect(await press(hub, page, "decision.tell", payload)).toMatchObject({
        status: 200,
      });
    await tell(message);
    scratch.advance(QUIET);
    // The request comes when the Hub has read that it was quiet.
    watchReads(opened).after = () =>
      tell({ ...about, act: "explain", idempotencyKey: "explain-late" });
    const release = way.arm('"view":"answers"', "after");
    const waiting = run(words(`topic wait 1 --lead ${lead}`));
    try {
      await until(() => way.stopped.here, 20_000);
      await answer(hub, page, two);
    } finally {
      way.open();
      release();
    }
    const { stdout } = await waiting;
    const shown: unknown = JSON.parse(stdout);
    expect(shown).toEqual({
      end: "answered",
      say: expect.stringMatching(
        /^Your person sent a message in their own words and asks for an explanation\. When the Hub checked, before these entries were read, nothing new had come for three minutes/,
      ),
      topicId,
      revision: 4,
      entries: [
        expect.objectContaining({ what: "own-words", number: 1 }),
        expect.objectContaining({ what: "explain", number: 1 }),
      ],
      more: false,
      open: [1],
      openTasks: [],
    });
    const journal = (revision: number) =>
      words(
        `topic write journal --lead ${lead} --revision ${revision} --file -`,
      );
    const reply = shown as { revision: number; say: string };
    const input = "Question 1 needs an explanation.";
    const stale = await run(journal(reply.revision), { input, exit: 5 });
    expect(stale.stderr).toStartWith("stale-revision:");
    expect(reply.say).toContain("is stale, read the topic again.");
    const { revision } = await json(words(`topic read resume ${topicId}`));
    await run(journal(Number(revision)), { input });
  }, 60_000);

  test("the time limit, a signal, a lost lead and an ended token each have their exit code", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const session = await sessionOf(opened, scratch);
    const { start, run, json, lead, topicId, page, tokenId } = session;
    const seen = watchReads(opened);
    /** Leaves a wait behind, acts once the Hub holds it, and reads its end. */
    const during = async (
      name: string,
      exit: number,
      act: (child: ReturnType<typeof start>) => unknown,
    ) => {
      const { reads } = seen;
      const child = start(words(`topic wait --lead ${name}`));
      await until(() => seen.reads > reads, 20_000);
      const acted = await act(child);
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expectSpawnExit({ exitCode, stdout, stderr }, exit, "topic wait");
      return { shown: shownIn(stdout), acted };
    };
    for (const [signal, exit] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      const { shown } = await during(lead, exit, (child) => child.kill(signal));
      expect(shown).toMatchObject({ end: "cancelled", topicId });
    }
    const { shown: lost, acted } = await during(lead, 22, () =>
      json(words(`topic write lead ${topicId} --revision 2`)),
    );
    expect(lost).toMatchObject({ end: "lead-lost" });
    expect(lost).toMatchObject({ say: expect.stringContaining("as term 2") });
    const { shown: closed } = await during((acted as Shown).lead, 23, () =>
      tokens(hub, page, "revoke", revokeOf(tokenId)),
    );
    expect(Object.keys(closed)).toEqual(["end", "say"]);
    // A wait that never began is refused as every other command is.
    const refused = await run(words(`topic wait --lead ${lead}`), { exit: 3 });
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toStartWith("token-revoked: ");

    const last = await sessionOf(opened, scratch);
    scratch.advance(HOUR - 31_000);
    const { stdout } = await last.run(words(`topic wait --lead ${last.lead}`), {
      exit: 21,
    });
    expect(JSON.parse(stdout)).toMatchObject({
      say: expect.stringContaining("token is about to end"),
      end: "time-limit",
      entries: [],
      open: [1, 2],
    });
  }, 60_000);

  test.each(["another wait", "a new lead"] as const)(
    "a wait rechecks the Hub after %s receives its answer",
    async (receiver) => {
      using scratch = enrollmentScratch();
      await using opened = await openTopicHub(engine, scratch);
      const { hub } = opened;
      const origin = hub.listeners.feed.origin;
      await using way = gateway(origin);
      const { run, lead, topicId, page, token, one } = await sessionOf(
        opened,
        scratch,
        way.origin,
      );
      await answer(hub, page, one);

      const release = way.arm('"view":"answers"', "before");
      const wait = words(`topic wait 1 --lead ${lead}`);
      const sameLead = receiver === "another wait";
      const pending = run(wait, { exit: sameLead ? 20 : 22 });
      try {
        await until(() => way.stopped.here, 20_000);
        // The first wait sees the answer in its wait reply. A second command
        // reads and confirms it before the first wait's answer read reaches the Hub.
        const other = machine(
          sameLead ? scratch.directory : join(scratch.directory, "next"),
          origin,
          token,
        );
        const entries = [{ what: "answered", number: 1 }];
        if (sameLead) {
          expect(await other.json(wait)).toMatchObject({
            end: "answered",
            entries,
          });
        } else {
          const next = await other.json(
            words(`topic write lead ${topicId} --revision 3`),
          );
          expect(next).toMatchObject({ term: 2, answers: { entries } });
        }
        expect(await received(opened, page, one)).toBe(true);
      } finally {
        way.open();
        release();
      }

      const { stdout } = await pending;
      const shown = shownIn(stdout);
      expect(shown).toMatchObject(
        sameLead
          ? { end: "questions-ended", entries: [], open: [] }
          : { end: "lead-lost", say: expect.stringContaining("as term 2") },
      );
    },
    60_000,
  );

  test("a new session gets every unread answer with the lead, and the old one is refused", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const session = await sessionOf(opened, scratch);
    const { run, json, lead, topicId, page, one, two } = session;
    // The first session has ended. Its person answers, and changes one answer.
    await answer(hub, page, one);
    await answer(hub, page, await cardOf(hub, page, one.askId), "o2");
    await answer(hub, page, two);
    const resumed = await json(words(`topic read resume ${topicId}`));
    expect(resumed).toMatchObject({ unread: 3, revision: 5 });
    const next = await json(
      words(`topic write lead ${topicId} --revision ${resumed.revision}`),
    );
    expect(next).toMatchObject({
      term: 2,
      revision: 6,
      answers: {
        entries: [
          { number: 1, option: "b", changes: null },
          { number: 1, option: "a", changes: 1 },
          { number: 2, option: "b" },
        ],
        more: false,
      },
    });
    expect(await received(opened, page, two)).toBe(true);
    expect(
      await json(words(`topic read answers --lead ${next.lead}`)),
    ).toMatchObject({ entries: [] });
    const late = await run(
      words(`topic write journal --revision 6 --file - --lead ${lead}`),
      { exit: 5, input: "Late" },
    );
    expect(late.stderr).toContain("as term 2. Nothing was written.");
    // The third session finds nothing unread, and its reply says nothing of it.
    const third = await json(words(`topic write lead ${topicId} --revision 6`));
    expect(Object.keys(third).toSorted()).toEqual([
      "lead",
      "revision",
      "term",
      "topicId",
    ]);
  }, 60_000);

  test("a named question that ended alone leaves the answer to another one unread", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const session = await sessionOf(opened, scratch);
    const { run, json, lead, topicId, page, two } = session;
    await answer(hub, page, two);
    await opened.changeNow(
      `UPDATE ask SET state='withdrawn',closed_ms=5 WHERE number=1 AND topic_id='${topicId}'`,
    );
    const { stdout } = await run(words(`topic wait 1 --lead ${lead}`), {
      exit: 20,
    });
    // Whoever goes by the exit code alone has lost nothing.
    expect(JSON.parse(stdout)).toMatchObject({
      end: "questions-ended",
      say: expect.stringContaining("jig topic read answers"),
      entries: [],
      more: true,
    });
    expect(await received(opened, page, two)).toBe(false);
    expect(
      await json(words(`topic read answers --lead ${lead}`)),
    ).toMatchObject({ entries: [{ number: 2 }] });
  }, 60_000);

  test("a new session gets a hundred answers with the lead, and how to read the rest", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { json, topicId, page, one } = await sessionOf(opened, scratch);
    const say = async (times: number) => {
      for (let time = 0; time < times; time++) {
        const said = await press(hub, page, "decision.tell", wordsTo(one));
        expect(said.status).toBe(200);
      }
    };
    interface Given {
      readonly say?: string;
      readonly answers: { entries: object[]; through: number; more: boolean };
    }
    const taken = async (revision: number) =>
      (await json(
        words(`topic write lead ${topicId} --revision ${revision}`),
      )) as unknown as Given;
    await say(21);
    const first = await taken(23);
    expect(first.answers.entries).toHaveLength(21);
    expect(first.answers.more).toBe(false);
    expect(first).not.toHaveProperty("say");

    await say(101);
    const next = await taken(125);
    expect(next.answers.entries).toHaveLength(100);
    expect(next.answers.more).toBe(true);
    const [, command = ""] =
      /: jig (topic read .*)$/.exec(next.say ?? "") ?? [];
    expect(await json(words(command))).toMatchObject({
      entries: [{ revision: 125 }],
      more: false,
    });
  }, 60_000);

  test("a new session killed before it said what it got leaves the answer to the next one", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    await using way = gateway(hub.listeners.feed.origin);
    const session = await sessionOf(opened, scratch, way.origin);
    const { start, json, topicId, page, one } = session;
    await answer(hub, page, one);
    way.arm('"act":"heard"', "before");
    const child = start(words(`topic write lead ${topicId} --revision 3`));
    await until(() => way.stopped.here, 20_000);
    child.kill("SIGKILL");
    await child.exited;
    const stdout = await new Response(child.stdout).text();
    expect(shownIn(stdout)).toMatchObject({
      term: 2,
      answers: { entries: [{ number: 1 }] },
    });
    way.open();
    expect(await received(opened, page, one)).toBe(false);
    expect(
      await json(words(`topic write lead ${topicId} --revision 4`)),
    ).toMatchObject({ term: 3, answers: { entries: [{ number: 1 }] } });
    expect(await received(opened, page, one)).toBe(true);
  }, 60_000);

  test("killed before it printed or before it said so, the answer is still unread", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    await using way = gateway(hub.listeners.feed.origin);
    const session = await sessionOf(opened, scratch, way.origin);
    const { start, run, lead, page, one } = session;
    await answer(hub, page, one);
    scratch.advance(QUIET);
    const wait = words(`topic wait --lead ${lead}`);
    for (const [body, when, printed] of [
      // The Hub has sent the answers, and the command has not printed them.
      ['"view":"answers"', "after", false],
      // They are printed, and the Hub has not heard of it.
      ['"act":"heard"', "before", true],
    ] as const) {
      way.arm(body, when);
      const child = start(wait);
      await until(() => way.stopped.here, 20_000);
      child.kill("SIGKILL");
      await child.exited;
      const stdout = await new Response(child.stdout).text();
      expect(stdout.includes('"entries":[{')).toBe(printed);
      way.open();
      expect(await received(opened, page, one)).toBe(false);
    }
    // Nobody reads what it prints: that is no receipt either.
    const closed = start(wait);
    await closed.stdout.cancel();
    const [exitCode, stderr] = await Promise.all([
      closed.exited,
      new Response(closed.stderr).text(),
    ]);
    expectSpawnExitNot({ exitCode, stdout: null, stderr }, 0, "nobody reads");
    expect(await received(opened, page, one)).toBe(false);

    // A Hub that is away for a moment then still hears it.
    const drained = way.refuse('"act":"heard"', 2);
    const { stdout } = await run(wait);
    expect(drained()).toBe(true);
    expect(JSON.parse(stdout)).toMatchObject({ entries: [{ number: 1 }] });
    expect(await received(opened, page, one)).toBe(true);
  }, 60_000);
});

test("a wrong wait asks no Hub, and one that finds none says that nothing waits", async () => {
  using scratch = enrollmentScratch();
  const { run } = machine(scratch.directory, "http://127.0.0.1:9", "none");
  for (const line of [
    "topic wait",
    "topic wait 0 --lead lead-0000000000000001",
    "topic wait seven --lead lead-0000000000000001",
    "topic wait 1.5 --lead lead-0000000000000001",
    "topic wait --lead lead-0000000000000001 --for 0",
    "topic wait --lead lead-0000000000000001 --for 1441",
    "topic wait --lead lead-0000000000000001 --file -",
    "topic wait --lead lead-0000000000000001",
  ]) {
    const { stdout, stderr } = await run(words(line), { exit: 2 });
    expect(stdout).toBe("");
    expect(stderr).toStartWith("invalid-request: ");
  }
  const { stdout } = await run(["topic", "--help"]);
  for (const exit of ["20", "21", "22", "23", "130", "143"])
    expect(stdout).toContain(exit);
}, 60_000);
