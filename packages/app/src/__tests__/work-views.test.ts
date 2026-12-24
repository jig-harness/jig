import { expect, spyOn, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { EpicView } from "../epic-view.ts";
import { readKeptWork } from "../kept-work.ts";
import { LiveViewer, type LiveState } from "../live-viewer.ts";
import { WorkList } from "../work-list.ts";
import { ViewerError, ViewerProtocol } from "../protocol.ts";
import { BatchAssembly } from "../viewer-state.ts";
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
    feed(updates: ViewerRowUpdate[], removals: string[] = []) {
      const current = state.view;
      if (!current) throw new Error("Missing test snapshot");
      const streamSeq = current.streamSeq + 1;
      const view = new BatchAssembly(current).add({
        ...scope,
        cursor: `feed-${streamSeq}`,
        streamSeq,
        updates,
        removals,
      });
      if (!("rows" in view)) throw new Error("Incomplete batch");
      state = { ...state, view, dataVersion: state.dataVersion + 1 };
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

test("Work keeps the active keyset page across health updates and rereads unknown positions", async () => {
  let pageTwo = second;
  const fixture = setup((cursor) => ({
    items: [cursor ? pageTwo : first],
    page: { hasMore: !cursor, nextCursor: cursor ? null : "page-two" },
  }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    const next = control(work.root, "Next");
    await until(() => !next.disabled);
    next.click();
    await until(() => !!work.root.textContent?.includes(second.title));
    work.update(fixture.batch(), undefined);
    expect(work.root.querySelector(".list-summary")?.textContent).toContain(
      "1 item · Page 2",
    );
    expect(fixture.starts).toEqual([undefined, "page-two"]);
    pageTwo = {
      ...second,
      title: "Updated second pull",
      updatedAtMs: second.updatedAtMs + 1,
      evidenceRevision: 10,
    };
    work.update(fixture.feed([pageTwo]), undefined);
    await until(() => !!work.root.textContent?.includes(pageTwo.title));
    expect(fixture.starts).toHaveLength(3);
    expect(fixture.starts.at(-1)).toBe("page-two");
    expect(work.root.textContent).toContain("Updated second pull");
  } finally {
    work.dispose();
  }
});

test("Work retries a list read interrupted by page suspension", async () => {
  const fixture = setup();
  const read = spyOn(fixture.viewer, "list").mockImplementationOnce(
    (_query, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    const signal = read.mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(false);
    work.suspend();
    expect(signal?.aborted).toBe(true);
    work.update(
      { ...fixture.state, phase: "offline", current: false },
      undefined,
    );
    expect(read).toHaveBeenCalledTimes(1);
    work.update(fixture.state, undefined);
    expect(read).toHaveBeenCalledTimes(2);
    await until(() => work.root.textContent?.includes(first.title));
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

test("Everyone and epic pages refresh results beyond the active feed on a heartbeat", async () => {
  const outside = {
    ...second,
    workId: "outside",
    title: "Work outside the feed",
  };
  let rows = [outside];
  const fixture = setup(() => ({ items: rows }));
  window.localStorage.setItem("jig-work-scope", "everyone");
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  const epic = new EpicView(fixture.viewer, "epic");
  try {
    await until(() => work.root.textContent?.includes(outside.title));
    await until(() => epic.root.textContent?.includes(outside.title));
    const title = "Revised work outside the feed";
    rows = [{ ...outside, title }];
    const view = fixture.state.view;
    if (!view) throw new Error("Missing test snapshot");
    const state = {
      ...fixture.state,
      view: { ...view, activeWork: true as const },
      now: NOW + 20_000,
    };
    work.update(state, undefined);
    epic.updateEpic(state);
    await until(() => work.root.textContent?.includes(title));
    await until(() => epic.root.textContent?.includes(title));
    expect(fixture.starts).toHaveLength(4);
  } finally {
    window.localStorage.removeItem("jig-work-scope");
    work.dispose();
    epic.dispose();
  }
});

test("default Mine keeps listening to its active rows without querying on a heartbeat", async () => {
  const fixture = setup();
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    await until(() => work.root.textContent?.includes(first.title));
    const view = fixture.state.view;
    if (!view) throw new Error("Missing test snapshot");
    work.update(
      {
        ...fixture.state,
        view: { ...view, activeWork: true },
        now: NOW + 20_000,
      },
      undefined,
    );
    expect(fixture.starts).toHaveLength(1);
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
    expect(merge.root.querySelector(".merge-state")?.textContent).toBe("Ready");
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
      ["ready", "checking", "blocked"],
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
    ["Waiting", "Draft"],
    ["Stopped", "Backlogged"],
  ]);
  expect(list.root.textContent).not.toMatch(/Dispatch|On a host/);
  expect(list.root.querySelector("form")?.hidden).toBe(true);
});

test("a later page that has emptied gives way to the one before it", async () => {
  const pages = new Map<string | undefined, ViewerRowUpdate[]>([
    [undefined, [first]],
    ["page-two", [second]],
  ]);
  const { viewer, batch, starts } = setup((cursor) => ({
    items: pages.get(cursor) ?? [],
    page: cursor ? {} : { hasMore: true, nextCursor: "page-two" },
  }));
  const list = new WorkList(viewer, "work", () => undefined);
  const next = control(list.root, "Next");
  await until(() => !next.disabled);
  next.click();
  await until(() => !!list.root.textContent?.includes(second.title));
  pages.delete("page-two");
  list.update(batch(new Map([[first.workId, first]])), undefined);
  await until(() => !!list.root.textContent?.includes(first.title));
  expect(starts).toEqual([undefined, "page-two", "page-two", undefined]);
  expect(list.root.querySelector(".list-summary")?.textContent).toContain(
    "1 item",
  );
  list.dispose();
});

test("an empty first page says there is no open work, not that nothing matched", async () => {
  const { viewer } = setup(() => ({
    items: [],
    page: { hasMore: false, nextCursor: null, totalEstimate: 0 },
  }));
  const list = new WorkList(viewer, "work", () => undefined);
  await until(
    () =>
      !!list.root.textContent?.includes("No open work in your repositories."),
  );
  expect(list.root.querySelector(".list-summary")?.textContent).toStartWith(
    "0 items",
  );
  expect(control(list.root, "Next").hidden).toBe(true);
  list.dispose();
});

function workTitles(work: WorkList): (string | null)[] {
  return [
    ...work.root.querySelectorAll(".work-row .record-name a:first-child"),
  ].map((link) => link.textContent);
}

test("Work applies 100 feed updates without rereading or reordering the open page", async () => {
  const fixture = setup(() => ({ items: [first, second] }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    await until(() => workTitles(work).length === 2);
    for (let n = 1; n <= 100; n++) {
      const row = {
        ...second,
        title: `Updated ${n}`,
        updatedAtMs: second.updatedAtMs + n,
        evidenceRevision: second.evidenceRevision + n,
      };
      work.update(fixture.feed([row]), first.workId);
      await Promise.resolve();
      expect(workTitles(work)).toEqual([first.title, row.title]);
    }
    expect(fixture.starts).toHaveLength(1);
  } finally {
    work.dispose();
  }
});

test("Work drops a changed row from its filter before the list read answers", async () => {
  const visible = first;
  let results = [visible];
  const fixture = setup(() => ({ items: results }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    await until(() => workTitles(work).length === 1);
    const input = work.root.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    if (!input) throw new Error("Missing search input");
    input.value = first.title;
    work.root.querySelector("form")?.requestSubmit();
    await until(
      () => fixture.starts.length === 2 && workTitles(work).length === 1,
    );
    await Promise.resolve();
    results = [];
    work.update(
      fixture.feed([
        { ...visible, title: "Now outside the search", evidenceRevision: 20 },
      ]),
      first.workId,
    );
    expect(workTitles(work)).toEqual([]);
    expect(fixture.starts).toHaveLength(3);
    await until(
      () => work.root.textContent?.includes("No matching work.") === true,
    );
    expect(workTitles(work)).toEqual([]);
  } finally {
    work.dispose();
  }
});

test("Work drops a withdrawn list-only row while the replacement page is pending", async () => {
  const listed = { ...first, workId: "list-only", title: "Listed separately" };
  const fixture = setup(() => ({ items: [listed, second] }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    await until(() => workTitles(work).length === 2);
    work.update(fixture.feed([], [listed.workId]), second.workId);
    expect(workTitles(work)).toEqual([second.title]);
    expect(fixture.starts).toHaveLength(2);
  } finally {
    work.dispose();
  }
});

test("Work adds new results after rows already being read when a change needs a new page", async () => {
  const incoming = {
    ...first,
    workId: "incoming",
    title: "New result",
    updatedAtMs: first.updatedAtMs + 10,
  };
  let results = [first, second];
  const fixture = setup(() => ({ items: results }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    await until(() => workTitles(work).length === 2);
    results = [incoming, second, first];
    work.update(fixture.feed([incoming]), second.workId);
    await until(() => workTitles(work).length === 3);
    expect(fixture.starts).toHaveLength(2);
    expect(workTitles(work)).toEqual([
      first.title,
      second.title,
      incoming.title,
    ]);
    expect(work.root.querySelector("[aria-current=true]")?.textContent).toBe(
      second.title,
    );
  } finally {
    work.dispose();
  }
});

test("Work drops a pull request that becomes a draft when drafts are excluded", async () => {
  let results = [first];
  const fixture = setup(() => ({ items: results }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    await until(() => workTitles(work).length === 1);
    const draft = [...work.root.querySelectorAll("select")].find((menu) =>
      [...menu.options].some(
        (option) => option.textContent === "Exclude drafts",
      ),
    );
    if (!draft) throw new Error("Missing draft filter");
    draft.value = "false";
    work.root.querySelector("form")?.requestSubmit();
    await until(
      () =>
        work.root.querySelector(".results-panel")?.getAttribute("aria-busy") ===
        "false",
    );
    expect(fixture.starts).toHaveLength(2);
    results = [];
    work.update(
      fixture.feed([{ ...first, isDraft: true, evidenceRevision: 20 }]),
      first.workId,
    );
    expect(workTitles(work)).toEqual([]);
    expect(fixture.starts).toHaveLength(3);
  } finally {
    work.dispose();
  }
});

async function changedOrder() {
  const fixture = setup(() => ({ items: [first, second] }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  await until(() => workTitles(work).length === 2);
  work.update(
    fixture.feed([
      {
        ...second,
        updatedAtMs: second.updatedAtMs + 1,
        evidenceRevision: second.evidenceRevision + 1,
      },
    ]),
    undefined,
  );
  return { fixture, work };
}

test("Work offers to restore the chosen order and keeps rows still until pressed", async () => {
  const { fixture, work } = await changedOrder();
  try {
    expect(workTitles(work)).toEqual([first.title, second.title]);
    expect(work.root.querySelector(".work-order-note")?.textContent).toContain(
      "chosen order",
    );
    control(work.root, "Sort rows").click();
    expect(workTitles(work)).toEqual([second.title, first.title]);
    expect(work.root.querySelector(".work-order-note")).toBeNull();
    expect(fixture.starts).toHaveLength(1);
  } finally {
    work.dispose();
  }
});

test("Work restores the chosen order on a safe return", async () => {
  const { fixture, work } = await changedOrder();
  try {
    work.update(
      { ...fixture.state, phase: "offline", current: false },
      undefined,
    );
    work.restoreOnReturn();
    expect(workTitles(work)).toEqual([first.title, second.title]);
    work.update(fixture.state, undefined);
    expect(workTitles(work)).toEqual([second.title, first.title]);
    expect(fixture.starts).toHaveLength(1);
  } finally {
    work.dispose();
  }
});

test("Work waits for a successful page reading before restoring an uncertain order", async () => {
  const { fixture, work } = await changedOrder();
  try {
    spyOn(fixture.viewer, "list").mockRejectedValueOnce(new Error("No reply"));
    work.update(
      fixture.feed([{ ...first, workId: "new-work", evidenceRevision: 20 }]),
      undefined,
    );
    await until(
      () => !!work.root.textContent?.includes("Work results unavailable."),
    );
    expect(control(work.root, "Sort rows").disabled).toBe(true);
    work.restoreOnReturn();
    expect(workTitles(work)).toEqual([first.title, second.title]);
  } finally {
    work.dispose();
  }
});

test("Work keeps the display order after a return when the reader is in the list or starts interacting", async () => {
  for (const reason of ["scrolled", "interacting"]) {
    const { fixture, work } = await changedOrder();
    try {
      const panel = work.root.querySelector<HTMLElement>(".results-panel");
      if (!panel) throw new Error("Missing results panel");
      work.update(
        { ...fixture.state, phase: "offline", current: false },
        undefined,
      );
      work.restoreOnReturn();
      if (reason === "scrolled") {
        spyOn(panel, "getBoundingClientRect").mockReturnValue({
          ...panel.getBoundingClientRect(),
          top: -70,
        });
      } else {
        work.keepCurrentOrder();
      }
      work.update(fixture.state, undefined);
      expect(workTitles(work)).toEqual([first.title, second.title]);
      expect(work.root.querySelector(".work-order-note")).not.toBeNull();
    } finally {
      work.dispose();
    }
  }
});

test("Work keeps the display order after a return while a row or dialog is open", async () => {
  for (const open of ["row", "dialog", "filters"]) {
    const { fixture, work } = await changedOrder();
    const layer =
      open === "dialog"
        ? document.createElement("dialog")
        : document.createElement("button");
    if (open === "dialog") layer.setAttribute("open", "");
    else {
      layer.className = "filter-toggle";
      layer.setAttribute("aria-expanded", "true");
    }
    if (open !== "row") document.body.append(layer);
    try {
      work.update(
        { ...fixture.state, phase: "offline", current: false },
        undefined,
      );
      work.restoreOnReturn();
      work.update(fixture.state, open === "row" ? first.workId : undefined);
      expect(workTitles(work)).toEqual([first.title, second.title]);
    } finally {
      layer.remove();
      work.dispose();
    }
  }
});

test("Work keeps rows in place when the order line appears at the top", async () => {
  const fixture = setup(() => ({ items: [first, second] }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  document.body.append(work.root);
  const scroller = document.scrollingElement as HTMLElement;
  let scrollTop = 0;
  const scroll = spyOn(scroller, "scrollTop", "get").mockImplementation(
    () => scrollTop,
  );
  const setScroll = spyOn(scroller, "scrollTop", "set").mockImplementation(
    (value: number) => {
      scrollTop = value;
    },
  );
  const rect = spyOn(
    HTMLElement.prototype,
    "getBoundingClientRect",
  ).mockImplementation(function (this: HTMLElement) {
    const pushed =
      !!this.closest(".results-panel")?.querySelector(".work-order-note");
    const top = (pushed ? 128 : 100) - scrollTop;
    return { top, bottom: top + 40, left: 0, right: 300 } as DOMRect;
  });
  try {
    await until(() => workTitles(work).length === 2);
    work.update(
      fixture.feed([
        {
          ...second,
          updatedAtMs: second.updatedAtMs + 1,
          evidenceRevision: second.evidenceRevision + 1,
        },
      ]),
      undefined,
    );
    expect(work.root.querySelector(".work-order-note")).not.toBeNull();
    expect(scrollTop).toBe(28);
  } finally {
    rect.mockRestore();
    scroll.mockRestore();
    setScroll.mockRestore();
    work.root.remove();
    work.dispose();
  }
});

test("Work starts with active work and search can jump to another group", async () => {
  const { viewer } = setup();
  const calls: unknown[] = [];
  spyOn(viewer, "list").mockImplementation(async ({ filter }) => {
    calls.push(filter);
    const group = Reflect.get(filter ?? {}, "group");
    return {
      ...scope,
      items: group === "outside" ? [second] : [],
      page: {
        ...snapshot.page,
        hasMore: false,
        nextCursor: null,
        totalEstimate: 0,
      },
      groupCounts: {
        active: 0,
        pulls: 0,
        queue: 0,
        outsideProgress: filter?.query ? 1 : 0,
      },
    };
  });
  const list = new WorkList(viewer, "work", () => undefined);
  try {
    document.body.append(list.root);
    await until(
      () =>
        !!list.root.querySelector(
          'input[type="radio"][value="active"]:checked',
        ),
    );
    expect(calls).toEqual([{ group: "active", workScope: "mine" }]);
    const search = list.root.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    if (!search) throw new Error("Missing search");
    search.value = "second";
    search.dispatchEvent(new Event("input"));
    await until(
      () =>
        [...list.root.querySelectorAll("button")].some(
          (item) =>
            item.textContent === "In progress outside Jig (1)" && !item.hidden,
        ),
      1500,
    );
    control(list.root, "In progress outside Jig (1)").click();
    await until(() => workTitles(list).includes(second.title));
    expect(calls.at(-1)).toEqual({
      query: "second",
      group: "outside",
      workScope: "mine",
    });
    expect(new URLSearchParams(location.hash.split("?")[1]).get("work")).toBe(
      "outside",
    );
    expect(window.localStorage.getItem("jig-work-group")).toBe("active");
  } finally {
    list.dispose();
  }
});

test("the device accepts kept groups only from a hub that reports outside progress", () => {
  const page = {
    ...scope,
    items: [first],
    page: snapshot.page,
    groupCounts: { active: 1, pulls: 0, queue: 0 },
  };
  const grant = {
    ...scope,
    instanceId: hello.instanceId,
    principalId: hello.principalId,
  };
  const entry = {
    group: "active",
    scope: "mine",
    readAtMs: NOW,
    page,
  } as const;
  expect(
    readKeptWork({ identified: true, pages: [entry] }, grant, NOW),
  ).toBeUndefined();
  const updated = {
    ...entry,
    page: { ...page, groupCounts: { ...page.groupCounts, outsideProgress: 0 } },
  };
  expect(
    readKeptWork({ identified: true, pages: [updated] }, grant, NOW)?.pages,
  ).toEqual([updated]);
});

test("Work retries an older hub with the original list filter", async () => {
  const { viewer } = setup();
  const calls: unknown[] = [];
  spyOn(viewer, "list").mockImplementation(async ({ filter }) => {
    calls.push(filter);
    if (filter?.group) throw new ViewerError("invalid-request");
    return { ...scope, items: [first], page: snapshot.page };
  });
  const list = new WorkList(viewer, "work", () => undefined);
  try {
    await until(() => workTitles(list).includes(first.title));
    expect(calls).toEqual([{ group: "active", workScope: "mine" }, {}]);
    expect(list.root.querySelector<HTMLElement>(".work-groups")?.hidden).toBe(
      true,
    );
  } finally {
    list.dispose();
  }
});

test("Work keeps the selected group when history updates are refused", async () => {
  const { viewer, state } = setup();
  spyOn(viewer, "list").mockResolvedValue({
    ...scope,
    items: [],
    page: {
      ...snapshot.page,
      hasMore: false,
      nextCursor: null,
      totalEstimate: 0,
    },
    groupCounts: { active: 0, pulls: 0, queue: 0 },
  });
  const list = new WorkList(viewer, "work", () => undefined);
  const push = spyOn(window.history, "pushState").mockImplementation(() => {
    throw new Error("Address changes are unavailable");
  });
  try {
    await until(
      () => !!list.root.querySelector('input[value="active"]:checked'),
    );
    const queue = list.root.querySelector<HTMLInputElement>(
      'input[value="queue"]',
    );
    if (!queue) throw new Error("Missing Queue control");
    queue.checked = true;
    queue.dispatchEvent(new Event("change"));
    list.update(state, undefined);
    expect(queue.checked).toBe(true);
    expect(window.localStorage.getItem("jig-work-group")).toBe("queue");
  } finally {
    push.mockRestore();
    list.dispose();
  }
});

test("Work keeps an existing direct item link intact", () => {
  const path = "#work/issue%3Agithub.com%3A1001%3A123";
  window.history.replaceState(null, "", path);
  const { viewer } = setup();
  const list = new WorkList(viewer, "work", () => undefined);
  try {
    expect(location.hash).toBe(path);
  } finally {
    list.dispose();
  }
});

test("Queue takes the Hub's new pickup order when the feed refreshes it", async () => {
  window.history.replaceState(null, "", "/#work?work=queue");
  const fixture = setup();
  const updated = { ...second, title: "Now first in the queue" };
  let items = [first, second];
  spyOn(fixture.viewer, "list").mockImplementation(async () => ({
    ...scope,
    items,
    page: { ...snapshot.page, totalEstimate: 2 },
    groupCounts: { active: 0, pulls: 0, queue: 2 },
  }));
  const work = new WorkList(fixture.viewer, "work", () => undefined);
  try {
    await until(() => workTitles(work).length === 2);
    expect(workTitles(work)).toEqual([first.title, second.title]);
    items = [updated, first];
    work.update(fixture.feed([{ ...second, evidenceRevision: 10 }]), undefined);
    await until(() => workTitles(work).includes(updated.title));
    expect(workTitles(work)).toEqual([updated.title, first.title]);
  } finally {
    work.dispose();
    window.history.replaceState(null, "", "/");
    window.localStorage.removeItem("jig-work-group");
  }
});
