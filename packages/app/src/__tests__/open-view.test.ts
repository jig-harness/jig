import { expect, spyOn, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { EpicView } from "../epic-view.ts";
import type { LiveState } from "../viewer-rules.ts";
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
          page: {
            hasMore: false,
            nextCursor: null,
            limit: 50,
            watermarkRevision: 10,
          },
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
    expect(viewer.openWork.allows("work.dispatch", payload)).toBe(true);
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

function delayedWork() {
  let state: LiveState = {
    authority: hello,
    phase: "catching-up",
    parallelWork: true,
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
            readPosition: { serial, atMs: state.now },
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
          readPosition: { serial, atMs: state.now },
          health: snapshot.health,
          inbox: new Map(),
          rowChanges: previous
            ? {
                from: previous.cursor,
                updated: new Set(row ? [row.workId] : []),
                removed: new Set(row ? [] : previous.rows.keys()),
              }
            : undefined,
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
        expect(work.calls).toHaveLength(1);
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
