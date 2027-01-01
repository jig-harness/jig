// Scope: when `jig topic wait` asks again and what it says at its end, against
// a Hub that a test plays. The tests in tools/packages run it with a real one.
import { expect, test } from "bun:test";
import type { TopicWaited } from "@jig/protocol/topic-calls";
import type { HubClient } from "../hub/client.ts";
import { now } from "../time.ts";
import { waitForAnswers, type WaitOptions } from "../topic/wait.ts";

const topicId = `topic_${"0".repeat(32)}`;
const held = { topicId, term: 1, leadKey: "k".repeat(43) };

/** Runs a wait whose Hub gives these states in turn, the last one for good. */
async function waitWith(
  states: readonly Partial<TopicWaited>[],
  options: WaitOptions,
  read: object = { entries: [], through: 3, more: false },
  helloMs = 0,
) {
  const asks: number[] = [];
  const client = {
    async hello() {
      await Bun.sleep(helloMs);
      return { ok: true, expiresAt: performance.now() + 3_600_000 };
    },
    async call(route: string) {
      if (route === "topic.read") return { ok: true, reply: { payload: read } };
      const state = states[Math.min(asks.length, states.length - 1)];
      asks.push(performance.now());
      return {
        ok: true,
        reply: {
          payload: {
            topicId,
            revision: 3,
            newest: 0,
            newestAtMs: null,
            unread: 0,
            open: [1],
            serverTimeMs: now(),
            againMs: 0,
            ...state,
          },
        },
      };
    },
  };
  const outcome = await waitForAnswers(held, options, {
    connect: () => client as unknown as HubClient,
    cancelled: new AbortController().signal,
  });
  return { shown: outcome?.shown, through: outcome?.through, asks };
}

test("a wait that the Hub does not hold asks again only after the time it names", async () => {
  const { shown, asks } = await waitWith(
    [{ againMs: 400 }, { againMs: 400 }, { open: [] }],
    { forMs: 20_000 },
  );
  expect(shown).toMatchObject({ end: "questions-ended" });
  expect(asks).toHaveLength(3);
  expect((asks[2] ?? 0) - (asks[0] ?? 0)).toBeGreaterThan(750);
});

test("what it says to do follows from what the person did", async () => {
  const one = { revision: 3, atMs: 1, term: 1, number: 1 };
  const answered = { ...one, what: "answered", answerNo: 1, changes: null };
  const said = async (entries: readonly object[], more = false) =>
    JSON.stringify(
      (
        await waitWith(
          [{ newest: 3, newestAtMs: now() - 200_000, unread: 1 }],
          {},
          { entries, through: 3, more },
        )
      ).shown,
    );
  const plain = await said([answered]);
  expect(plain).toContain("write to the journal");
  expect(plain).not.toMatch(/takes its place|Explain question|There are more/);
  expect(await said([answered, { ...answered, changes: 1 }])).toContain(
    "takes its place",
  );
  expect(await said([{ ...one, number: 2, what: "explain" }])).toContain(
    "Explain question 2 where you talk with your person.",
  );
  // It hands on a hundred at most, in five reads.
  expect(await said([answered], true)).toContain("run jig topic read answers");
});

const CHECKED = "When the Hub checked, before these entries were read,";
const QUIET = `${CHECKED} nothing new had come for three minutes on what you waited for. Act`;
const choice = { what: "answered", number: 1 };
const message = { what: "own-words", number: 1 };
const request = { what: "explain", number: 2 };
const done = { what: "task-done", number: 2 };

test.each([
  {
    name: "a choice",
    entries: [choice],
    start: `Your person answered question 1. ${QUIET}`,
  },
  {
    name: "several choices",
    entries: [choice, { ...choice, number: 2 }, choice],
    start: `Your person answered question 1 and question 2. ${QUIET}`,
  },
  {
    name: "a message",
    entries: [message],
    start: `Your person sent a message in their own words. ${QUIET}`,
  },
  {
    name: "a request",
    entries: [request],
    start: `Your person asks for an explanation. ${QUIET}`,
  },
  {
    name: "a choice and a message",
    entries: [choice, message],
    start: `Your person answered question 1 and sent a message in their own words. ${QUIET}`,
  },
  {
    name: "a choice and a request",
    entries: [choice, request],
    start: `Your person answered question 1 and asks for an explanation. ${QUIET}`,
  },
  {
    name: "a message and a request",
    entries: [message, request],
    start: `Your person sent a message in their own words and asks for an explanation. ${QUIET}`,
  },
  {
    name: "all three",
    entries: [choice, message, request],
    start: `Your person answered question 1 and sent a message in their own words and asks for an explanation. ${QUIET}`,
  },
  {
    name: "a finished task",
    entries: [done],
    start: "Your person says that task T2 is done. Act",
  },
  {
    name: "a message and a finished task",
    entries: [message, done],
    start: `Your person sent a message in their own words. ${QUIET.replace("Act", "Your person says that task T2 is done. Act")}`,
  },
  {
    name: "a message about a named question that closed",
    entries: [message],
    options: { numbers: [1] },
    state: { open: [] },
    start: `Your person sent a message in their own words. ${CHECKED} no question that you waited for was open any more. Act`,
  },
  {
    name: "a message when a named question and a named task closed",
    entries: [message],
    options: { numbers: [1], tasks: [2] },
    state: { open: [], openTasks: [] },
    start: `Your person sent a message in their own words. ${CHECKED} nothing that you waited for was open any more. Act`,
  },
  {
    name: "a message with several named ones open",
    entries: [message],
    options: { numbers: [1, 3], tasks: [2] },
    state: { open: [1, 3], openTasks: [2] },
    start: `Your person sent a message in their own words. ${QUIET}`,
    open: "Questions 1 and 3 were still open at the Hub's check. Task T2 was still open at the Hub's check.",
  },
])(
  "after $name it says what came, and the reason as of the check",
  async ({ entries, options = {}, state, start, open }) => {
    const { shown } = await waitWith(
      [{ newest: 3, newestAtMs: now() - 200_000, unread: 1, ...state }],
      options,
      {
        entries: entries.map((entry) => ({ ...entry, revision: 3, atMs: 1 })),
        through: 3,
        more: false,
      },
    );
    const { say } = shown as { say: string };
    expect(say).toStartWith(start);
    expect(say).toContain(
      "Name this revision in your next write. If the write says the revision is stale, read the topic again.",
    );
    // Nothing is said to be open now: an entry can have closed it.
    expect(say).not.toMatch(/(?:is|are) still open/);
    if (open) expect(say).toContain(open);
    else if (!state)
      expect(say).toContain("Question 1 was still open at the Hub's check.");
  },
);

test("a named answer that another wait took meanwhile ends nothing with somebody else's entry", async () => {
  const other = {
    what: "own-words",
    revision: 4,
    atMs: 1,
    number: 7,
    text: "",
  };
  const { shown, through, asks } = await waitWith(
    // The answer to question 1 was unread, and is not any more.
    [
      { newest: 3, newestAtMs: now(), unread: 1, open: [] },
      { unread: 1, open: [] },
    ],
    { numbers: [1] },
    { entries: [other], through: 4, more: false },
  );
  expect(shown).toMatchObject({
    end: "questions-ended",
    entries: [],
    more: true,
    say: expect.stringContaining(
      "Something else that your person said is unread.",
    ),
  });
  // So nobody is told that the other entry arrived.
  expect(through).toBeUndefined();
  expect(asks).toHaveLength(2);
});

/** A Hub with this many unread entries to question 7 before and after what
 * became of question 1, the only one that the wait names, if it names one. */
async function waitAt(
  fate: "answered" | "changed" | "taken" | "ended",
  older: number,
  newer: number,
  numbers?: readonly number[],
) {
  const to = (number: number) => ({ what: "own-words", atMs: 1, number });
  const others = (count: number) => Array.from({ length: count }, () => to(7));
  const own = { ended: 0, answered: 1, taken: 1, changed: 2 }[fate];
  const entries = [
    ...others(older),
    ...Array.from({ length: own }, () => to(1)),
    ...others(newer),
  ].map((entry, at) => ({ ...entry, revision: at + 1 }));
  const last = older + own;
  let seen = 0;
  let asks = 0;
  const reply = (payload: object) => ({ ok: true, reply: { payload } });
  const client = {
    hello: async () => ({ ok: true, expiresAt: performance.now() + 3_600_000 }),
    async call(route: string, { payload }: { payload: { after?: number } }) {
      if (route === "topic.read") {
        // Between the state and the first read another command confirmed it.
        if (fate === "taken") seen = Math.max(seen, last);
        const from = payload.after ?? seen;
        const left = entries.filter(({ revision }) => revision > from);
        const page = left.slice(0, 20);
        const through = page.at(-1)?.revision ?? from;
        return reply({ entries: page, through, more: left.length > 20 });
      }
      asks += 1;
      const unread = entries.filter(({ revision }) => revision > seen);
      const newest =
        unread.findLast(({ number }) => numbers?.includes(number) ?? true)
          ?.revision ?? 0;
      return reply({
        topicId,
        revision: entries.length + 1,
        newest,
        newestAtMs: newest ? now() - 200_000 : null,
        unread: unread.length,
        open: [],
        serverTimeMs: now(),
        againMs: 0,
      });
    },
  };
  const outcome = await waitForAnswers(
    held,
    { numbers, forMs: 1_500 },
    {
      connect: () => client as unknown as HubClient,
      cancelled: new AbortController().signal,
    },
  );
  const shown = outcome?.shown as { entries: { number: number }[] };
  return { shown, through: outcome?.through, asks };
}

const COUNTS = [0, 1, 19, 20, 99, 100, 105];
const places = COUNTS.flatMap((older) =>
  COUNTS.map((newer) => ({ older, newer })),
);
test.each(places)(
  "a named wait ends as answered only by what it waits for, with $older entries to others before and $newer after",
  async ({ older, newer }) => {
    for (const fate of ["answered", "changed"] as const) {
      const { shown, through, asks } = await waitAt(fate, older, newer, [1]);
      const all = older + newer + (fate === "changed" ? 2 : 1);
      expect(shown).toMatchObject({ end: "answered", more: all > 100 });
      expect(shown.entries).toHaveLength(Math.min(all, 100));
      expect(through).toBe(Math.min(all, 100));
      // Behind a hundred others it is not shown yet, and the line says so.
      if (!shown.entries.some(({ number }) => number === 1))
        expect(shown).toMatchObject({
          say: expect.stringContaining("There are more"),
        });
      expect(asks).toBeLessThanOrEqual(2);
    }
    for (const fate of ["taken", "ended"] as const) {
      const { shown, through, asks } = await waitAt(fate, older, newer, [1]);
      const left = fate === "taken" ? newer : older + newer;
      // Nothing is shown, so nobody is told that the others arrived.
      expect(shown).toMatchObject({
        end: "questions-ended",
        entries: [],
        more: left > 0,
      });
      expect(through).toBeUndefined();
      expect(asks).toBeLessThanOrEqual(2);
    }
  },
);

test.each(COUNTS)(
  "a wait for every question ends with what is left of them, %p after a confirmed one",
  async (newer) => {
    const { shown, through, asks } = await waitAt("taken", 3, newer);
    expect(shown).toMatchObject({
      end: newer ? "answered" : "questions-ended",
      more: newer > 100,
    });
    expect(shown.entries).toHaveLength(Math.min(newer, 100));
    expect(through).toBe(newer ? 4 + Math.min(newer, 100) : undefined);
    expect(asks).toBeLessThanOrEqual(2);
  },
);

test("the time asked for runs while the Hub can't be reached yet", async () => {
  const began = performance.now();
  const { shown } = await waitWith(
    [{ againMs: 30_000 }],
    { forMs: 2_500 },
    undefined,
    1_500,
  );
  expect(shown).toMatchObject({ end: "time-limit" });
  expect(performance.now() - began).toBeLessThan(2_600);
});

test("without a place it still ends at its time limit", async () => {
  const began = performance.now();
  const { shown, asks } = await waitWith([{ againMs: 30_000 }], {
    forMs: 1_500,
  });
  expect(shown).toMatchObject({
    end: "time-limit",
    say: expect.stringContaining("goes on where this one stopped"),
    open: [1],
  });
  expect(performance.now() - began).toBeLessThan(5_000);
  // The first one and the one at the limit.
  expect(asks).toHaveLength(2);
});
