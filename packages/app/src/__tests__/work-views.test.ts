import { expect, spyOn, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { EpicView } from "../epic-view.ts";
import { LiveViewer, type LiveState } from "../live-viewer.ts";
import { WorkList } from "../work-list.ts";
import { ViewerError, ViewerProtocol } from "../protocol.ts";
import { browser } from "./binding.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, ready, scope, snapshot } from "./fixtures.ts";

useDocument();

const first = { ...ready, epicId: "epic", title: "First pull request" };
const second = {
  ...ready,
  workId: "w8",
  epicId: "epic",
  title: "Second pull request",
};

function setup(
  listed?: (pageCursor: string | undefined) => {
    items: ViewerRowUpdate[];
    page?: Partial<typeof snapshot.page>;
  },
) {
  const viewer = new LiveViewer(new ViewerProtocol(browser));
  const ids = new Map<string, ViewerRowUpdate>([
    [first.workId, first],
    [second.workId, second],
  ]);
  let state: LiveState = {
    authority: hello,
    view: {
      cursor: snapshot.cursor,
      streamSeq: snapshot.streamSeq,
      health: snapshot.health,
      rows: ids,
      inbox: new Map(),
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
  const starts: (string | undefined)[] = [];
  spyOn(viewer, "list").mockImplementation(async ({ pageCursor }) => {
    starts.push(pageCursor);
    if (listed) {
      const result = listed(pageCursor);
      return {
        ...scope,
        items: result.items,
        page: { ...snapshot.page, ...result.page },
      };
    }
    return {
      ...scope,
      items: [pageCursor ? second : first],
      page: {
        ...snapshot.page,
        hasMore: !pageCursor,
        nextCursor: pageCursor ? null : "page-two",
      },
    };
  });
  return {
    viewer,
    starts,
    get state() {
      return state;
    },
    batch(rows?: ReadonlyMap<string, ViewerRowUpdate>) {
      const current = state.view;
      if (!current) throw new Error("Missing test snapshot");
      state = {
        ...state,
        dataVersion: state.dataVersion + 1,
        view: {
          ...current,
          rows: rows ?? current.rows,
          health: { ...current.health, activeHosts: 1 },
        },
      };
      return state;
    },
  };
}

function control(root: HTMLElement, label: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")].find(
    (item) => item.textContent === label,
  );
  if (!found) throw new Error("Button unavailable");
  return found;
}

test("Work keeps the active keyset page across health and row updates", async () => {
  const fixture = setup();
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    const next = control(work.root, "Next");
    await until(() => !next.disabled);
    next.click();
    await until(() => !!work.root.textContent?.includes(second.title));
    work.update(fixture.batch(), undefined);
    expect(work.root.querySelector(".list-summary")?.textContent).toContain(
      "Page 2",
    );
    expect(fixture.starts).toEqual([undefined, "page-two"]);
    const rows = new Map(fixture.state.view?.rows);
    rows.set(second.workId, {
      ...second,
      title: "Updated second pull",
      evidenceRevision: 10,
    });
    work.update(fixture.batch(rows), undefined);
    await until(() => fixture.starts.length === 3);
    expect(fixture.starts.at(-1)).toBe("page-two");
    expect(work.root.textContent).toContain("Updated second pull");
  } finally {
    work.dispose();
  }
});

test("Work shows recently done list results outside the committed roster", async () => {
  const done: ViewerRowUpdate = {
    workId: "w9",
    repoId: "example/app",
    hostId: null,
    issueKey: "ENG-9",
    title: "Completed issue",
    state: "stopped",
    evidenceRevision: 2,
    updatedAtMs: NOW,
    workflowState: "done",
    closedAtMs: null,
  };
  const fixture = setup(() => ({
    items: [done],
    page: { hasMore: false, nextCursor: null, totalEstimate: 1 },
  }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    await until(() => fixture.starts.length === 1);
    expect(work.root.textContent).not.toContain("Completed issue");
    const recentlyDone = [...work.root.querySelectorAll("label")].find(
      (label) => label.textContent?.includes("Include recently done"),
    );
    const checkbox = recentlyDone?.querySelector("input");
    if (!checkbox) throw new Error("Recently done control unavailable");
    checkbox.checked = true;
    const form = work.root.querySelector("form");
    if (!form) throw new Error("Query form unavailable");
    form.requestSubmit();
    await until(() => work.root.textContent?.includes("Completed issue"));
  } finally {
    work.dispose();
  }
});

test("Work and Merge keep active list results outside the committed roster", async () => {
  const target = {
    forgeId: "forge",
    repoId: "example/app",
    pullId: "pull10",
    prNumber: 10,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    baseRef: "main",
    evidenceRevision: 11,
  };
  const title = "Server-listed active pull request";
  const active: ViewerRowUpdate = {
    ...ready,
    workId: "w10",
    prNumber: 10,
    title,
    evidenceRevision: 11,
    mergeTarget: target,
    approval: {
      target,
      sourceRevision: 11,
      observedAtMs: NOW,
      expiresAtMs: NOW + 600_000,
      coverage: "complete",
      forgeDecision: "approved",
      jigRequirement: "none",
      jigReason: "none",
      humanHeadApproval: "present",
      blockersComplete: true,
      approvalWait: "none",
    },
  };
  const fixture = setup(() => ({
    items: [active],
    page: { hasMore: false, nextCursor: null, totalEstimate: 1 },
  }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  const merge = new WorkList(fixture.viewer, "merge", () => undefined);
  try {
    await until(
      () =>
        work.root.textContent?.includes(title) === true &&
        merge.root.textContent?.includes(title) === true,
    );
    expect(work.root.textContent).toContain("Approval evidence stale");
    expect(merge.root.textContent).toContain("Approval evidence stale");
    expect(merge.root.textContent).toContain("Ready to merge");
  } finally {
    work.dispose();
    merge.dispose();
  }
});

test("Epic preserves loaded pages on health updates", async () => {
  const fixture = setup();
  const epic = new EpicView(fixture.viewer, "epic");
  try {
    const more = control(epic.root, "Load more");
    await until(() => !more.hidden && !more.disabled);
    more.click();
    await until(() => !!epic.root.textContent?.includes(second.title));
    epic.updateEpic(fixture.batch());
    expect(epic.root.textContent).toContain(first.title);
    expect(epic.root.textContent).toContain(second.title);
    expect(fixture.starts).toEqual([undefined, "page-two"]);
    const rows = new Map(fixture.state.view?.rows);
    rows.set(second.workId, {
      ...second,
      title: "Refreshed second page",
      evidenceRevision: 10,
    });
    epic.updateEpic(fixture.batch(rows));
    await until(
      () =>
        fixture.starts.length === 4 &&
        !epic.root.querySelector("[aria-busy='true']"),
    );
    expect(fixture.starts).toEqual([
      undefined,
      "page-two",
      undefined,
      "page-two",
    ]);
    expect(epic.root.textContent).toContain(first.title);
    expect(epic.root.textContent).toContain("Refreshed second page");
  } finally {
    epic.dispose();
  }
});

test("Epic renders readiness expiry on the same revision", async () => {
  const fixture = setup();
  const epic = new EpicView(fixture.viewer, "epic");
  try {
    await until(
      () =>
        epic.root.querySelector(".epic-work .tag")?.textContent ===
        "Ready to merge",
    );
    epic.updateEpic({ ...fixture.state, now: NOW + 600_000 });
    expect(epic.root.querySelector(".epic-work .tag")?.textContent).toBe(
      "Checking",
    );
  } finally {
    epic.dispose();
  }
});

test("Merge offers only its selectable readiness lanes", () => {
  const fixture = setup();
  const merge = new WorkList(fixture.viewer, "merge", () => undefined);
  try {
    const options = [...merge.root.querySelectorAll("select")].find(
      (select) =>
        select.parentElement?.querySelector("span")?.textContent ===
        "Merge readiness",
    );
    expect([...(options?.options ?? [])].map((option) => option.value)).toEqual(
      ["ready", "checking"],
    );
  } finally {
    merge.dispose();
  }
});

test("a plain list shows where each item is and asks for nothing more", () => {
  const { viewer, state, starts } = setup();
  const running: ViewerRowUpdate = {
    workId: "issue:1",
    repoId: "example/app",
    issueKey: "12",
    title: "Started issue",
    state: "running",
    workflowState: "backlogged",
    reason: "Attempt 1 is running.",
    evidenceRevision: 1,
    updatedAtMs: NOW,
  };
  const draft: ViewerRowUpdate = {
    workId: "pull:1",
    repoId: "example/app",
    prNumber: 13,
    title: "Draft result",
    state: "waiting",
    isDraft: true,
    evidenceRevision: 1,
    updatedAtMs: NOW,
  };
  const stopped: ViewerRowUpdate = {
    ...running,
    workId: "issue:2",
    state: "stopped",
    blockerKinds: ["stopped"],
  };
  const { view } = state;
  if (!view) throw new Error("Missing test snapshot");
  const list = new WorkList(viewer, "work", () => undefined);
  starts.length = 0;
  list.update(
    {
      ...state,
      dataVersion: 2,
      view: {
        ...view,
        listed: 3,
        rows: new Map(
          [running, draft, stopped].map((row) => [row.workId, row]),
        ),
      },
    },
    undefined,
  );
  expect(starts).toHaveLength(0);
  const rows = [...list.root.querySelectorAll(".work-row")];
  expect(
    rows.map((row) =>
      [...row.querySelectorAll(".tag")].map((tag) => tag.textContent),
    ),
  ).toEqual([
    ["Running", "Backlogged"],
    ["Waiting"],
    ["Stopped", "Backlogged"],
  ]);
  expect(rows[0]?.textContent).toContain("Attempt 1 is running.");
  expect(rows[1]?.textContent).toContain("Draft");
  expect(list.root.textContent).not.toMatch(/Dispatch|On a host/);
  expect(list.root.querySelector("form")?.hidden).toBe(true);
});

test("a Hub that refuses filters gets one question, and its feed fills the pages", async () => {
  const { viewer, batch } = setup();
  const rows = Array.from({ length: 110 }, (_, index) => ({
    ...second,
    workId: `w${index}`,
    title: `Pull request ${index}`,
    updatedAtMs: NOW - index,
  }));
  batch(new Map(rows.map((row) => [row.workId, row])));
  let filters = true;
  let asked = 0;
  Object.defineProperty(viewer, "filters", { get: () => filters });
  spyOn(viewer, "list").mockImplementation(() => {
    asked += 1;
    filters = false;
    return Promise.reject(new ViewerError("invalid-request"));
  });
  const list = new WorkList(viewer, "work", () => undefined);
  const titles = () =>
    [...list.root.querySelectorAll(".record-title")].map(
      (node) => node.textContent,
    );
  await until(() => list.root.querySelector("form")?.hidden === true);
  expect(titles()).toHaveLength(50);
  expect(list.root.textContent).not.toContain("unavailable");
  expect(titles()[0]).toBe("Pull request 0");
  control(list.root, "Next").click();
  expect(titles()).toEqual(rows.slice(50, 100).map((row) => row.title));
  control(list.root, "Next").click();
  expect(titles()).toEqual(rows.slice(100).map((row) => row.title));
  // Every later page went away, so the first one is shown.
  list.update(batch(new Map([[first.workId, first]])), undefined);
  expect(titles()).toEqual(["First pull request"]);
  expect(asked).toBe(1);
  list.dispose();
});
