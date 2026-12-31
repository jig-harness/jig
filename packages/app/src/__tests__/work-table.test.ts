// Scope: how Work looks at one item: its line in the table, the bar that finds
// it, the details beside it, and what both say where the Hub says nothing.
import { expect, jest, test } from "bun:test";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { createHash } from "node:crypto";
import type { ViewerRowUpdate, WorkListRequest } from "@jig/protocol/contract";
import { Frame, QuickLinks } from "../frame.ts";
import type { LiveState } from "../live-viewer.ts";
import { ViewerError } from "../protocol.ts";
import { passingMs, WorkDetail } from "../work-detail.ts";
import { WorkList } from "../work-list.ts";
import { paintWorkTable, tableRow } from "../work-table.ts";
import { h } from "../dom.ts";
import { until, useDocument } from "./dom.ts";
import { NOW, ready, scope, snapshot } from "./fixtures.ts";
import { writesFixture } from "./personal-fixtures.ts";
import { WorkActions } from "../work-actions.ts";

useDocument();

const issue: ViewerRowUpdate = {
  workId: "issue:1",
  repoId: "example/app",
  issueKey: "12",
  title: "Round the totals",
  url: "https://github.com/example/app/issues/12",
  state: "running",
  hostId: "host-1",
  reason: "Attempt 1 is running.",
  evidenceRevision: 3,
  updatedAtMs: NOW - 17 * 60_000,
};
const line = (row: ViewerRowUpdate, hosts = new Map<string, string>()) =>
  tableRow(row, { now: NOW, listed: false, hosts, selected: undefined });
const cell = (row: ViewerRowUpdate, name: string) =>
  line(row).querySelector(`.record-${name}`)?.textContent;

test("repainting an unchanged Work table keeps the mounted rows and focus", () => {
  const first = h("ul", "work-rows", line(issue));
  const panel = h("div", "", h("div", "table-head"), first);
  document.body.append(panel);
  const title = first.querySelector<HTMLElement>(".record-title");
  title?.focus();
  paintWorkTable(panel, h("ul", "work-rows", line(issue)), [
    h("div", "table-head"),
  ]);
  expect(panel.lastElementChild).toBe(first);
  expect(document.activeElement).toBe(title);

  const changed = h("ul", "work-rows", line({ ...issue, title: "New title" }));
  paintWorkTable(panel, changed, [h("div", "table-head")]);
  expect(panel.lastElementChild).toBe(changed);
  expect(panel.querySelector(".record-title")?.textContent).toBe("New title");
  expect(document.activeElement).toBe(changed.querySelector(".record-title"));
});

function visibleText(element: Element | null | undefined): string | undefined {
  const copy = element?.cloneNode(true) as Element | undefined;
  for (const part of copy?.querySelectorAll(".sr-only") ?? []) part.remove();
  return copy?.textContent ?? undefined;
}

test("a line names a priority only where one is set", () => {
  const said = (priority?: number | null) =>
    cell(
      { ...issue, ...(priority === undefined ? {} : { priority }) },
      "priority",
    );
  expect([undefined, null, 1, 2, 3, 4].map(said)).toEqual([
    "",
    "",
    "⇈ Urgent priority",
    "▴ High priority",
    "◆ Medium priority",
    "▾ Low priority",
  ]);
});

test("a line invents no diff or comments the Hub did not send", () => {
  expect([cell(issue, "diff"), cell(issue, "rounds")]).toEqual(["—", "—"]);
  const pull = { ...ready, additions: 14, deletions: 4, commentCount: 1 };
  expect(cell(pull, "diff")).toBe("Lines changed +14 −4");
  // How many threads are open is a separate fact, and it did not come.
  expect(cell(pull, "rounds")).toBe("1 comment? open");
});

type Rounds = NonNullable<ViewerRowUpdate["reviewRounds"]>;
const charted = (reviewRounds: Rounds) => {
  const shown = line({ ...ready, reviewRounds }).querySelector(
    ".record-rounds",
  );
  return {
    label: shown?.querySelector("svg")?.getAttribute("aria-label"),
    bars: [...(shown?.querySelectorAll("rect") ?? [])].map((bar) => [
      Number(bar.getAttribute("x")),
      bar.classList.contains("zero"),
    ]),
    text: shown?.textContent,
  };
};

test("a line draws a bar per round, a mark for a zero and a gap for an unread one", () => {
  const { label, bars, text } = charted({
    count: 4,
    newComments: [3, "absent", 0, 1],
    comments: 4,
    partial: true,
    openThreads: 2,
  });
  expect(label).toBe("New comments per round: 3, unread, 0, 1");
  expect(text).toBe("4 rounds. 4+ total · 2 open");
  const unit = 99 / 14;
  expect(bars).toEqual([
    [0, false],
    [2 * unit, true],
    [3 * unit, false],
  ]);
});

test("a line names the rounds it leaves out, and what is withheld or withdrawn", () => {
  const long = charted({
    count: 23,
    newComments: Array(20).fill(1),
    comments: 23,
    openThreads: 0,
    openThreadsRound: 21,
  });
  expect(long.label).toStartWith("New comments in the latest 20 of 23 rounds:");
  expect(long.bars).toHaveLength(20);
  expect(long.text).toBe("23 rounds. 23 total · 0 open at round 21");
  for (const state of ["withheld", "withdrawn"] as const) {
    const hidden = charted({
      count: 1,
      newComments: [state],
      comments: state,
      openThreads: state,
    });
    expect(hidden).toEqual({
      label: `New comments per round: ${state}`,
      bars: [],
      text: `1 round. Total ${state} · ? open`,
    });
  }
});

test("a line whose rounds are all unread keeps the figures the row has", () => {
  const unread = {
    count: 2,
    newComments: ["absent", "absent"],
    comments: "absent",
    openThreads: "absent",
  } satisfies Rounds;
  const row = { ...ready, commentCount: 5, unresolvedThreadCount: 1 };
  const withoutReviewPages = { ...row, reviewRounds: unread };
  expect(cell(withoutReviewPages, "rounds")).toBe(cell(row, "rounds"));
  expect(line(withoutReviewPages).querySelector(".round-spark")).toBeNull();
});

test("a line leads to both the pull request and its issue", () => {
  const links = (row: ViewerRowUpdate) =>
    [...line(row).querySelectorAll<HTMLElement>(".record-identity > *")]
      .slice(1)
      .map((node) => [node.textContent, node.getAttribute("href")]);
  expect(
    links({
      ...issue,
      linkedPulls: [
        {
          forgeId: "forge",
          pullId: "pull7",
          headSha: "a".repeat(40),
          baseSha: "b".repeat(40),
          baseRef: "main",
          evidenceRevision: 1,
          repoId: "example/app",
          prNumber: 7,
          state: "draft",
          linkSource: "dispatcher",
          url: "https://github.com/example/app/pull/7",
        },
      ],
    }),
  ).toEqual([
    ["PR #7", "https://github.com/example/app/pull/7"],
    ["Issue #12", issue.url ?? ""],
  ]);
  expect(links({ ...ready, issueKey: "ENG-5" })).toEqual([
    ["PR #7", null],
    ["ENG-5", null],
  ]);
  const url = "https://example.atlassian.net/browse/PROJ-1";
  expect(links({ ...issue, issueKey: "PROJ-1", url })).toEqual([
    ["PROJ-1", url],
  ]);
});

async function openList(first = issue) {
  const fixture = await writesFixture();
  fixture.rows(first, { ...ready, repoId: "example/site" });
  const asked: WorkListRequest["payload"][] = [];
  fixture.viewer.list = async (query) => {
    asked.push(query);
    const items = query.filter?.query === "nothing" ? [] : [first, ready];
    return { ...scope, items, page: snapshot.page };
  };
  const opened: (string | undefined)[] = [];
  const list = new WorkList(fixture.viewer, "work", (id) => opened.push(id));
  document.body.append(list.root);
  await until(() => asked.length === 1);
  list.update(fixture.state, undefined, true);
  await until(() => !!list.root.querySelector(".work-row"));
  return { fixture, list, asked, opened };
}

const choose = (control: HTMLSelectElement, value: string) => {
  control.value = value;
  control.dispatchEvent(new Event("change"));
};

test("the first item stands open until a person picks another", async () => {
  const { fixture, list, opened } = await openList();
  const marked = () =>
    list.root.querySelector(".work-row.selected .record-title")?.textContent;
  expect(opened.at(-1)).toBe(issue.workId);
  expect(marked()).toBe(issue.title);
  list.update(fixture.state, ready.workId, true);
  expect(marked()).toBe(ready.title);
  list.update(fixture.state, undefined, false);
  expect(marked()).toBeUndefined();
  list.dispose();
});

test("Work marks an account once Health says its provider", async () => {
  const { fixture, list } = await openList({ ...issue, agentAccount: "Cedar" });
  const mark = () =>
    list.root
      .querySelector(".account-name .provider-mark")
      ?.getAttribute("data-letters");
  expect(list.root.querySelector(".account-name")?.textContent).toBe("Cedar");
  expect(mark()).toBeUndefined();
  const { view } = fixture.state;
  if (!view) throw new Error("No view");
  const accounts = [
    {
      name: "Cedar",
      provider: "openai" as const,
      shared: false,
      readAtMs: null,
      windows: [],
      limitUntilMs: null,
    },
  ];
  list.update(
    {
      ...fixture.state,
      dataVersion: fixture.state.dataVersion + 1,
      view: { ...view, health: { ...view.health, accounts } },
    },
    undefined,
    true,
  );
  expect(mark()).toBe("OA");
  list.dispose();
});

test("the bar asks the Hub as a person types or chooses", async () => {
  const { list, asked } = await openList();
  const repository = list.root.querySelector<HTMLSelectElement>(
    "[aria-label='Repository']",
  );
  const order = list.root.querySelector<HTMLSelectElement>(
    "[aria-label='Sort order']",
  );
  const search = list.root.querySelector<HTMLInputElement>("[type=search]");
  if (!repository || !order || !search) throw new Error("No bar");
  expect([...repository.options].map(({ value }) => value)).toEqual([
    "",
    "example/app",
    "example/site",
  ]);
  choose(repository, "example/app");
  expect(asked.at(-1)?.filter).toEqual({ repoIds: ["example/app"] });
  expect(list.root.querySelector(".facet-count")?.textContent).toBe("");
  choose(order, "2");
  expect(asked.at(-1)?.sort?.[0]).toEqual({
    field: "updatedAtMs",
    direction: "asc",
  });
  search.value = "nothing";
  search.dispatchEvent(new Event("input"));
  // The list waits for a pause in typing first.
  await until(
    () => !!list.root.textContent?.includes("No matching work."),
    5_000,
  );
  const reset = [...list.root.querySelectorAll("button")].find(
    ({ textContent }) => textContent === "Reset filters",
  );
  reset?.click();
  expect(asked.at(-1)?.filter).toEqual({});
  expect([search.value, repository.value, order.value]).toEqual(["", "", "0"]);
  list.dispose();
});

test("an order of one's own does not pass for a named one", async () => {
  const { list, asked } = await openList();
  const form = list.root.querySelector("form");
  const order = list.root.querySelector<HTMLSelectElement>(
    "[aria-label='Sort order']",
  );
  const term = list.root.querySelector<HTMLSelectElement>(
    "[aria-label='Sort field 1']",
  );
  if (!form || !order || !term) throw new Error("No form");
  term.value = "prNumber";
  form.requestSubmit();
  expect(asked.at(-1)?.sort?.[0]?.field).toBe("prNumber");
  expect(order.value).toBe("");
  list.dispose();
});

test("the repository in the bar applies alone, whatever Filters names", async () => {
  const { list, asked } = await openList();
  const form = list.root.querySelector("form");
  const named = [...list.root.querySelectorAll("label")]
    .find(({ textContent }) => textContent === "Repositories")
    ?.querySelector("textarea");
  const repository = list.root.querySelector<HTMLSelectElement>(
    "[aria-label='Repository']",
  );
  if (!form || !named || !repository) throw new Error("No form");
  named.value = "example/other";
  form.requestSubmit();
  expect(asked.at(-1)?.filter?.repoIds).toEqual(["example/other"]);
  choose(repository, "example/app");
  expect(asked.at(-1)?.filter?.repoIds).toEqual(["example/app"]);
  list.dispose();
});

test("what is chosen while the Hub is away is asked once it is back", async () => {
  const { fixture, list, asked } = await openList();
  list.update(fixture.set({ phase: "offline" }), undefined);
  const repository = list.root.querySelector<HTMLSelectElement>(
    "[aria-label='Repository']",
  );
  if (!repository) throw new Error("No repositories");
  const before = asked.length;
  choose(repository, "example/site");
  expect(asked).toHaveLength(before);
  list.update(fixture.set({ phase: "live" }), undefined);
  await until(() => asked.at(-1)?.filter?.repoIds?.[0] === "example/site");
  list.dispose();
});

async function details(row: ViewerRowUpdate) {
  const fixture = await writesFixture();
  fixture.rows(row);
  fixture.hub.row = row;
  const view = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  const show = (state: LiveState = fixture.state) =>
    view.update(state, { section: "work", workId: row.workId });
  show();
  return { view, show, fixture };
}

test("the priorities have a column only while a line has one", async () => {
  const { fixture, list } = await openList();
  const results = () => list.root.querySelector(".results-panel");
  const first = () =>
    list.root.querySelector("[aria-label='Sort order'] option")?.textContent;
  const serve = async (row: ViewerRowUpdate) => {
    fixture.viewer.list = async () => ({
      ...scope,
      items: [row],
      page: snapshot.page,
    });
    list.update(fixture.rows(row), undefined);
    await until(() => results()?.getAttribute("aria-busy") === "false");
  };
  await serve({ ...issue, priority: null });
  expect(results()?.classList.contains("unranked")).toBe(true);
  expect(first()).toBe("Default order");
  await serve({ ...issue, priority: 1, evidenceRevision: 4 });
  expect(results()?.classList.contains("unranked")).toBe(false);
  expect(first()).toBe("Priority first");
  list.dispose();
});

test("passing over items quickly asks the Hub for the last one only", async () => {
  const rows = ["w1", "w2", "w3"].map((workId) => ({ ...issue, workId }));
  const fixture = await writesFixture();
  fixture.rows(...rows);
  const asked: string[] = [];
  const viewer = Object.create(fixture.viewer, {
    state: { value: fixture.state },
    show: {
      value: (workId: string) => {
        asked.push(workId);
        return new Promise(() => undefined);
      },
    },
  });
  const view = new WorkDetail(
    viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  // The rows pass on a clock of their own: a machine that stalls for longer
  // than the page waits would otherwise rest on a row nobody rested on.
  jest.useFakeTimers();
  try {
    /** The clock moves on, and the page gets its turn. */
    const passes = async (ms: number) => {
      jest.advanceTimersByTime(ms);
      for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    };
    for (const { workId } of rows) {
      view.update(fixture.state, { section: "work", workId });
      await passes(1);
    }
    // What the list already knows stands there at once.
    expect(view.root.querySelector("h2")?.textContent).toBe(issue.title);
    expect(asked).toEqual(["w1"]);
    await passes(500);
    expect(asked).toEqual(["w1", "w3"]);
  } finally {
    jest.useRealTimers();
    view.dispose();
  }
});

test("a removed row loses its approval controls immediately", async () => {
  const { view, show, fixture } = await details(issue);
  const preview = {
    commit: "a".repeat(40),
    title: "Work result",
    body: "Ready for review",
    files: ["README.md"],
    protectedFiles: [],
  };
  fixture.viewer.publication = async () => ({
    ...scope,
    attempt: 1,
    preview: {
      ...preview,
      digest: `sha256:${createHash("sha256").update(publicationPreviewBytes(preview)).digest("hex")}`,
    },
    canApprove: true,
    canWithdraw: false,
  });
  const button = () => view.root.querySelector(".publication-review button");
  show();
  await until(() => button() !== null);
  show(fixture.rows());
  try {
    expect(button()).toBeNull();
  } finally {
    view.dispose();
  }
});

test("the details say what the Hub does not report, and stay as opened", async () => {
  const { view, show, fixture } = await details(issue);
  expect(view.root.textContent).toContain(issue.reason ?? "");
  expect(view.root.querySelector(".eyebrow")?.textContent).toBe("example/app");
  expect(view.root.querySelector(".detail-back")?.textContent).toBe(
    "← All work",
  );
  const fold = () =>
    view.root.querySelector<HTMLDetailsElement>("details.detail-fold");
  expect(fold()?.querySelector("summary")?.textContent).toBe(
    "Time since pickup · Unknown",
  );
  const first = fold();
  if (!first) throw new Error("No fact");
  document.body.append(view.root);
  first.open = true;
  first.dispatchEvent(new Event("toggle"));
  show(fixture.set({ dataVersion: 9 }));
  expect(fold()).not.toBe(first);
  expect(fold()?.open).toBe(true);
  view.dispose();
});

test("the details lead to the epic of an item", async () => {
  const ref = (key: string) => ({
    trackerInstanceId: "github.com",
    namespace: "1001",
    issueId: key,
    issueKey: key,
  });
  const child = {
    ...issue,
    issueKey: "12",
    issueRef: ref("12"),
    parentIssueId: "40",
  };
  const parent: ViewerRowUpdate = {
    ...issue,
    workId: "w40",
    title: "Account access",
    issueKey: "40",
    issueRef: ref("40"),
  };
  const { view, show, fixture } = await details(child);
  const links = () =>
    [...view.root.querySelectorAll(".detail-links a")].map((node) => [
      node.textContent,
      node.getAttribute("href"),
    ]);
  show(fixture.rows(child));
  expect(links()).toEqual([]);
  show(fixture.rows(child, parent));
  expect(links()).toEqual([["Epic #40 Account access →", "#work/w40"]]);
  view.dispose();
});

const MINUTE = 60_000;
const started = { ...issue, agentStartedAtMs: NOW - 72 * MINUTE };
const report = (row: ViewerRowUpdate, hosts?: Map<string, string>) =>
  [...line(row, hosts).querySelectorAll(".record-report > *")].map(visibleText);

test("a line says how long the work runs or took, and how long it waits", () => {
  const times = (row: ViewerRowUpdate) =>
    ["elapsed", "time"].map((name) =>
      visibleText(line(row).querySelector(`.record-${name}`)),
    );
  expect(times(started)).toEqual(["Elapsed 1h 12m", undefined]);
  const done = { ...started, agentEndedAtMs: NOW - 49 * MINUTE };
  expect(times(done)).toEqual(["Elapsed 23m", undefined]);
  expect(
    times({
      ...done,
      state: "waiting",
      approvalAskedAtMs: NOW - 8 * MINUTE,
    }),
  ).toEqual(["Elapsed 23m", "8m"]);
  // A pull request says it as well.
  expect(
    times({ ...ready, agentStartedAtMs: NOW, agentEndedAtMs: NOW })[0],
  ).toBe("Elapsed <1m");
  // Nobody knows how long an agent worked that was lost, or when one started
  // before the Hub kept that.
  expect(times({ ...started, state: "checking" })).toEqual([
    "Elapsed —",
    undefined,
  ]);
  expect(times(issue)).toEqual(["Elapsed —", undefined]);
  expect(
    line(issue).querySelector(".record-elapsed .sr-only")?.textContent,
  ).toBe("Unknown");
  expect(
    line(started).querySelector(".record-elapsed .sr-only")?.textContent,
  ).toBe("1 hour 12 minutes");
});

test("a Work row shows the known run facts and leaves unknown ones out", () => {
  const row = {
    ...issue,
    agentModel: "sample-model",
    agentAccount: "Cedar",
    repairRounds: 2,
    lastContactAtMs: NOW - 3 * MINUTE,
  };
  expect(report(row)).toEqual([
    "Model sample-model",
    "Account Cedar",
    "Repair rounds 2",
    "Last contact 3m",
    "Last update 17m",
  ]);
  expect(report(issue)).toEqual(["Last update 17m"]);
  expect(report({ ...issue, repairRounds: 0 })).toEqual([
    "Repair rounds 0",
    "Last update 17m",
  ]);
});

test("a Work row marks the account with its provider where that is known", () => {
  const row = { ...issue, agentAccount: "Cedar" };
  const marked = (name: string) =>
    tableRow(row, {
      now: NOW,
      listed: false,
      hosts: new Map(),
      selected: undefined,
      accounts: [
        {
          name,
          provider: "openai",
          shared: false,
          readAtMs: null,
          windows: [],
          limitUntilMs: null,
        },
      ],
    }).querySelector(".record-report .provider-mark");
  expect(marked("Cedar")?.getAttribute("data-letters")).toBe("OA");
  expect(marked("Birch")).toBeNull();
});

test("the line below the columns holds only what the Hub reports", () => {
  expect(report(issue)).toEqual(["Last update 17m"]);
  const checked = { ...issue, ciStatus: "failed" } as const;
  expect(report(checked, new Map([["host-1", "Cedar"]]))).toEqual([
    "Machine Cedar",
    "Checks Failed",
    "Last update 17m",
  ]);
  expect(line(checked).querySelector(".record-report .bad")).not.toBeNull();
  const passed = { ...issue, ciStatus: "passed" } as const;
  expect(line(passed).querySelector(".record-report .bad")).toBeNull();
  expect(report({ ...issue, ciStatus: "unknown" })).toHaveLength(1);
});

test("the list and details show unknown for a visible older run that opened a pull request", async () => {
  const linkedIssue = {
    trackerInstanceId: "github.com",
    namespace: "12345",
    issueId: "12",
    issueKey: "12",
  };
  const opening = {
    ...ready,
    hostId: null,
    linkedIssues: [{ ...linkedIssue, linkSource: "dispatcher" }],
  } satisfies ViewerRowUpdate;
  expect(visibleText(line(opening).querySelector(".record-elapsed"))).toBe(
    "Elapsed —",
  );
  const { view } = await details(opening);
  expect(view.root.querySelector(".detail-fold summary")?.textContent).toBe(
    "Time since pickup · Unknown",
  );
  view.dispose();
  // One that only a text links to says nothing of a run.
  const { view: other } = await details({
    ...opening,
    linkedIssues: [{ ...linkedIssue, linkSource: "pr-body" }],
  });
  expect(other.root.querySelector(".detail-fold")).toBeNull();
  other.dispose();
});

test("the clock of a line and of the details goes on in place", async () => {
  const { fixture, list } = await openList();
  const half = { ...started, agentStartedAtMs: NOW - 72.5 * MINUTE };
  fixture.viewer.list = async () => ({
    ...scope,
    items: [half, ready],
    page: snapshot.page,
  });
  fixture.rows(half, ready);
  list.update(fixture.state, undefined, true);
  await until(() => !!list.root.querySelector(".record-elapsed .clock"));
  const clock = () => list.root.querySelector("[data-since]");
  // Its line is written anew only when the age of its last change moves on.
  const first = clock();
  expect(visibleText(first)).toBe("1h 12m");
  list.update({ ...fixture.state, now: NOW + MINUTE / 2 }, undefined, true);
  expect(visibleText(clock())).toBe("1h 13m");
  expect(clock()?.querySelector(".sr-only")?.textContent).toBe(
    "1 hour 13 minutes",
  );
  expect(clock()).toBe(first);
  list.dispose();

  const { view, show, fixture: other } = await details(started);
  await Bun.sleep(0);
  show();
  const summary = view.root.querySelector(".detail-fold summary");
  expect(visibleText(summary)).toBe("Time since pickup · 1h 12m");
  show({ ...other.state, now: NOW + MINUTE });
  expect(view.root.querySelector(".detail-fold summary")).toBe(summary);
  expect(visibleText(summary)).toBe("Time since pickup · 1h 13m");
  view.dispose();
});

test("the details keep the wait for approval apart from the agent's time", async () => {
  const { view } = await details({
    ...started,
    state: "waiting",
    agentEndedAtMs: NOW - 49 * MINUTE,
    approvalAskedAtMs: NOW - 8 * MINUTE,
  });
  expect(
    [...view.root.querySelectorAll(".detail-fold summary")].map(visibleText),
  ).toEqual(["Waiting for approval · 8m", "Time taken · 23m"]);
  view.dispose();
});

test("the tabs count what waits, and only Work is left without feeds", () => {
  const frame = new Frame(h("label"), "Ctrl K");
  const at = {
    section: "merge",
    workId: "w7",
    connection: { text: "Live", mark: "live" },
    listed: false,
    ready: 2,
    decisions: 1,
  } as const;
  const tabs = () =>
    [...frame.root.querySelectorAll<HTMLAnchorElement>("nav a")]
      .filter(({ hidden }) => !hidden)
      .map((tab) => tab.textContent);
  frame.update(at);
  expect(tabs()).toEqual([
    "Work",
    "Merge2 ready to merge",
    "Inbox1 item waiting",
    "Topics",
    "Queue",
    "Health",
  ]);
  expect(
    frame.root.querySelector("nav [aria-current]")?.getAttribute("href"),
  ).toBe("#merge");
  // The other list opens at the same item.
  expect(frame.root.querySelector("nav a")?.getAttribute("href")).toBe(
    "#work/w7",
  );
  frame.update({ ...at, decisions: 200, decisionsPartial: true });
  expect(tabs()).toContain(
    "Inbox200+ items shown. Some waiting items may be missing.",
  );
  frame.update({
    ...at,
    section: "account",
    listed: true,
    ready: 0,
    decisions: 0,
  });
  expect(tabs()).toEqual(["Work"]);
  expect(frame.root.querySelector("nav [aria-current]")).toBeNull();
  expect(frame.find.hidden).toBe(true);
});

test("the counts beside the title lead to what they count", () => {
  const quick = new QuickLinks();
  quick.update(3, 1, "#work/issue%3A1");
  expect(
    [...quick.root.querySelectorAll("a")].map((link) => [
      link.textContent,
      link.getAttribute("href"),
    ]),
  ).toEqual([
    ["3Ready to merge", "#merge"],
    ["1Open decisions", "#work/issue%3A1"],
  ]);
});

test("a line that grows older keeps the focus on its links", async () => {
  const { fixture, list } = await openList();
  const page = () => list.root.querySelector<HTMLElement>(".record-identity a");
  const first = page();
  first?.focus();
  list.update(fixture.set({ now: NOW + 120_000 }), undefined, true);
  expect(
    visibleText(list.root.querySelector(".record-report > :last-child")),
  ).toBe("Last update 19m");
  expect(page()).not.toBe(first);
  expect(document.activeElement).toBe(page());
  list.dispose();
});

async function delayedDetails() {
  const { view, show, fixture } = await details(issue);
  const reads: ((attempt: number, row?: ViewerRowUpdate) => void)[] = [];
  fixture.viewer.show = () =>
    new Promise((resolve) => {
      reads.push((activeAttempt, row = issue) =>
        resolve({ ...scope, row, activeAttempt }),
      );
    });
  const said = () => view.root.querySelector(".detail-body")?.textContent;
  return { view, show, fixture, reads, said };
}

test("the details keep what they showed while a change is read again", async () => {
  const { view, show, fixture, reads, said } = await delayedDetails();
  show(fixture.set({ dataVersion: 8 }));
  await until(() => reads.length === 1);
  reads[0]?.(2);
  await until(() => said()?.includes("Active attempt 2") ?? false);
  // Another line changing asks again; what stands above the facts stays put.
  show(fixture.set({ dataVersion: 9 }));
  await until(() => reads.length === 2);
  expect(said()).toContain("Active attempt 2");
  reads[1]?.(3);
  await until(() => said()?.includes("Active attempt 3") ?? false);
  // A change to the item itself leaves nothing of its last version shown.
  show(fixture.rows({ ...issue, evidenceRevision: 5 }));
  await until(() => reads.length === 3);
  expect(said()).not.toContain("Active attempt");
  reads[2]?.(4, { ...issue, evidenceRevision: 5 });
  await until(() => said()?.includes("Active attempt 4") ?? false);
  show(fixture.rows({ ...issue, evidenceRevision: 5, state: "stopped" }));
  expect(said()).not.toContain("Active attempt");
  view.dispose();
});

test("an item that the Hub was too busy to read is asked for again", async () => {
  const { view, show, fixture, said } = await delayedDetails();
  let reads = 0;
  fixture.viewer.show = async () => {
    reads += 1;
    if (reads === 1) throw new DOMException("late", "TimeoutError");
    return { ...scope, row: issue, activeAttempt: 2 };
  };
  // A direct link to an item that the feed does not carry.
  show({ ...fixture.rows({ ...issue, workId: "issue:2" }), scopeEpoch: 9 });
  await until(() => said()?.includes("Request timed out.") ?? false);
  await until(() => said()?.includes("Active attempt 2") ?? false, 6_000);
  expect(said()).not.toContain("unavailable");
  expect(reads).toBe(2);
  view.dispose();
}, 10_000);

test("only a failure that may pass is asked about again, ever later", () => {
  const lost = new TypeError("Connection dropped");
  expect([0, 1, 2, 3, 4, 5, 6].map((tries) => passingMs(lost, tries))).toEqual([
    3_000,
    6_000,
    12_000,
    24_000,
    48_000,
    60_000,
    undefined,
  ]);
  const limited = new ViewerError("rate-limited", undefined, 9_000);
  expect(passingMs(limited, 0)).toBe(9_000);
  for (const code of ["not-found", "outside-scope", "unauthorized"])
    expect(passingMs(new ViewerError(code), 0)).toBeUndefined();
});

test("a Hub that never answers is asked seven times, and only for the item open", async () => {
  const { view, show, fixture } = await delayedDetails();
  const asked: string[] = [];
  fixture.viewer.show = async (id: string) => {
    asked.push(id);
    throw new DOMException("late", "TimeoutError");
  };
  const later = globalThis.setTimeout;
  // A minute passes in a fifth of a second.
  const sped = (run: () => void, ms = 0) => later(run, ms / 300);
  globalThis.setTimeout = Object.assign(sped, later);
  try {
    show(fixture.set({ dataVersion: 8 }));
    await until(() => asked.length === 7, 3_000);
    await new Promise((resolve) => later(resolve, 400));
    expect(asked).toHaveLength(7);
    // An item left behind is not asked for again, and closing asks nothing.
    show(fixture.set({ dataVersion: 9 }));
    await until(() => asked.length === 8);
    view.update(fixture.state, { section: "work" });
    await new Promise((resolve) => later(resolve, 200));
    expect(asked).toHaveLength(8);
  } finally {
    globalThis.setTimeout = later;
    view.dispose();
  }
});

test("a feed change does not ask before the time the Hub named", async () => {
  const { view, show, fixture, said } = await delayedDetails();
  const asked: number[] = [];
  fixture.viewer.show = async () => {
    asked.push(performance.now());
    if (asked.length === 1) throw new ViewerError("hub-busy", undefined, 1_000);
    return { ...scope, row: issue, activeAttempt: 2 };
  };
  show(fixture.set({ dataVersion: 8 }));
  await until(() => asked.length === 1);
  await Bun.sleep(0);
  show(fixture.set({ dataVersion: 9 }));
  await until(() => said()?.includes("Active attempt 2") ?? false, 3_000);
  expect(asked).toHaveLength(2);
  expect((asked[1] ?? 0) - (asked[0] ?? 0)).toBeGreaterThanOrEqual(990);
  view.dispose();
}, 10_000);

test("a withdrawal clears open Work details even when the row was read separately", async () => {
  const { view, show, fixture, reads, said } = await delayedDetails();
  const other = { ...issue, workId: "issue:2", issueKey: "13" };
  const state = { ...fixture.rows(other), scopeEpoch: 1 };
  const current = state.view;
  if (!current) throw new Error("Missing test view");
  try {
    show(state);
    await until(() => reads.length === 1);
    reads[0]?.(2);
    await until(() => said()?.includes("Active attempt 2") === true);
    show({
      ...state,
      dataVersion: state.dataVersion + 1,
      view: {
        ...current,
        cursor: "withdrawn",
        rowChanges: {
          from: current.cursor,
          updated: new Set(),
          removed: new Set([issue.workId]),
        },
      },
    });
    expect(said()).toContain("Work details unavailable.");
    expect(said()).not.toContain(issue.title);
  } finally {
    view.dispose();
  }
});

test("a removed item stays hidden through later feed changes", async () => {
  const { view, show, fixture, reads, said } = await delayedDetails();
  show(fixture.rows(issue));
  await until(() => reads.length === 1);
  reads[0]?.(2);
  await until(() => said()?.includes("Active attempt 2") ?? false);
  show(fixture.set({}));
  await until(() => reads.length === 2);
  const other = { ...issue, workId: "issue:2", issueKey: "13" };
  show(fixture.rows(other));
  expect(said()).toContain("Work details unavailable.");
  show(fixture.rows({ ...other, title: "Another change" }));
  // The old Hub record is still readable after it has left the feed.
  reads[1]?.(2);
  await Promise.resolve();
  expect(said()).toContain("Work details unavailable.");
  view.dispose();
});

test("item and scope switches discard details and late replies", async () => {
  const { view, show, fixture, reads, said } = await delayedDetails();
  show(fixture.rows(issue));
  await until(() => reads.length === 1);
  reads[0]?.(2);
  await until(() => said()?.includes("Active attempt 2") ?? false);
  show(fixture.set({}));
  await until(() => reads.length === 2);
  show(fixture.set({ scopeEpoch: 1 }));
  expect(said()).not.toContain("Active attempt");
  reads[1]?.(3);
  await until(() => reads.length === 3);
  expect(said()).not.toContain("Active attempt");
  reads[2]?.(4);
  await until(() => said()?.includes("Active attempt 4") ?? false);
  const other = { ...issue, workId: "issue:2", issueKey: "13" };
  view.update(fixture.rows(issue, other), {
    section: "work",
    workId: other.workId,
  });
  expect(said()).not.toContain("Active attempt");
  await until(() => reads.length === 4);
  reads[3]?.(5, other);
  await until(() => said()?.includes("Active attempt 5") ?? false);
  view.dispose();
});

test("a review summary reads as the Markdown it is", async () => {
  const { view, show, fixture } = await details(issue);
  const thread = {
    threadId: "T1",
    threadRevision: 1,
    status: "open" as const,
    updatedAtMs: NOW,
  };
  fixture.viewer.show = async () => ({
    ...scope,
    row: issue,
    activeAttempt: 1,
    threads: [thread],
  });
  fixture.viewer.thread = async ({ workId, threadId }) => ({
    ...scope,
    threadId,
    workId,
    repoId: issue.repoId,
    threadRevision: 1,
    resolved: false,
    summary: "Drop `sum()`:\n\n```ts\nreturn 0;\n```",
  });
  show(fixture.set({ dataVersion: 8 }));
  const open = () =>
    view.root.querySelector<HTMLElement>('[data-focus="thread-T1"]');
  await until(() => open() !== null);
  open()?.click();
  const extra = ".extra-detail :is(code, .th-keyword)";
  await until(() => view.root.querySelector(extra) !== null);
  expect(
    [...view.root.querySelectorAll(extra)].map((part) => part.textContent),
  ).toEqual(["sum()", "return 0;", "return"]);
  view.dispose();
});
