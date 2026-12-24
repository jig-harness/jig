import { expect, spyOn, test } from "bun:test";
import { LiveViewer, type LiveState } from "../live-viewer.ts";
import { ViewerError, ViewerProtocol } from "../protocol.ts";
import { WorkList } from "../work-list.ts";
import { browser } from "./binding.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, ready, scope, snapshot } from "./fixtures.ts";

useDocument();

type ListPage = Awaited<ReturnType<LiveViewer["list"]>>;
type Read = (
  filter: { group?: string } | undefined,
) => ListPage | Promise<ListPage>;

const emptyPage = {
  ...snapshot.page,
  hasMore: false,
  nextCursor: null,
  totalEstimate: 0,
};

function mountQueue(read: Read) {
  window.history.replaceState(null, "", "/#work?work=queue");
  window.localStorage.removeItem("jig-work-group");
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  let state: LiveState = {
    authority: hello,
    view: {
      cursor: snapshot.cursor,
      streamSeq: snapshot.streamSeq,
      health: snapshot.health,
      rows: new Map([[ready.workId, ready]]),
      inbox: new Map(),
      activeWork: true,
    },
    phase: "live",
    confirmedAtMs: NOW,
    current: true,
    problem: undefined,
    diagnostic: undefined,
    dataVersion: 1,
    scopeEpoch: 0,
    now: NOW,
  };
  Object.defineProperty(viewer, "state", { get: () => state });
  const reads = { calls: 0, settled: 0 };
  spyOn(viewer, "list").mockImplementation(async ({ filter }) => {
    reads.calls += 1;
    try {
      return await read(filter);
    } finally {
      reads.settled += 1;
    }
  });
  const work = new WorkList(viewer, "work", () => undefined);
  const heartbeat = (afterMs: number, dataVersion: number) => {
    state = { ...state, now: NOW + afterMs, dataVersion };
    work.update(state, undefined);
  };
  const button = () =>
    [...work.root.querySelectorAll("button")].find((item) =>
      item.textContent?.startsWith("In progress outside Jig"),
    );
  document.body.append(work.root);
  const dispose = () => {
    work.dispose();
    window.history.replaceState(null, "", "/");
  };
  return { reads, heartbeat, button, dispose };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("Queue refreshes the outside-progress count on the live heartbeat", async () => {
  let outside = 0;
  const queue = mountQueue(() => ({
    ...scope,
    items: [],
    page: emptyPage,
    groupCounts: { active: 0, pulls: 0, queue: 0, outsideProgress: outside },
  }));
  try {
    await until(
      () =>
        queue.button()?.textContent === "In progress outside Jig (0)" &&
        !queue.button()?.hidden,
    );
    expect(queue.reads.calls).toBe(1);
    outside = 1;
    queue.heartbeat(15_000, 2);
    await until(
      () => queue.button()?.textContent === "In progress outside Jig (1)",
    );
    expect(queue.reads.calls).toBe(2);
    queue.heartbeat(20_000, 3);
    expect(queue.reads.calls).toBe(2);
  } finally {
    queue.dispose();
  }
});

test("a heartbeat read leaves the open Queue as it was until it answers", async () => {
  const answer = (outsideProgress: number): ListPage => ({
    ...scope,
    items: [],
    page: emptyPage,
    groupCounts: { active: 0, pulls: 0, queue: 0, outsideProgress },
  });
  const held = Promise.withResolvers<ListPage>();
  let reads = 0;
  const queue = mountQueue(() => (reads++ ? held.promise : answer(3)));
  const shown = () => ({
    count: queue.button()?.hidden ? "hidden" : queue.button()?.textContent,
    list: document.querySelector(".results-panel")?.textContent,
    summary: document.querySelector(".list-summary")?.textContent,
  });
  try {
    await until(() => queue.button()?.hidden === false);
    const before = shown();
    expect(before.count).toBe("In progress outside Jig (3)");
    queue.heartbeat(15_000, 2);
    expect(queue.reads.calls).toBe(2);
    expect(shown()).toEqual(before);
    held.resolve(answer(4));
    await until(
      () => queue.button()?.textContent === "In progress outside Jig (4)",
    );
  } finally {
    queue.dispose();
  }
});

const olderHubs: [string, Read][] = [
  [
    "refuses grouped reads",
    (filter) => {
      if (filter?.group) throw new ViewerError("invalid-request");
      return { ...scope, items: [], page: emptyPage };
    },
  ],
  [
    "returns group counts without the outside-progress count",
    () => ({
      ...scope,
      items: [],
      page: emptyPage,
      groupCounts: { active: 0, pulls: 0, queue: 0 },
    }),
  ],
];

test.each(olderHubs)(
  "Queue keeps the heartbeat quiet when an older hub %s",
  async (_name, read) => {
    const queue = mountQueue(read);
    try {
      await until(() => queue.reads.settled >= 1);
      await settle();
      const asked = queue.reads.calls;
      expect(queue.button()?.hidden ?? true).toBe(true);
      queue.heartbeat(15_000, 2);
      await settle();
      queue.heartbeat(30_000, 3);
      await settle();
      expect(queue.reads.calls).toBe(asked);
    } finally {
      queue.dispose();
    }
  },
);
