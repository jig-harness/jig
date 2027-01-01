// Scope: `jig task` as an agent's session runs it, against a whole Hub on
// SQLite and on PostgreSQL: the example of its help, a task from the hand-over
// to the word of the person, a wait that ends for it once, and that no command
// says "done" for somebody.
import { describe, expect, test } from "bun:test";
import { PERSON_REQUIRED } from "../../packages/protocol/src/topic-calls.ts";
import { cardsOf } from "./hub-decision-fixture.ts";
import { enrollmentScratch, type Scratch } from "./hub-enrollment-fixture.ts";
import { finish, taskCard, tasksOf } from "./hub-task-fixture.ts";
import { machine } from "./hub-topic-cli-fixture.ts";
import {
  AGENT,
  ENGINES,
  openTopicHub,
  questions,
  tokenOf,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";

const REASON = "The old key still works, so step 1 is not done.";
const plain = (title: string) =>
  JSON.stringify({ title, steps: ["Press New key."] });

/** Alice's session with a topic whose tasks begin at 41, and its commands. */
async function sessionOf({ hub }: TopicHub, scratch: Scratch) {
  const { token, page } = await tokenOf(hub, AGENT);
  const session = machine(scratch.directory, hub.listeners.feed.origin, token);
  const { lead, topicId } = await session.json([
    ..."topic write create --first-task 41 --title".split(" "),
    "Where the shelf goes",
  ]);
  /** One write of the lead, over the topic as it stands now. */
  const write = async (words: readonly string[], input = "", exit = 0) => {
    const { revision } = await session.json([
      "topic",
      "read",
      "resume",
      topicId,
    ]);
    const { stdout, stderr } = await session.run(
      [...words, "--lead", lead, "--revision", String(revision)],
      { input, exit },
    );
    return exit === 0 ? JSON.parse(stdout) : stderr + stdout;
  };
  return { ...session, lead, topicId, page, write };
}

describe.each(ENGINES)("jig task on %s", (engine) => {
  test("the example of the help is a whole task, and its number begins where the topic says", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { run, write, page } = await sessionOf(opened, scratch);
    const { stdout } = await run(["task", "--help"]);
    const example = stdout.slice(
      stdout.indexOf("\n{\n") + 1,
      stdout.indexOf("\n}\n") + 2,
    );
    const receipt = await write(["task", "add", "--file", "-"], example);
    expect(receipt).toMatchObject({ number: 41 });
    const next = await write(["task", "add", "--file", "-"], plain("Second"));
    expect(next).toMatchObject({ number: 42 });
    const { waiting } = await tasksOf(hub, page);
    expect(waiting[0]).toMatchObject({
      number: 41,
      device: "computer",
      stopped: true,
      words: { minutes: 5, place: "The vault, signed in as yourself" },
    });
    expect(waiting[1]?.words).toEqual({
      title: "Second",
      steps: ["Press New key."],
    });
  }, 60_000);

  test("a wait ends for a task once, and a reopened one ends the next", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { run, write, lead, topicId, page } = await sessionOf(
      opened,
      scratch,
    );
    await write(
      ["decision", "ask", "--file", "-"],
      JSON.stringify(questions(1)),
    );
    await write(
      ["task", "add", "--file", "-", "--blocks", "D1"],
      plain("Make the key"),
    );
    const [card] = (await tasksOf(hub, page)).waiting;
    const askId = card?.askId ?? "";
    expect(card?.blocks).toEqual(["D1"]);
    expect((await cardsOf(hub, page)).waiting).toEqual([]);

    await finish(hub, page, askId);
    const wait = ["topic", "wait", "T41", "--lead", lead];
    const first = JSON.parse((await run(wait)).stdout);
    expect(first).toMatchObject({
      end: "answered",
      entries: [{ what: "task-done", number: 41, doneNo: 1 }],
    });
    // A finished task is no answer to a question.
    expect(JSON.stringify(first)).not.toMatch(/Your person answered|option/);
    expect(first).toMatchObject({
      say: expect.stringContaining("Your person says that task T41 is done."),
    });
    expect((await taskCard(hub, page, askId)).done?.received).toBe(true);
    const again = JSON.parse((await run(wait, { exit: 20 })).stdout);
    expect(again.entries).toEqual([]);

    await write(["task", "reopen", "41", "--reason", REASON]);
    expect((await taskCard(hub, page, askId)).done?.reopened).toMatchObject({
      reason: REASON,
    });
    await finish(hub, page, askId);
    expect(JSON.parse((await run(wait)).stdout)).toMatchObject({
      entries: [{ what: "task-done", number: 41, doneNo: 2 }],
    });
    // Both words of the person and the reason stand in the history.
    const history = await run(["topic", "read", "history", topicId]);
    const { entries } = JSON.parse(history.stdout) as {
      entries: { what: string }[];
    };
    const steps = entries.filter(({ what }) => what.startsWith("task-"));
    expect(steps.map(({ what }) => what)).toEqual([
      "task-added",
      "task-done",
      "task-reopened",
      "task-done",
    ]);
    expect(JSON.stringify(steps)).toContain(REASON);
  }, 90_000);

  test("no command says done, a reopening needs a reason, and a secret is refused unsent", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { run, write, page, printed, topicId } = await sessionOf(
      opened,
      scratch,
    );
    await write(["task", "add", "--file", "-"], plain("Make the key"));
    const before = await opened.state();
    for (const verb of ["done", "finish"]) {
      const { stderr } = await run(["task", verb, "41"], { exit: 3 });
      expect(stderr).toContain(PERSON_REQUIRED);
    }
    await run(["task", "complete", "41"], { exit: 2 });
    await write(["task", "reopen", "41"], "", 2);
    const secret = `ghp_${"a1B2".repeat(9)}`;
    await write(
      ["task", "add", "--file", "-"],
      plain(`Paste ${secret} into the vault`),
      2,
    );
    expect(await opened.state()).toEqual(before);
    expect(printed.join("")).not.toContain(secret);
    await write(["task", "revise", "41", "--file", "-"], plain("Make one"));
    expect(
      JSON.parse((await run(["topic", "read", "task", topicId, "41"])).stdout),
    ).toMatchObject({ words: { title: "Make one" } });
    await write(["task", "withdraw", "41"]);
    expect((await tasksOf(hub, page)).waitingInAll).toBe(0);
  }, 60_000);

  test("a Hub from before tasks is named as one, and not as a request that is wrong", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { origin } = opened.hub.listeners.feed;
    // It refuses a form that it does not know, as every Hub does.
    await using older = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const body = await request.text();
        const sent = body ? JSON.parse(body) : undefined;
        const { tasks, view } = sent?.payload ?? {};
        return fetch(new URL(new URL(request.url).pathname, origin), {
          method: request.method,
          headers: request.headers,
          ...(tasks || view === "task"
            ? { body: JSON.stringify({ ...sent, payload: { form: "new" } }) }
            : body
              ? { body }
              : {}),
        });
      },
    });
    const { run, lead, topicId } = await sessionOf(opened, scratch);
    const env = { JIG_HUB_URL: `http://127.0.0.1:${older.port}` };
    for (const words of [
      ["topic", "wait", "T41", "--lead", lead],
      ["topic", "read", "task", topicId, "41"],
    ]) {
      const { stderr } = await run(words, { env, exit: 2 });
      expect(stderr).toContain("This Hub does not know tasks yet.");
    }
    // The Hub that knows them says what is wrong.
    const unknown = ["topic", "wait", "T41", "--lead", lead];
    expect((await run(unknown, { exit: 2 })).stderr).toContain("no task with");
  }, 60_000);
});
