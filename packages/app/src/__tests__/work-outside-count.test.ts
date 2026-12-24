import { expect, spyOn, test } from "bun:test";
import { LiveViewer, type LiveState } from "../live-viewer.ts";
import { ViewerProtocol } from "../protocol.ts";
import { WorkList } from "../work-list.ts";
import { browser } from "./binding.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, ready, scope, snapshot } from "./fixtures.ts";

useDocument();

test("Queue refreshes the outside-progress count on the live heartbeat", async () => {
  window.history.replaceState(null, "", "/#work?work=queue");
  window.localStorage.removeItem("jig-work-group");
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  let outside = 0;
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
  let calls = 0;
  spyOn(viewer, "list").mockImplementation(async () => {
    calls += 1;
    return {
      ...scope,
      items: [],
      page: {
        ...snapshot.page,
        hasMore: false,
        nextCursor: null,
        totalEstimate: 0,
      },
      groupCounts: { active: 0, pulls: 0, queue: 0, outsideProgress: outside },
    };
  });
  const work = new WorkList(viewer, "work", () => undefined);
  const button = () =>
    [...work.root.querySelectorAll("button")].find((item) =>
      item.textContent?.startsWith("In progress outside Jig"),
    );
  try {
    document.body.append(work.root);
    await until(
      () =>
        button()?.textContent === "In progress outside Jig (0)" &&
        !button()?.hidden,
    );
    expect(calls).toBe(1);
    outside = 1;
    state = { ...state, now: NOW + 15_000, dataVersion: 2 };
    work.update(state, undefined);
    await until(() => button()?.textContent === "In progress outside Jig (1)");
    expect(calls).toBe(2);
    work.update({ ...state, now: NOW + 20_000, dataVersion: 3 }, undefined);
    expect(calls).toBe(2);
  } finally {
    work.dispose();
    window.history.replaceState(null, "", "/");
  }
});
