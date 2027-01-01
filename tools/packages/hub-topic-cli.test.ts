// Scope: `jig topic` and `jig decision` as an agent's session runs them,
// against a whole Hub on SQLite and on PostgreSQL. A lead's key is in no
// output, no refusal and no log, and only the machine's account can read it.
import { describe, expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { DecisionCard } from "../../packages/protocol/src/decision-calls.ts";
import {
  answerTo,
  cardOf,
  cardsOf,
  pressAnswer,
} from "./hub-decision-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { machine, type Shown } from "./hub-topic-cli-fixture.ts";
import { answer } from "./hub-topic-wait-fixture.ts";
import {
  NO_CHANGES,
  PERSON_REQUIRED,
  TOPIC_NOT_HERE,
} from "../../packages/protocol/src/topic-calls.ts";
import {
  AGENT,
  ENGINES,
  openTopicHub,
  question,
  questions,
  tokenOf,
} from "./hub-topic-write-fixture.ts";
import { HOUR } from "./hub-viewer-requests.ts";

const keysIn = (home: string) =>
  readdirSync(join(home, "topic-leads")).map(
    (name) =>
      (
        JSON.parse(readFileSync(join(home, "topic-leads", name), "utf8")) as {
          leadKey: string;
        }
      ).leadKey,
  );

describe.each(ENGINES)("the topic commands on %s", (engine) => {
  test("a session keeps its topic and asks, and nothing prints the key of its lead", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { token } = await tokenOf(hub, AGENT);
    const { home, printed, run, json } = machine(
      scratch.directory,
      hub.listeners.feed.origin,
      token,
    );
    const first = await json([
      ..."topic write create --first-decision 7 --title".split(" "),
      "Where the shelf goes",
    ]);
    const { topicId } = first;
    const writes = (lead: string, revision: number) => [
      "--lead",
      lead,
      "--revision",
      String(revision),
      "--file",
      "-",
    ];
    const brief = { nextAct: "Measure", owed: "", running: "", cautions: "" };
    await json(
      ["topic", "write", "brief", ...writes(first.lead, 1)],
      JSON.stringify(brief),
    );
    await json(
      ["topic", "write", "journal", ...writes(first.lead, 2)],
      "Measured the wall.\n",
    );
    const five = JSON.stringify(questions(5));
    const ask = ["decision", "ask", ...writes(first.lead, 3), "--key", "ask-1"];
    const receipt = await json(ask, five);
    expect(receipt).toMatchObject({
      revision: 4,
      asked: [7, 8, 9, 10, 11].map((number) => ({ number })),
    });
    // The same command again is one call.
    expect(await json(ask, five)).toEqual(receipt);

    expect(await json(["topic", "read", "find", "--title", "shelf"])).toEqual(
      expect.objectContaining({
        topics: [expect.objectContaining({ topicId })],
      }),
    );
    const mark = `${"9".repeat(15)}.topic_${"0".repeat(32)}`;
    expect(
      await json(["topic", "read", "find", "--after", mark]),
    ).toMatchObject({ topics: [{ topicId }], more: false });
    expect(await json(["topic", "read", "resume", topicId])).toMatchObject({
      nextAct: "Measure",
      open: 5,
      revision: 4,
    });
    expect(
      await json(["topic", "read", "resume", topicId, "--since", "4"]),
    ).toMatchObject({ say: NO_CHANGES });
    expect(await json(["topic", "read", "brief", topicId])).toMatchObject({
      brief,
    });
    expect(
      await json(["topic", "read", "history", topicId, "--after", "2"]),
    ).toMatchObject({
      entries: [{ text: "Measured the wall." }, { what: "asked" }],
    });
    for (const [index, asked] of questions(5).entries())
      expect(
        await json(["topic", "read", "question", topicId, String(7 + index)]),
      ).toMatchObject({
        words: { wording: { call: { question: asked.wording.call.question } } },
      });

    // The next session takes the lead, and the older name writes no more.
    const next = await json([
      ..."topic write lead --revision 4".split(" "),
      topicId,
    ]);
    expect(next.lead).not.toBe(first.lead);
    const late = await run(
      ["topic", "write", "journal", ...writes(first.lead, 5)],
      { exit: 5, input: "Late" },
    );
    expect(late.stderr).toStartWith("lease-lost: ");
    // Refusals of every kind, each with what the command was given.
    const one = questions(1);
    for (const [words, input, exit, said] of [
      [
        ["topic", "write", "journal", ...writes(next.lead, 4)],
        "Old",
        5,
        "stale-revision: ",
      ],
      [
        ["decision", "ask", ...writes(next.lead, 5), "--key", "ask-1"],
        five,
        5,
        "key-reused: ",
      ],
      [
        ["decision", "ask", ...writes(next.lead, 5)],
        JSON.stringify([...one, question("Q2", { effects: { a: "Only." } })]),
        2,
        "invalid-request: Nothing was written. question 2: ",
      ],
      [
        ["decision", "ask", ...writes(next.lead, 5)],
        "{",
        2,
        "invalid-request: --file is not valid JSON.",
      ],
      [
        ["topic", "read", "brief", `topic_${"0".repeat(32)}`],
        "",
        5,
        `not-found: ${TOPIC_NOT_HERE}`,
      ],
    ] as const)
      expect((await run(words, { exit, input })).stderr).toStartWith(said);
    expect(await opened.rows("ask")).toHaveLength(5);

    // `jig hub call` would print a key and take one on its command line.
    for (const name of ["topic.write", "topic.read", "decision.ask"])
      expect(
        (await run(["hub", "call", name, "--payload", "{}"], { exit: 2 }))
          .stderr,
      ).toContain("commands of their own");

    const keys = keysIn(home);
    expect(new Set(keys).size).toBe(2);
    const log = JSON.stringify(opened.log(), (_name, value: unknown) =>
      value instanceof Uint8Array ? Buffer.from(value).toString() : value,
    );
    const state = JSON.stringify(await opened.state());
    for (const key of keys) {
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(printed.join("\n")).not.toContain(key);
      expect(log).not.toContain(key);
      expect(state).not.toContain(key);
    }
    const kept = join(home, "topic-leads");
    expect(statSync(kept).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(kept))
      expect(statSync(join(kept, name)).mode & 0o777).toBe(0o600);
  }, 60_000);
});

/** The example in the help of a command, from this line to that one. */
function example(help: string, from: RegExp, to: RegExp): string {
  const lines = help.split("\n");
  const first = lines.findIndex((line) => from.test(line));
  const last = lines.findIndex((line, at) => at >= first && to.test(line));
  expect(first).toBeGreaterThan(-1);
  expect(last).toBeGreaterThanOrEqual(first);
  return lines.slice(first, last + 1).join("\n");
}

describe.each(ENGINES)("what a session needs next on %s", (engine) => {
  test("a topic goes on with the next token once the first has ended", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const url = hub.listeners.feed.origin;
    const session = async (asked: Parameters<typeof tokenOf>[1]) =>
      machine(scratch.directory, url, (await tokenOf(hub, asked)).token);
    const first = await session(AGENT);
    const { topicId, lead } = await first.json(
      "topic write create --title Shelf".split(" "),
    );
    const ask = (name: string, revision: number) =>
      `decision ask --lead ${name} --revision ${revision} --file -`.split(" ");
    await first.json(ask(lead, 1), JSON.stringify(questions(5)));
    scratch.advance(HOUR + 1);

    const resume = ["topic", "read", "resume", topicId];
    const { stderr } = await first.run(resume, { exit: 3 });
    expect(stderr).toStartWith("token-revoked: ");
    // The refusal names what the session does next.
    expect(stderr).toContain("Ask your person for a new one");
    expect(stderr).toContain("only if they choose it there");
    // The next token opens it only when the person named it.
    const bare = await session(AGENT);
    expect((await bare.run(resume, { exit: 5 })).stderr).toStartWith(
      `not-found: ${TOPIC_NOT_HERE}`,
    );
    const next = await session({ createTopics: false, topics: [topicId] });
    expect(await next.json(["topic", "read", "find"])).toMatchObject({
      topics: [{ topicId, title: "Shelf" }],
    });
    expect(await next.json(resume)).toMatchObject({ open: 5, revision: 2 });
    const taken = await next.json([
      ..."topic write lead --revision 2".split(" "),
      topicId,
    ]);
    expect(
      await next.json(
        ask(taken.lead, taken.revision),
        JSON.stringify(questions(1, 6)),
      ),
    ).toMatchObject({ asked: [{ number: 6 }] });
  }, 60_000);

  test("the examples in the help run as they stand", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { token } = await tokenOf(hub, AGENT);
    const { run, json } = machine(
      scratch.directory,
      hub.listeners.feed.origin,
      token,
    );
    const topicHelp = (await run(["topic", "--help"])).stdout;
    const line = example(topicHelp, /^ {2}echo '/, /--file -$/);
    // The shell reads it as a person's would, and `jig` is this program.
    const shell = Bun.spawn(
      ["bash", "-c", `jig() { cat; printf '%s\\0' "$@"; }\n${line}`],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      shell.exited,
      new Response(shell.stdout).text(),
      new Response(shell.stderr).text(),
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, 0, "the example");
    const cut = stdout.indexOf("\n") + 1;
    const words = stdout.slice(cut).split("\0").slice(0, -1);
    const { topicId, lead } = await json(words, stdout.slice(0, cut));
    expect(await json(["topic", "read", "brief", topicId])).toMatchObject({
      title: "Where the shelf goes",
      brief: { nextAct: "Measure the wall" },
    });

    const help = (await run(["decision", "--help"])).stdout;
    const list = example(help, /^\[$/, /^\]$/);
    expect(
      await json(
        `decision ask --lead ${lead} --revision 1 --file -`.split(" "),
        list,
      ),
    ).toMatchObject({ asked: [{ number: 1, policy: "ordinary" }] });
    expect(
      await json(["topic", "read", "question", topicId, "1"]),
    ).toMatchObject({
      words: {
        wording: { call: { question: "On which wall does the shelf go?" } },
      },
    });
  }, 60_000);
});

test.each(ENGINES)(
  "a session reports what its person said in the chat on %s",
  async (engine) => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { token, page } = await tokenOf(hub, AGENT);
    const { json, run, printed } = machine(
      scratch.directory,
      hub.listeners.feed.origin,
      token,
    );
    const { lead } = await json(
      "topic write create --title Shelf --first-decision 3".split(" "),
    );
    await json(
      `decision ask --lead ${lead} --revision 1 --file -`.split(" "),
      JSON.stringify([...questions(2), question("Q3", { act: "Merge" })]),
    );
    const report = (revision: number) =>
      `topic write report --lead ${lead} --revision ${revision} --file -`.split(
        " ",
      );
    const about = (number: number) => ({ number, version: 1, option: "b" });
    // The help names questions 3 and 4, so its own report runs as it stands.
    const help = (await run(["topic", "--help"])).stdout;
    const whole = example(help, /^ {2}\{"quote"/, /\}\]\}$/);
    expect(await json(report(2), whole)).toMatchObject({
      revision: 4,
      reported: [{ number: 3 }, { number: 4 }],
      left: [],
    });
    const { settled } = await cardsOf(hub, page);
    expect(
      settled.map(({ number, answer }) => [number, answer?.option]).sort(),
    ).toEqual([
      [3, "o2"],
      [4, "o1"],
    ]);
    const quote = "Merge it, says Zebulon.";
    for (const [answers, exit, code] of [
      [[about(5)], 6, "effect-forbidden"],
      [[about(3)], 6, "already-consumed"],
      [[about(9)], 2, "invalid-request"],
    ] as const) {
      const { stderr, stdout } = await run(report(4), {
        exit,
        input: JSON.stringify({ quote, answers }),
      });
      expect(stdout).toBe("");
      expect(stderr).toStartWith(`${code}: `);
      // Nothing was written, so the session has no request to send again.
      expect(stderr).not.toContain("is not known");
    }
    expect(printed.join("")).not.toContain("Zebulon");
  },
  60_000,
);

test.each(ENGINES)(
  "reading answers with --after leaves both answers unread on %s",
  async (engine) => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { token, page } = await tokenOf(hub, AGENT);
    const { json } = machine(
      scratch.directory,
      hub.listeners.feed.origin,
      token,
    );
    const { topicId, lead } = await json([
      "topic",
      "write",
      "create",
      "--title",
      "Where the shelf goes",
    ]);
    await json(
      `decision ask --lead ${lead} --revision 1 --file -`.split(" "),
      JSON.stringify(questions(2)),
    );
    const { waiting } = await cardsOf(hub, page);
    const [first, second] = waiting as [DecisionCard, DecisionCard];
    const resume = ["topic", "read", "resume", topicId];
    const answers = ["topic", "read", "answers", "--lead", lead];

    await pressAnswer(hub, page, answerTo(first));
    const last = await json(resume);
    expect(last).toMatchObject({ revision: 3, unread: 1 });
    await pressAnswer(hub, page, answerTo(second));
    expect(
      await json([...answers, "--after", String(last.revision)]),
    ).toMatchObject({
      entries: [{ what: "answered", number: 2 }],
    });
    expect((await cardOf(hub, page, first.askId)).answer?.received).toBe(false);
    expect((await cardOf(hub, page, second.askId)).answer?.received).toBe(
      false,
    );
    expect(await json(resume)).toMatchObject({ unread: 2 });
    expect(await json(answers)).toMatchObject({
      entries: [
        { what: "answered", number: 1 },
        { what: "answered", number: 2 },
      ],
    });
    expect((await cardOf(hub, page, first.askId)).answer?.received).toBe(true);
    expect((await cardOf(hub, page, second.askId)).answer?.received).toBe(true);
    expect(await json(resume)).toMatchObject({ unread: 0 });
  },
  60_000,
);

test("a session reads the answers once, and says that it has them only once they are printed", async () => {
  using scratch = enrollmentScratch();
  await using opened = await openTopicHub("SQLite", scratch);
  const { hub } = opened;
  const { token, page } = await tokenOf(hub, AGENT);
  const { run, json } = machine(
    scratch.directory,
    hub.listeners.feed.origin,
    token,
  );
  const { topicId, lead } = await json([
    ..."topic write create --title".split(" "),
    "Where the shelf goes",
  ]);
  const ask = `decision ask --lead ${lead} --revision 1 --file -`.split(" ");
  await json(ask, JSON.stringify(questions(2)));
  const answers = ["topic", "read", "answers", "--lead", lead];
  expect(await json(answers)).toMatchObject({ entries: [] });
  const { waiting } = await cardsOf(hub, page);
  const [first, second] = waiting as [DecisionCard, DecisionCard];
  await pressAnswer(hub, page, answerTo(first));
  expect(await json(["topic", "read", "resume", topicId])).toMatchObject({
    unread: 1,
  });
  const one = { what: "answered", number: 1, option: "b", name: "Right" };
  expect(await json(answers)).toMatchObject({ entries: [one], more: false });
  expect((await cardOf(hub, page, first.askId)).answer?.received).toBe(true);
  expect(await json(answers)).toMatchObject({ entries: [] });
  expect(await json([...answers, "--after", "0"])).toMatchObject({
    entries: [one],
  });

  // Another session took the lead and got the answer with it. What comes after
  // that is shown here too, and does not count as received.
  await pressAnswer(hub, page, answerTo(second));
  await json(["topic", "write", "lead", topicId, "--revision", "4"]);
  const read = await cardOf(hub, page, second.askId);
  expect(read.answer?.received).toBe(true);
  await answer(hub, page, read, "o2");
  const { stdout, stderr } = await run(answers, { exit: 5 });
  expect(JSON.parse(stdout)).toMatchObject({ entries: [{ number: 2 }] });
  expect(stderr).toStartWith("lease-lost: ");
  expect((await cardOf(hub, page, second.askId)).answer?.received).toBe(false);
}, 60_000);

test("a person's own acts are refused before the Hub is asked", async () => {
  using scratch = enrollmentScratch();
  // No Hub listens there, so an answer comes from the command alone.
  const { run } = machine(scratch.directory, "http://127.0.0.1:9", "none");
  for (const words of [
    "topic share topic_1",
    "topic write share topic_1",
    "topic done topic_1",
    "topic archive topic_1",
    "decision answer 7 a",
    "decision authorize 7",
  ])
    expect(await run(words.split(" "), { exit: 3 })).toEqual({
      stdout: "",
      stderr: `outside-scope: ${PERSON_REQUIRED}\n`,
    });
  for (const family of ["topic", "decision"]) {
    const { stdout } = await run([family, "--help"]);
    expect(stdout).toStartWith(`Usage: jig ${family} `);
    expect(stdout).not.toMatch(/\bshare\b|\barchive\b|answer <|authorize/);
  }
});

test("a wrong command line, file or lead sends nothing and quotes nothing", async () => {
  using scratch = enrollmentScratch();
  let asked = 0;
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      asked += 1;
      return new Response(null, { status: 500 });
    },
  });
  const { home, run } = machine(scratch.directory, server.url.origin, "none");
  const kept = join(home, "topic-leads");
  mkdirSync(kept, { recursive: true, mode: 0o700 });
  const leadKey = "k".repeat(43);
  const lead = (name: string, text: string, mode: number) => {
    writeFileSync(join(kept, `${name}.json`), text);
    chmodSync(join(kept, `${name}.json`), mode);
    return name;
  };
  const whole = JSON.stringify({
    instanceId: "test-hub",
    topicId: `topic_${"0".repeat(32)}`,
    term: 1,
    leadKey,
  });
  const open = lead("lead-0000000000000001", whole, 0o644);
  const damaged = lead("lead-0000000000000002", '{"leadKey":"secret', 0o600);
  const good = lead("lead-0000000000000003", whole, 0o600);
  const write = (name: string, file = "-") =>
    `topic write journal --revision 1 --lead ${name} --file ${file}`;
  for (const [line, input] of [
    ["topic read find --limit 3", ""],
    ["topic read find --after 3", ""],
    ["topic read resume", ""],
    ["topic read resume topic_1", ""],
    [`topic read question topic_${"0".repeat(32)} seven`, ""],
    ["topic read find --title a --title b", ""],
    ["topic write create", ""],
    [write("../lead-0000000000000003"), "secret"],
    [write("lead-00000000000000ff"), "secret"],
    [write(open), "secret"],
    [write(damaged), "secret"],
    [write(good, join(scratch.directory, "absent")), ""],
    [write(good), ""],
    [write(good), `secret${"x".repeat(4_000)}`],
    [write(good).replace("topic write journal", "decision ask"), '["secret"]'],
  ] as const) {
    const { stdout, stderr } = await run(line.split(" "), { exit: 2, input });
    expect(stdout).toBe("");
    expect(stderr).toStartWith("invalid-request: ");
    expect(stderr).not.toContain("secret");
    expect(stderr).not.toContain(leadKey);
  }
  // A refusal names the part that is missing or wrong.
  const brief = { nextAct: "Go on", owed: "", running: "", cautions: "" };
  const { owed: _owed, ...without } = brief;
  for (const [value, place] of [
    [without, "brief.owed"],
    [{ ...brief, cautions: 7 }, "brief.cautions"],
  ] as const)
    for (const line of [
      "topic write create --title a --file -",
      write(good).replace("journal", "brief"),
    ])
      expect(
        (
          await run(line.split(" "), {
            exit: 2,
            input: JSON.stringify(value),
          })
        ).stderr,
      ).toContain(`The value at ${place} is missing`);
  expect(asked).toBe(0);
});

test("a lost reply names the key to send again, and a lead goes to no other Hub", async () => {
  using scratch = enrollmentScratch();
  const leadKey = "k".repeat(43);
  const calls: string[] = [];
  let instanceId = "test-hub";
  let written = 0;
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const text = await request.text();
      const { id } = JSON.parse(text) as { id: string };
      if (new URL(request.url).pathname === "/feed/hello")
        return Response.json({
          kind: "viewer.hello",
          v: 1,
          id: "one",
          replyTo: id,
          payload: {
            instanceId,
            principalId: "viewer-1",
            principalKind: "human",
            fleetScope: "none",
            capabilities: ["work.read"],
            grantRevision: 1,
            grantExpiresAtMs: Date.now() + 60_000,
            scopeDigest: `sha256:${"a".repeat(64)}`,
            serverTimeMs: Date.now(),
          },
        });
      calls.push(text);
      written += 1;
      // The first reply is lost on its way.
      if (written === 1) return new Response(leadKey, { status: 502 });
      return Response.json({
        kind: "topic.write",
        v: 1,
        id: "two",
        replyTo: id,
        payload: {
          topicId: `topic_${"0".repeat(32)}`,
          revision: 1,
          term: 1,
          leadKey,
        },
      });
    },
  });
  const { home, run } = machine(scratch.directory, server.url.origin, "none");
  const create = ["topic", "write", "create", "--title", "One"];
  const lost = await run(create, { exit: 6 });
  const key = /--key (\S+), and it is written once/.exec(lost.stderr)?.[1];
  expect(key).toBeDefined();
  expect(lost.stderr).not.toContain(leadKey);
  const again = await run([...create, "--key", key ?? ""]);
  const [one, two] = calls.map(
    (text) => (JSON.parse(text) as { payload: object }).payload,
  );
  expect(two).toEqual(one ?? {});
  expect(again.stdout).not.toContain(leadKey);
  // What a machine that stopped in the middle left behind goes at the next
  // write, and what another session writes now stays.
  const kept = join(home, "topic-leads");
  const old = Date.now() / 1000 - 3_600;
  for (const name of [".jig-write-left", ".jig-write-now"]) {
    mkdirSync(join(kept, name));
    writeFileSync(join(kept, name, "file"), leadKey);
  }
  utimesSync(join(kept, ".jig-write-left"), old, old);
  await run([...create, "--key", key ?? ""]);
  expect(
    readdirSync(kept).filter((name) => name.startsWith(".jig-write-")),
  ).toEqual([".jig-write-now"]);

  const { lead } = JSON.parse(again.stdout) as Shown;
  instanceId = "other-hub";
  const other = await run(
    ["topic", "write", "journal", "--revision", "1", "--lead", lead].concat(
      "--file",
      "-",
    ),
    { exit: 3, input: "One" },
  );
  expect(other.stderr).toStartWith("instance-mismatch: ");
  expect(calls).toHaveLength(3);
});
