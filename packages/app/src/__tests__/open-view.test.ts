import { expect, spyOn, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { EpicView } from "../epic-view.ts";
import type { LiveState } from "../viewer-rules.ts";
import type { WorkActions } from "../work-actions.ts";
import { WorkDetail } from "../work-detail.ts";
import { ViewerError } from "../protocol.ts";
import { sameWorkFilter } from "../work-page-changes.ts";
import { WorkList } from "../work-list.ts";
import { until as untilDom, useDocument } from "./dom.ts";
import { LiveViewer } from "../live-viewer.ts";
import { feedAfter, viewRow, workReadReady } from "../open-view.ts";
import { hello, ready, scope, snapshot } from "./fixtures.ts";
import { fixture, pending, respond, until } from "./live-viewer-fixture.ts";

test("Work reads with its own position before the feed has answered", async () => {
  const viewer = new LiveViewer(
    fixture((request, signal) => {
      if (request.kind === "viewer.hello") {
        const response = respond(request, "viewer.hello", hello);
        response.headers.set("x-jig-view-position", "1");
        return response;
      }
      if (request.kind === "work.list") {
        const response = respond(request, "work.list", {
          scopeDigest: hello.scopeDigest,
          grantRevision: hello.grantRevision,
          grantExpiresAtMs: hello.grantExpiresAtMs,
          serverTimeMs: hello.serverTimeMs,
          items: [ready],
          page: snapshot.page,
        });
        response.headers.set("x-jig-view-position", `20:${hello.serverTimeMs}`);
        return response;
      }
      return pending(signal);
    }),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "catching-up");
    expect(workReadReady(viewer.state)).toBe(true);
    const page = await viewer.list({}, new AbortController().signal);
    expect(page.readPosition?.serial).toBe(20);
    expect(viewer.state.current).toBe(false);
  } finally {
    viewer.dispose();
  }
});

test("feed ordering does not use either arrival order or an unchanged evidence revision", () => {
  const old = { ...ready, reason: "Pending" };
  const newer = { ...ready, reason: "Approved" };
  const position = { serial: 10, atMs: 2000 };
  const earlier = { readPosition: { serial: 9, atMs: 2100 } };
  const later = { readPosition: { serial: 11, atMs: 1900 } };
  expect(feedAfter(position, earlier)).toBe(false);
  expect(viewRow(newer, old, position, earlier)).toBe(newer);
  expect(viewRow(old, newer, position, later)).toBe(newer);
  expect(
    feedAfter(position, { readPosition: { serial: 10, atMs: 2001 } }),
  ).toBe(true);
  expect(viewRow(old, undefined, position, later, true)).toBeUndefined();
  expect(viewRow(newer, undefined, position, earlier, true)).toBe(newer);
});

test("a confirmed work detail permits only writes pinned to that item and evidence", async () => {
  const viewer = new LiveViewer(
    fixture((request, signal) => {
      if (request.kind !== "viewer.hello") return pending(signal);
      const response = respond(request, "viewer.hello", hello);
      response.headers.set("x-jig-view-position", "1");
      return response;
    }),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "catching-up");
    const payload = {
      workId: ready.workId,
      expectedEvidenceRevision: ready.evidenceRevision,
      attempt: 2,
    };
    expect(viewer.openWork.allows("work.hold", payload)).toBe(false);
    viewer.openWork.set({ ...ready, attempt: 2 }, viewer.state.scopeEpoch);
    expect(viewer.openWork.allows("work.hold", payload)).toBe(false);
    expect(viewer.openWork.allows("work.retry", payload)).toBe(true);
    expect(viewer.openWork.allows("work.dispatch", payload)).toBe(false);
    expect(
      viewer.openWork.allows("work.hold", { ...payload, workId: "other" }),
    ).toBe(false);
    expect(
      viewer.openWork.allows("work.retry", {
        ...payload,
        expectedEvidenceRevision: -1,
      }),
    ).toBe(false);
    expect(viewer.openWork.allows("work.publication.decide", payload)).toBe(
      false,
    );
    expect(viewer.openWork.allows("work.release", payload)).toBe(false);
    expect(
      viewer.openWork.allows("merge.wish", { ...payload, mode: "when-ready" }),
    ).toBe(false);
    viewer.setActive(false);
    expect(viewer.openWork.allows("work.retry", payload)).toBe(false);
  } finally {
    viewer.dispose();
  }
});

useDocument();

function delayedWork(savesWork = false, parallelWork = true) {
  let state: LiveState = {
    authority: hello,
    phase: parallelWork ? "catching-up" : "live",
    parallelWork,
    current: false,
    confirmedAtMs: undefined,
    dataVersion: 0,
    scopeEpoch: 0,
    problem: undefined,
    diagnostic: undefined,
    now: hello.serverTimeMs,
    view: undefined,
  };
  const viewer = new LiveViewer(fixture((_request, signal) => pending(signal)));
  Object.defineProperty(viewer, "state", { get: () => state });
  const calls: ((row: ViewerRowUpdate, serial: number) => void)[] = [];
  spyOn(viewer, "list").mockImplementation(
    () =>
      new Promise((resolve) =>
        calls.push((row, serial) =>
          resolve({
            ...scope,
            items: [row],
            page: snapshot.page,
            ...(savesWork
              ? {
                  groupCounts: {
                    active: 1,
                    pulls: 0,
                    queue: 0,
                    outsideProgress: 0,
                  },
                }
              : {}),
            ...(parallelWork
              ? { readPosition: { serial, atMs: state.now } }
              : {}),
          }),
        ),
      ),
  );
  return {
    viewer,
    calls,
    get state() {
      return state;
    },
    feed(serial: number, row: ViewerRowUpdate | undefined) {
      const cursor = `cursor-${serial}`;
      const previous = state.view;
      const rows = new Map(row ? [[row.workId, row]] : []);
      state = {
        ...state,
        dataVersion: state.dataVersion + 1,
        view: {
          cursor,
          rows,
          streamSeq: 1_755_000_000_000 + serial,
          ...(parallelWork
            ? { readPosition: { serial, atMs: state.now } }
            : {}),
          health: snapshot.health,
          inbox: new Map(),
          ...(previous
            ? {
                rowChanges: {
                  from: previous.cursor,
                  updated: new Set(row ? [row.workId] : []),
                  removed: new Set(row ? [] : previous.rows.keys()),
                },
              }
            : {}),
        },
      };
      return state;
    },
  };
}

for (const kind of ["Work", "epic"] as const) {
  function mount(viewer: LiveViewer) {
    if (kind === "epic") {
      const epic = new EpicView(viewer, "epic");
      return {
        root: epic.root,
        update: epic.updateEpic,
        dispose: () => epic.dispose(),
      };
    }
    const list = new WorkList(viewer, "work", () => undefined);
    return {
      root: list.root,
      update: (state: LiveState) => list.update(state, undefined),
      dispose: () => list.dispose(),
    };
  }

  test(`${kind} discards a pending page that raced a withdrawal and another feed change`, async () => {
    const work = delayedWork();
    const mounted = mount(work.viewer);
    const row = {
      ...ready,
      epicId: "epic",
      title: "Removed while the page was in flight",
    };
    try {
      mounted.update(work.feed(21, row));
      mounted.update(work.feed(22, undefined));
      mounted.update(work.feed(23, undefined));
      work.calls[0]?.(row, 21);
      await Bun.sleep(0);
      expect(mounted.root.textContent).not.toContain(row.title);
    } finally {
      mounted.dispose();
      work.viewer.dispose();
    }
  });

  for (const feedFirst of [true, false]) {
    test(`${kind} uses the hub order with ${feedFirst ? "feed" : "page"} arriving first`, async () => {
      const work = delayedWork();
      const mounted = mount(work.viewer);
      const older = { ...ready, epicId: "epic", title: "Older result" };
      const newer = { ...older, title: "Newer result" };
      try {
        expect(work.calls).toHaveLength(1);
        if (feedFirst) {
          mounted.update(work.feed(30, newer));
          work.calls[0]?.(older, 20);
        } else {
          work.calls[0]?.(newer, 30);
          await untilDom(
            () => mounted.root.textContent?.includes(newer.title) === true,
          );
          mounted.update(work.feed(20, older));
        }
        await untilDom(
          () => mounted.root.textContent?.includes(newer.title) === true,
        );
        expect(mounted.root.textContent).not.toContain(older.title);
        expect(mounted.root.dataset.workConfirmed).toBe(String(work.state.now));
        if (kind === "epic" && feedFirst) {
          expect(work.calls).toHaveLength(2);
          work.calls[1]?.(newer, 30);
          await Bun.sleep(0);
        } else expect(work.calls).toHaveLength(1);
        mounted.update(work.feed(40, undefined));
        expect(mounted.root.textContent).not.toContain(newer.title);
        mounted.update({
          ...work.state,
          phase: "unavailable",
          authority: undefined,
          scopeEpoch: 1,
          view: undefined,
        });
        expect(mounted.root.dataset.workConfirmed).toBeUndefined();
      } finally {
        mounted.dispose();
        work.viewer.dispose();
      }
    });
  }
}

test("a replacement snapshot at the page's storage position does not reread it", async () => {
  const work = delayedWork();
  const firstView = work.feed(10, ready);
  const list = new WorkList(work.viewer, "work", () => undefined);
  try {
    expect(work.calls).toHaveLength(1);
    work.calls[0]?.(ready, 20);
    await untilDom(() => list.root.dataset.workConfirmed !== undefined);
    const previous = firstView.view;
    if (!previous) throw new Error("Missing test snapshot");
    list.update(
      {
        ...work.state,
        phase: "live",
        current: true,
        view: {
          ...previous,
          cursor: "replacement",
          serverTimeMs: work.state.now + 1,
          streamSeq: 1_755_000_000_020,
          readPosition: { serial: 20, atMs: work.state.now + 1 },
          rows: new Map(previous.rows),
        },
      },
      undefined,
    );
    expect(work.calls).toHaveLength(1);
  } finally {
    list.dispose();
    work.viewer.dispose();
  }
});

test("Work saves an independently confirmed page in the existing format once Live", async () => {
  const work = delayedWork(true);
  const saved = spyOn(work.viewer, "keepWork").mockImplementation(
    () => undefined,
  );
  const list = new WorkList(work.viewer, "work", () => undefined);
  try {
    work.calls[0]?.(ready, 20);
    await untilDom(() => list.root.dataset.workConfirmed !== undefined);
    expect(saved).toHaveBeenCalledTimes(0);
    const state = work.feed(20, ready);
    list.update({ ...state, phase: "live", current: true }, undefined);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(saved.mock.calls[0]?.[0].page).not.toHaveProperty("readPosition");
    expect(work.calls).toHaveLength(1);
  } finally {
    list.dispose();
    work.viewer.dispose();
  }
});

test("a change of viewer leaves the filters following the width of the page", () => {
  const target = document.createElement("div");
  const phone = {
    matches: false,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  };
  const media = spyOn(window, "matchMedia").mockReturnValue(phone as never);
  const work = delayedWork();
  const list = new WorkList(work.viewer, "work", () => undefined);
  try {
    list.update({ ...work.state, scopeEpoch: 1 }, undefined);
    phone.matches = true;
    target.dispatchEvent(new Event("change"));
    expect(list.root.querySelector(".work-filter-scope")).not.toBeNull();
  } finally {
    list.dispose();
    work.viewer.dispose();
    media.mockRestore();
  }
});

test("a hidden Work list makes no read and a late answer cannot follow navigation", async () => {
  const work = delayedWork();
  const list = new WorkList(
    work.viewer,
    "work",
    () => undefined,
    undefined,
    false,
  );
  try {
    expect(work.calls).toHaveLength(0);
    list.update(work.state, undefined);
    expect(work.calls).toHaveLength(1);
    list.update(work.state, ready.workId, false, false);
    work.calls[0]?.(ready, 20);
    await Bun.sleep(0);
    expect(list.root.dataset.workConfirmed).toBeUndefined();
    expect(list.root.querySelector("[data-work-id]")).toBeNull();
  } finally {
    list.dispose();
    work.viewer.dispose();
  }
});

test("an older hub still waits for the feed before asking for Work", async () => {
  const viewer = new LiveViewer(
    fixture((request, signal) =>
      request.kind === "viewer.hello"
        ? respond(request, "viewer.hello", hello)
        : pending(signal),
    ),
  );
  try {
    viewer.setActive(true);
    await until(viewer, (state) => state.phase === "catching-up");
    expect(workReadReady(viewer.state)).toBe(false);
    await expect(
      viewer.list({}, new AbortController().signal),
    ).rejects.toMatchObject({ code: "offline" });
  } finally {
    viewer.dispose();
  }
});

/** An open item whose reads a test answers by hand. The roster lists only
 * active work, so an item can leave it and still be read. */
async function openItem() {
  const work = delayedWork();
  const asked: { answer(serial: number): void; miss(): void }[] = [];
  spyOn(work.viewer, "show").mockImplementation(
    () =>
      new Promise((resolve, reject) =>
        asked.push({
          answer: (serial) =>
            resolve({
              ...scope,
              row: { ...ready, title: `Read at ${serial}` },
              activeAttempt: null,
              readPosition: { serial, atMs: work.state.now },
            }),
          miss: () => reject(new ViewerError("not-found")),
        }),
      ),
  );
  const view = new WorkDetail(work.viewer, {
    root: document.createElement("section"),
    update: () => undefined,
    dispose: () => undefined,
  } as unknown as WorkActions);
  const show = (state: LiveState) =>
    view.update(
      state.view
        ? { ...state, view: { ...state.view, activeWork: true } }
        : state,
      { section: "work", workId: ready.workId },
    );
  show(work.state);
  await untilDom(() => asked.length === 1);
  return {
    work,
    asked,
    show,
    text: () => view.root.textContent ?? "",
    [Symbol.dispose]() {
      view.dispose();
      work.viewer.dispose();
    },
  };
}

test("an open item that leaves the active list is read again and stays", async () => {
  using item = await openItem();
  const { work, asked, show, text } = item;
  show(work.feed(10, ready));
  asked[0]?.answer(12);
  await untilDom(() => text().includes("Read at 12"));
  show(work.feed(20, undefined));
  expect(text()).not.toContain("Read at 12");
  await untilDom(() => asked.length === 2);
  // Read before it left: the answer explains nothing, so the page asks again.
  asked[1]?.answer(15);
  await untilDom(() => asked.length === 3);
  expect(text()).not.toContain("Read at 15");
  asked[2]?.answer(21);
  await untilDom(() => text().includes("Read at 21"));
  show(work.feed(30, undefined));
  expect(text()).toContain("Read at 21");
});

test("a replacement snapshot without the open item has it read again", async () => {
  using item = await openItem();
  const { work, asked, show, text } = item;
  asked[0]?.answer(12);
  await untilDom(() => text().includes("Read at 12"));
  show(work.feed(20, undefined));
  await untilDom(() => asked.length === 2);
  asked[1]?.miss();
  await untilDom(() => text().includes("not-found"));
});

test("a replacement snapshot can refresh an open item with no storage write", async () => {
  using item = await openItem();
  const { work, asked, show, text } = item;
  const before = work.feed(10, undefined);
  const view = before.view;
  if (!view) throw new Error("Missing test snapshot");
  show(before);
  asked[0]?.answer(10);
  await untilDom(() => text().includes("Read at 10"));

  show({
    ...before,
    view: {
      ...view,
      cursor: "replacement",
      readPosition: { serial: 10, atMs: before.now + 1 },
    },
  });
  await untilDom(() => asked.length === 2);
  asked[1]?.miss();
  await untilDom(() => text().includes("not-found"));
});

test("a withdrawal of an item the feed never listed has it read again", async () => {
  using item = await openItem();
  const { work, asked, show, text } = item;
  show(work.feed(10, undefined));
  asked[0]?.answer(12);
  await untilDom(() => text().includes("Read at 12"));
  const { view, ...rest } = work.feed(20, undefined);
  if (!view) throw new Error("Missing test view");
  const removed = new Set([ready.workId]);
  const rowChanges = { from: "cursor-10", updated: new Set<string>(), removed };
  show({ ...rest, view: { ...view, rowChanges } });
  expect(text()).not.toContain("Read at 12");
  await untilDom(() => asked.length === 2);
});

test("an item that returned while its refusal was on the way is read again", async () => {
  using item = await openItem();
  const { work, asked, show, text } = item;
  show(work.feed(10, undefined));
  show(work.feed(20, ready));
  asked[0]?.miss();
  await untilDom(() => asked.length === 2, 1_000);
  asked[1]?.answer(21);
  await untilDom(() => text().includes("Read at 21"));
});

test("a newer feed row during work.show schedules one replacement read", async () => {
  const work = delayedWork();
  const fixed = {
    ...ready,
    workId: "work-7",
    title: "Current detail",
    evidenceRevision: 31,
  };
  const old = { ...fixed, title: "Earlier detail", evidenceRevision: 20 };
  const responses: ((row: ViewerRowUpdate, serial: number) => void)[] = [];
  spyOn(work.viewer, "show").mockImplementation(
    () =>
      new Promise((resolve) =>
        responses.push((row, serial) =>
          resolve({
            ...scope,
            row,
            activeAttempt: null,
            readPosition: { serial, atMs: work.state.now },
          }),
        ),
      ),
  );
  const view = new WorkDetail(work.viewer, {
    root: document.createElement("section"),
    update: () => undefined,
    dispose: () => undefined,
  } as unknown as WorkActions);
  const route = { section: "work", workId: fixed.workId } as const;
  try {
    view.update(work.state, route);
    await untilDom(() => responses.length === 1);
    view.update(work.feed(31, fixed), route);
    responses[0]?.(old, 20);
    await untilDom(() => responses.length === 2, 1000);
    responses[1]?.(fixed, 32);
    await untilDom(() => view.root.dataset.workConfirmed !== undefined);
    expect(view.root.textContent).toContain(fixed.title);
    expect(view.root.textContent).not.toContain(old.title);
  } finally {
    view.dispose();
    work.viewer.dispose();
  }
});

test("an epic withdraws a child whose linked issue moved to another epic", async () => {
  const work = delayedWork();
  const child = {
    epicId: "epic",
    trackerInstanceId: "github.com",
    namespace: "12345",
    issueId: "12",
    issueKey: "12",
    linkSource: "pr-body" as const,
  };
  const row = {
    ...ready,
    title: "Work linked to this epic",
    linkedIssues: [child],
  };
  const moved = { ...row, linkedIssues: [{ ...child, epicId: "another" }] };
  const epic = new EpicView(work.viewer, "epic");
  try {
    work.calls[0]?.(row, 20);
    await untilDom(() => epic.root.textContent?.includes(row.title) === true);
    epic.updateEpic(work.feed(30, moved));
    expect(epic.root.textContent).not.toContain(row.title);
    expect(work.calls).toHaveLength(2);
  } finally {
    epic.dispose();
    work.viewer.dispose();
  }
});

test("a newer replacement snapshot with a new epic child rereads the open epic", async () => {
  const work = delayedWork();
  const first = { ...ready, epicId: "epic", title: "First child" };
  const added = { ...first, workId: "epic-new-child", title: "A new child" };
  const epic = new EpicView(work.viewer, "epic");
  try {
    work.calls[0]?.(first, 20);
    await untilDom(() => epic.root.textContent?.includes(first.title) === true);
    epic.updateEpic(work.feed(30, added));
    expect(work.calls).toHaveLength(2);
    work.calls[1]?.(added, 31);
    await untilDom(() => epic.root.textContent?.includes(added.title) === true);
  } finally {
    epic.dispose();
    work.viewer.dispose();
  }
});

test("linked text and the recently done window still need the hub's scoped answer", () => {
  const linked = {
    trackerInstanceId: "github.com",
    namespace: "12345",
    issueId: "12",
    issueKey: "12",
    title: "Old text",
    linkSource: "pr-body" as const,
  };
  const old = { ...ready, linkedIssues: [linked] };
  const amended = { ...old, linkedIssues: [{ ...linked, title: "New text" }] };
  expect(sameWorkFilter({ titleContains: "Old text" }, old, amended)).toBe(
    false,
  );
  expect(sameWorkFilter({ query: "Old text" }, old, amended)).toBe(false);
  expect(sameWorkFilter({ includeRecentlyDone: true }, old, amended)).toBe(
    false,
  );
});

test("an older hub's epic drops and replaces an in-flight page when the feed changes", async () => {
  const work = delayedWork(false, false);
  const old = { ...ready, epicId: "epic", title: "Earlier child" };
  const newer = { ...old, title: "Current child" };
  const epic = new EpicView(work.viewer, "epic");
  try {
    expect(work.calls).toHaveLength(1);
    epic.updateEpic(work.feed(30, newer));
    expect(work.calls).toHaveLength(2);
    work.calls[1]?.(newer, 40);
    work.calls[0]?.(old, 20);
    await untilDom(() => epic.root.textContent?.includes(newer.title) === true);
    expect(epic.root.textContent).not.toContain(old.title);
  } finally {
    epic.dispose();
    work.viewer.dispose();
  }
});
