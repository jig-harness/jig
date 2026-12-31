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
  expect(plain).not.toMatch(
    /takes its place|did not understand|There are more/,
  );
  expect(await said([answered, { ...answered, changes: 1 }])).toContain(
    "takes its place",
  );
  expect(await said([{ ...one, number: 2, what: "explain" }])).toContain(
    "Your person did not understand question 2. Explain it where you talk",
  );
  // It hands on a hundred at most, in five reads.
  expect(await said([answered], true)).toContain("run jig topic read answers");
});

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
