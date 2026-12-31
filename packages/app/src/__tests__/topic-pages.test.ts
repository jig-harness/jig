// Scope: what the page of topics keeps between the Hub's answers: what comes
// waits until the person asks for it, what they may not read any more goes at
// once, a list keeps its order, and one press keeps one key.
import { expect, test } from "bun:test";
import type {
  TopicArchive,
  TopicPage,
  TopicsListed,
} from "@jig/protocol/topic-page";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { type TopicLine, TopicPages } from "../topic-pages.ts";

const NOW = Date.UTC(2026, 11, 31, 9);
const topicId = `topic_${"1".repeat(32)}`;
const entry = (revision: number) => ({
  revision,
  atMs: NOW,
  text: `Entry ${revision}`,
});
const first: TopicPage = {
  view: "topic",
  serverTimeMs: NOW,
  topicId,
  revision: 5,
  role: "owner",
  title: "The report",
  state: "active",
  changedAtMs: NOW,
  brief: null,
  lead: null,
  reportedAtMs: NOW,
  waiting: [],
  settled: { entries: [], more: false },
  settledInAll: 0,
  journal: { entries: [entry(5), entry(4)], more: true },
};
const line = (id: string, waiting = 0): TopicLine => ({
  topicId: id,
  title: id,
  role: "owner",
  waiting,
  changedAtMs: NOW,
});

function opened(topic: string | undefined = topicId) {
  const hub = {
    page: first as TopicPage | undefined,
    /** How many reads of the list are cut off. */
    cut: 0,
    lines: [line("a"), line("b"), line("c")],
    more: false,
    /** The first pages of the list are empty, since all on them closed. */
    empty: 0,
    /** What the next page of the settled questions holds. */
    next: undefined as Pick<TopicPage, "settled"> | undefined,
    /** Why the next page of a part or of the list does not come. */
    breaks: undefined as Error | undefined,
    /** Why nothing at all comes. */
    fails: undefined as Error | undefined,
    /** What the next page of the journal holds. */
    below: [entry(2), entry(1)] as {
      revision: number;
      atMs: number;
      text: string | null;
    }[],
    belowMore: false,
    /** When the next page of the journal comes. */
    late: Promise.resolve(),
    archive: (): Promise<object> => Promise.resolve({}),
  };
  let state = {
    scopeEpoch: 1,
    phase: "live",
    now: NOW,
    authority: { principalKind: "human" },
  } as LiveState;
  const sent: { kind: string; payload: Record<string, unknown> }[] = [];
  const absent = () => Promise.reject(new ViewerError("not-found"));
  const viewer = {
    get state() {
      return state;
    },
    capacityFrom: 0,
    change(kind: string, payload: Record<string, unknown>) {
      sent.push({ kind, payload });
      const { page, below } = hub;
      if (hub.fails) return Promise.reject(hub.fails);
      if (kind === "topic.list" && hub.cut > 0) {
        hub.cut -= 1;
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      if (kind === "topic.list" && payload.after && hub.breaks)
        return Promise.reject(hub.breaks);
      if (kind === "topic.list") {
        const at = Number(payload.after ?? 0);
        const isEmpty = at < hub.empty;
        return Promise.resolve({
          serverTimeMs: NOW,
          topics: isEmpty ? [] : hub.lines,
          archivedInAll: 0,
          ...(isEmpty || hub.more ? { next: String(at + 1) } : {}),
        } satisfies TopicsListed);
      }
      if (kind === "topic.archive") return hub.archive();
      if (!page) return absent();
      const { serverTimeMs, revision, role } = page;
      const roof = { serverTimeMs, topicId, revision, role };
      const more = payload.more as { part: string } | undefined;
      if (more?.part === "settled" && hub.next)
        return Promise.resolve({
          view: "settled",
          ...roof,
          settled: hub.next.settled,
        });
      if (more && hub.breaks) return Promise.reject(hub.breaks);
      if (more)
        return hub.late.then(() => ({
          view: "journal",
          ...roof,
          journal: { entries: below, more: hub.belowMore },
        }));
      return Promise.resolve(page);
    },
  } as unknown as LiveViewer;
  // The Hub reads nothing for an address that is none.
  const { change } = viewer;
  viewer.change = ((...asked: Parameters<typeof change>) => {
    const { topicId: named = topicId } = asked[1] as { topicId?: string };
    return /^topic_[0-9a-f]{32}$/.test(named)
      ? change(...asked)
      : Promise.reject(new ViewerError("invalid-request"));
  }) as typeof change;
  let changed: () => void = () => undefined;
  const pages = new TopicPages(viewer, () => changed());
  return {
    hub,
    sent,
    pages,
    look(question?: number) {
      pages.look({ archived: false, topicId: topic, question });
    },
    watch(listener: () => void) {
      changed = listener;
    },
    /** Time that goes by without any news of the feed. */
    async pass(ms: number) {
      state = { ...state, now: state.now + ms };
      await Bun.sleep(ms + 200);
    },
    async later(changed: Partial<LiveState> = {}, afterMs = 30_000) {
      state = { ...state, now: state.now + afterMs, ...changed };
      pages.sync(state);
      await Bun.sleep(0);
    },
  };
}
const texts = ({ pages }: ReturnType<typeof opened>) =>
  pages.topic?.journal?.entries.map(({ text }) => text);

test("a new entry waits until the person asks for it", async () => {
  const page = opened();
  page.look();
  await page.later({}, 0);
  expect(texts(page)).toEqual(["Entry 5", "Entry 4"]);
  expect(page.pages.hasNews).toBe(false);

  const lead = { you: true, name: null, sinceMs: NOW };
  const journal = { entries: [entry(6), entry(5), entry(4)], more: true };
  page.hub.page = { ...first, revision: 6, lead, journal };
  await page.later();
  // Who leads is one line that moves nothing.
  expect(page.pages.topic?.lead).toEqual(lead);
  expect(texts(page)).toEqual(["Entry 5", "Entry 4"]);
  expect(page.pages.hasNews).toBe(true);
  // The same answer once more takes no news away.
  await page.later();
  expect(page.sent.at(-1)?.payload).toEqual({ topicId });
  expect(page.pages.hasNews).toBe(true);

  page.pages.showNews();
  expect(texts(page)).toEqual(["Entry 6", "Entry 5", "Entry 4"]);
  expect(page.pages.hasNews).toBe(false);
});

test("what somebody may not read any more goes at once", async () => {
  const page = opened();
  page.look();
  await page.later({}, 0);
  // Words that the Hub no longer gives, beside news.
  const erased = { ...entry(4), text: null };
  const journal = { entries: [entry(6), entry(5), erased], more: true };
  page.hub.page = { ...first, revision: 6, journal };
  await page.later();
  expect(texts(page)).toEqual(["Entry 5", null as unknown as string]);

  const { journal: _none, ...member } = first;
  page.hub.page = { ...member, revision: 7, role: "member" };
  await page.later();
  expect(page.pages.topic).not.toHaveProperty("journal");

  page.hub.page = undefined;
  await page.later();
  expect(page.pages.topic).toBeUndefined();
  expect(page.pages.absent).toBe(true);
  expect(page.pages.served).toBe(true);
  expect(page.pages.lines).toHaveLength(3);
});

test("without any news of the feed the page reads again when it is time", async () => {
  const page = opened();
  const reads = () => page.sent.filter(({ kind }) => kind === "topic.list");
  // After a read that was cut off the next one is due in two seconds.
  page.hub.cut = 1;
  page.look();
  await page.later({}, 0);
  expect([reads().length, page.pages.topic]).toEqual([1, undefined]);
  await page.pass(2_000);
  expect(reads()).toHaveLength(2);
  expect(page.pages.topic).toBeDefined();
  // Without a connection, and once the page is closed, it reads nothing.
  page.hub.cut = 2;
  await page.later();
  await page.later({ phase: "offline" }, 0);
  await page.pass(2_000);
  expect(reads()).toHaveLength(3);
  await page.later({ phase: "live" }, 0);
  expect(reads()).toHaveLength(4);
  page.pages.dispose();
  await page.pass(4_000);
  expect(reads()).toHaveLength(4);
}, 15_000);

test("an address that was cut short is not here, beside the whole list", async () => {
  for (const cut of [topicId.slice(0, -1), "topic_", "report"]) {
    const page = opened(cut);
    page.look();
    await page.later({}, 0);
    expect(page.pages.absent).toBe(true);
    expect(page.pages.lines).toHaveLength(3);
    page.look(4);
    await page.later({}, 0);
    expect(page.pages.absent).toBe(true);
    expect(new Set(page.sent.map(({ kind }) => kind))).toEqual(
      new Set(["topic.list"]),
    );
  }
});

test("erased words go while news waits, also names and waiting questions", async () => {
  const waiting = (question: string | null, policy: "ordinary" | "protected") =>
    ({
      askId: `ask_${"1".repeat(32)}`,
      number: 1,
      question,
      policy,
      stopped: false,
      dueAtMs: null,
      askedAtMs: NOW,
      waits: false,
    }) as const;
  const settled = (
    option: string | null,
    name: string | null,
    question: string | null = "Which?",
  ) => ({
    entries: [
      {
        number: 2,
        question,
        state: "answered" as const,
        answer: { option, you: false, name, atMs: NOW },
      },
    ],
    more: false,
  });
  const page = opened();
  page.hub.page = {
    ...first,
    waiting: [waiting("One or two?", "ordinary")],
    settled: settled("One page", "Sam"),
  };
  page.look();
  await page.later({}, 0);
  page.hub.page = {
    ...first,
    revision: 6,
    waiting: [waiting(null, "protected")],
    settled: settled(null, null),
    journal: { entries: [entry(6), entry(5), entry(4)], more: true },
  };
  await page.later();
  const shown = page.pages.topic;
  expect(page.pages.hasNews).toBe(true);
  expect(shown?.waiting[0]?.question).toBeNull();
  expect(shown?.settled.entries[0]).toMatchObject({
    question: "Which?",
    answer: { option: null, name: null },
  });
  // The state of a question is always the one of now.
  expect(page.pages.waitingNow(`ask_${"1".repeat(32)}`)?.policy).toBe(
    "protected",
  );
  page.hub.page = { ...page.hub.page, revision: 7, waiting: [] };
  await page.later();
  expect(page.pages.waitingNow(`ask_${"1".repeat(32)}`)).toBeUndefined();
});

test("nothing of one person stays for the next", async () => {
  const page = opened();
  page.look();
  await page.later({}, 0);
  page.hub.page = undefined;
  page.hub.lines = [];
  page.pages.sync({
    ...({ now: NOW, phase: "catching-up" } as LiveState),
    scopeEpoch: 2,
  });
  expect(page.pages.topic).toBeUndefined();
  expect(page.pages.lines).toBeUndefined();
});

test("each further page stays after the next read", async () => {
  const page = opened();
  page.look();
  await page.later({}, 0);
  await page.pages.more("journal");
  const all = ["Entry 5", "Entry 4", "Entry 2", "Entry 1"];
  expect(texts(page)).toEqual(all);
  expect(page.sent.at(-1)?.payload).toEqual({
    topicId,
    more: { part: "journal", after: 4 },
  });
  // It is read once more at once, and then again when it is time.
  await Bun.sleep(0);
  const before = page.sent.length;
  await page.later();
  await Bun.sleep(0);
  expect(texts(page)).toEqual(all);
  // Each page asks for access again.
  expect(
    page.sent.slice(before).filter(({ payload }) => payload.more),
  ).toHaveLength(1);
});

test("the list keeps its order, and new topics wait above it", async () => {
  const page = opened(undefined);
  page.pages.look({
    archived: false,
    topicId: undefined,
    question: undefined,
  });
  await page.later({}, 0);
  page.hub.lines = [line("new"), line("c", 2), line("a"), line("older")];
  await page.later();
  const shown = () => page.pages.lines?.map(({ topicId: id }) => id);
  // "b" is not open to this person any more.
  expect(shown()).toEqual(["a", "c", "older"]);
  expect(page.pages.lines?.[1]?.waiting).toBe(2);
  expect(page.pages.ahead).toBe(1);
  page.pages.showNewestLines();
  expect(shown()).toEqual(["new", "c", "a", "older"]);
});

test("a press whose reply was lost is sent again with its key", async () => {
  const page = opened();
  page.look();
  await page.later({}, 0);
  const keys = () =>
    page.sent
      .filter(({ kind }) => kind === "topic.archive")
      .map(({ payload }) => (payload as TopicArchive).idempotencyKey);
  page.hub.archive = () => Promise.reject(new TypeError("Failed to fetch"));
  await page.pages.archive(true);
  expect(page.pages.said).toContain("may be recorded or not");
  await page.pages.archive(true);
  page.hub.archive = () => Promise.reject(new ViewerRefusal("rate-limited"));
  await page.pages.archive(false);
  // The first press may have landed, so no later one says that nothing did.
  expect(page.pages.said).toBe(
    "You sent very much in the last hour. Try again later. Your earlier press may be recorded or not. Sending it again is safe.",
  );
  await page.pages.archive(false);
  const [one, two, three, four] = keys();
  expect(two).toBe(one as string);
  expect(three).not.toBe(one as string);
  expect(four).not.toBe(three as string);
  page.hub.archive = () => Promise.reject(new ViewerRefusal("offline"));
  await page.pages.archive(true);
  expect(page.pages.said).toContain("may be recorded or not");
  expect(keys()[4]).toBe(one as string);
  // The page shows the topic archived, so nothing is open any more.
  page.hub.page = { ...first, state: "archived", revision: 99 };
  await Bun.sleep(0);
  await page.later();
  expect(page.pages.said).toBeUndefined();
  await page.pages.archive(false);
  expect(page.pages.said).toBe("No connection to Jig. That was not sent.");
});

test("words and names that go without a change of the topic are gone at the next read", async () => {
  const page = opened();
  const answered = (name: string | null) => ({
    entries: [
      {
        number: 2,
        question: "Which?",
        state: "answered" as const,
        answer: { option: "One page", you: false, name, atMs: NOW },
      },
    ],
    more: false,
  });
  page.hub.page = { ...first, settled: answered("Sam") };
  page.look();
  await page.later({}, 0);
  // The person is called something else, and one entry was erased.
  const erased = { ...entry(4), text: null };
  page.hub.page = {
    ...first,
    settled: answered("Samira"),
    journal: { entries: [entry(5), erased], more: true },
  };
  await page.later();
  expect(texts(page)).toEqual(["Entry 5", null as unknown as string]);
  expect(page.pages.topic?.settled.entries[0]?.answer?.name).toBe("Samira");
  expect(page.pages.hasNews).toBe(false);
  // Beside news too: only the news waits.
  page.hub.page = {
    ...first,
    revision: 6,
    settled: answered(null),
    journal: { entries: [entry(6), entry(5), erased], more: true },
  };
  await page.later();
  expect(texts(page)).toEqual(["Entry 5", null as unknown as string]);
  expect(page.pages.topic?.settled.entries[0]?.answer?.name).toBeNull();
  expect(page.pages.hasNews).toBe(true);
});

test("words that news pushed to a later page, or into another part, are asked for there", async () => {
  const page = opened();
  const line = (number: number, question: string | null) => ({
    number,
    question,
    state: "withdrawn" as const,
    answer: null,
  });
  const waiting = {
    askId: `ask_${"3".repeat(32)}`,
    number: 3,
    question: "Three?",
    policy: "ordinary",
    stopped: false,
    dueAtMs: null,
    askedAtMs: NOW,
    waits: false,
  } as const;
  page.hub.page = {
    ...first,
    waiting: [waiting],
    settled: { entries: [line(1, "One?")], more: false },
  };
  page.look();
  await page.later({}, 0);
  // Two were settled since, and both that are drawn were erased.
  page.hub.page = {
    ...first,
    revision: 7,
    waiting: [],
    settled: { entries: [line(4, "Four?")], more: true },
  };
  const rest = [line(3, null), line(1, null)];
  page.hub.next = { settled: { entries: rest, more: false } };
  await page.later();
  await Bun.sleep(0);
  const { topic } = page.pages;
  expect(topic?.waiting[0]?.question).toBeNull();
  expect(topic?.settled.entries).toEqual([line(1, null)]);
  expect(page.pages.hasNews).toBe(true);
  // Where the Hub doesn't say any more what became of a line, it goes.
  page.hub.next = { settled: { entries: [line(9, "Nine?")], more: true } };
  await page.later();
  await Bun.sleep(0);
  const { topic: after } = page.pages;
  expect(after?.waiting).toEqual([]);
  expect(after?.settled.entries.map(({ number }) => number)).not.toContain(1);
  expect(page.pages.hasNews).toBe(false);
});

test("a list whose first topics all closed goes on to the rest", async () => {
  const page = opened(undefined);
  page.look();
  page.hub.empty = 2;
  await page.later({}, 0);
  await Bun.sleep(0);
  expect(page.pages.lines).toHaveLength(3);
  expect(page.pages.moreLines).toBe(false);
});

test("a question's address that was cut short opens nothing", async () => {
  const page = opened();
  page.look(0);
  await page.later({}, 0);
  expect([page.pages.absent, page.pages.topic]).toEqual([true, undefined]);
  page.look();
  await page.later({}, 0);
  expect([page.pages.absent, page.pages.topic?.topicId]).toEqual([
    false,
    topicId,
  ]);
});

test("a read that fails says so, beside what stands there from before too", async () => {
  const page = opened();
  page.look();
  const { page: whole } = page.hub;
  page.hub.fails = new ViewerError("internal");
  await page.later({}, 0);
  expect([page.pages.unread, page.pages.topic]).toEqual([true, undefined]);
  page.hub.fails = undefined;
  await page.later();
  expect([page.pages.unread, page.pages.topic]).toEqual([false, whole]);
  // One short cut is mended before anybody misses the read.
  page.hub.fails = new TypeError("Failed to fetch");
  await page.later();
  expect(page.pages.unread).toBe(false);
  await page.later();
  expect([page.pages.unread, page.pages.topic]).toEqual([true, whole]);
  // Another place waits for a read of its own.
  page.look(1);
  expect(page.pages.unread).toBe(false);
});

test("a next page that began before a newer read, or before a way back, is dropped", async () => {
  for (const meanwhile of ["left", "read"]) {
    const page = opened();
    page.look();
    await page.later({}, 0);
    const { promise, resolve } = Promise.withResolvers<void>();
    page.hub.late = promise;
    page.hub.below = [entry(2), { ...entry(1), text: "Old words" }];
    const late = page.pages.more("journal");
    if (meanwhile === "left") {
      page.pages.look({
        archived: false,
        topicId: `topic_${"2".repeat(32)}`,
        question: undefined,
      });
      expect(page.pages.paging).toBeUndefined();
      page.look();
    }
    await page.later();
    page.hub.late = Promise.resolve();
    page.hub.below = [entry(2), { ...entry(1), text: null }];
    const seen: unknown[] = [];
    page.watch(() => seen.push(texts(page)));
    resolve();
    await late;
    await Bun.sleep(0);
    expect(JSON.stringify(seen)).not.toContain("Old words");
    expect(texts(page)).toEqual(
      meanwhile === "left"
        ? ["Entry 5", "Entry 4"]
        : ["Entry 5", "Entry 4", "Entry 2", null],
    );
    expect(page.pages.paging).toBeUndefined();
  }
});

test("a next page is asked for again below the news that the person showed meanwhile", async () => {
  const page = opened();
  page.look();
  await page.later({}, 0);
  const journal = { entries: [entry(6), entry(5)], more: true };
  page.hub.page = { ...first, revision: 6, journal };
  page.hub.below = [entry(4), entry(3)];
  page.hub.belowMore = true;
  await page.later();
  await Bun.sleep(0);
  expect(page.pages.hasNews).toBe(true);
  const { promise, resolve } = Promise.withResolvers<void>();
  page.hub.late = promise;
  const late = page.pages.more("journal");
  const asked = () => page.sent.at(-1)?.payload.more;
  expect(asked()).toEqual({ part: "journal", after: 4 });
  page.pages.showNews();
  page.hub.late = Promise.withResolvers<void>().promise;
  resolve();
  await Bun.sleep(0);
  expect(asked()).toEqual({ part: "journal", after: 3 });
  expect(texts(page)).toEqual(["Entry 6", "Entry 5", "Entry 4", "Entry 3"]);
  page.pages.dispose();
  void late;
});

test("a next page that does not come says so, and the same press tries again", async () => {
  const page = opened();
  page.look();
  page.hub.more = true;
  await page.later({}, 0);
  page.hub.breaks = new TypeError("Failed to fetch");
  await page.pages.more("journal");
  expect(page.pages.unpaged).toBe("journal");
  expect(page.pages.paging).toBeUndefined();
  // The next read by itself brings what was drawn, and no page twice.
  await page.later();
  expect(texts(page)).toEqual(["Entry 5", "Entry 4"]);
  await page.pages.moreTopics();
  await Bun.sleep(0);
  expect(page.pages.unpaged).toBe("list");
  page.hub.breaks = undefined;
  await page.later();
  expect(page.pages.lines).toHaveLength(3);
  await page.pages.more("journal");
  await Bun.sleep(0);
  expect(page.pages.unpaged).toBeUndefined();
  expect(texts(page)).toEqual(["Entry 5", "Entry 4", "Entry 2", "Entry 1"]);
});

test("a next page that comes late is not shown to the next person or in another topic", async () => {
  for (const leave of ["person", "topic"]) {
    const page = opened();
    page.look();
    await page.later({}, 0);
    const { promise, resolve } = Promise.withResolvers<void>();
    page.hub.late = promise;
    const late = page.pages.more("journal");
    if (leave === "person") await page.later({ scopeEpoch: 2 }, 0);
    else
      page.pages.look({
        archived: false,
        topicId: `topic_${"2".repeat(32)}`,
        question: undefined,
      });
    // The next person has the same topic open by now.
    if (leave === "person") expect(page.pages.topic).toBeDefined();
    resolve();
    await late;
    await Bun.sleep(0);
    if (leave === "person") expect(texts(page)).toEqual(["Entry 5", "Entry 4"]);
    expect(page.pages.unpaged).toBeUndefined();
    expect(page.pages.paging).toBeUndefined();
  }
});
