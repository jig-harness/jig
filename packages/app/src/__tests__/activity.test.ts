import { expect, spyOn, test } from "bun:test";
import type {
  HostCapacityEntry,
  ViewerRowUpdate,
  WorkListRequest,
} from "@jig/protocol/contract";
import { Activity } from "../activity.ts";
import { AIM_PX, aimed, TOUCH_AIM_PX } from "../day-tips.ts";
import { epicOfRow, epicsOf, findEpics } from "../epic-progress.ts";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerError } from "../protocol.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, ready, snapshot } from "./fixtures.ts";
import { minute, shared } from "./health-case.ts";

useDocument();

const ref = (number: number) => ({
  trackerInstanceId: "github.com",
  namespace: "1001",
  issueId: String(number),
  issueKey: String(number),
});
function issue(
  number: number,
  title: string,
  facts: Partial<ViewerRowUpdate> = {},
): ViewerRowUpdate {
  return {
    workId: `issue:github.com:1001:${number}`,
    repoId: "example/app",
    issueKey: String(number),
    issueRef: ref(number),
    title,
    state: "waiting",
    blockedBy: [],
    evidenceRevision: 1,
    updatedAtMs: NOW,
    ...facts,
  };
}
const part = (number: number, facts: Partial<ViewerRowUpdate> = {}) =>
  issue(number, `Part ${number}`, { parentIssueId: "1", ...facts });
const closed = (number: number, facts: Partial<ViewerRowUpdate> = {}) =>
  part(number, { state: "closed", workflowState: "done", ...facts });
const epic = issue(1, "Account access");

const metrics: NonNullable<HostCapacityEntry["metrics24h"]> = {
  completedAttempts: 6,
  failedAttempts: 3,
  abortedAttempts: 1,
  medianAttemptDurationMs: 26 * minute,
  slotUtilizationPct: 75.6,
};

function stateOf(
  rows: readonly ViewerRowUpdate[],
  hosts?: HostCapacityEntry[],
  more: object = {},
): LiveState {
  return {
    phase: "live",
    now: NOW,
    scopeEpoch: 1,
    authority: { ...hello, fleetScope: "all" },
    view: {
      rows: new Map(rows.map((row) => [row.workId, row])),
      inbox: new Map(),
      health: { ...snapshot.health, ...(hosts ? { hosts } : {}) },
      ...more,
    },
  } as unknown as LiveState;
}

type Answer = { items: ViewerRowUpdate[]; nextCursor?: string };
function open(
  state: LiveState,
  answer: (read: number) => Answer | Promise<Answer> = () => ({ items: [] }),
) {
  const asked: WorkListRequest["payload"][] = [];
  const letters = { on: true };
  const view = new Activity(
    {
      state,
      list: async (payload: WorkListRequest["payload"]) => {
        asked.push(payload);
        const { items, nextCursor = null } = await answer(asked.length);
        return { items, page: { nextCursor } };
      },
    } as unknown as LiveViewer,
    letters,
  );
  const said = (selector: string) =>
    [...view.root.querySelectorAll<HTMLElement>(selector)].map(
      (node) => node.textContent,
    );
  return { view, asked, said };
}
const panels = ({ root }: Activity) =>
  [...root.querySelectorAll<HTMLElement>(".act-panels > section")].map(
    ({ hidden }) => !hidden,
  );

test("an epic counts each visible part once, by where it stands", () => {
  const [found, ...others] = epicsOf([
    epic,
    closed(2, { blockedBy: [ref(5)] }),
    closed(3, { workflowState: "cancelled" }),
    part(4, { state: "running" }),
    part(5),
    part(6, { blockedBy: [ref(4)] }),
    part(7, { workflowState: "queued", blockedBy: [ref(2), ref(5)] }),
    // A pull request names an issue that has its own row, and one that has not.
    {
      ...ready,
      linkedIssues: [4, 8].map((number) => ({
        ...ref(number),
        parentIssueId: "1",
        linkSource: "pr-body" as const,
      })),
    },
  ]);
  expect(others).toEqual([]);
  expect(found?.name).toBe("Account access");
  expect(
    found?.children.map(({ issue, step }) => [issue.issueKey, step]),
  ).toEqual([
    ["2", "done"],
    ["3", "cancelled"],
    ["4", "in-progress"],
    ["5", "open"],
    ["6", "blocked"],
    ["7", "queued"],
    ["8", "unknown"],
  ]);
  expect(
    found?.waits.map(({ from, to }) => [from.issueKey, to.issueKey]),
  ).toEqual([
    ["4", "6"],
    ["5", "7"],
  ]);
  // Nothing says what the linked issue waits for.
  expect(found?.partialWaits).toBe(true);
});

test("an epic whose own issue closed stays while a part of it is open", () => {
  const [gone, ...others] = epicsOf([
    part(2),
    closed(3, { closedAtMs: NOW - minute }),
  ]);
  expect(others).toEqual([]);
  expect(gone).toMatchObject({
    name: "Epic #1",
    key: "#1",
    own: undefined,
    href: "#work/issue%3Agithub.com%3A1001%3A1",
  });
  expect(gone?.children.map(({ issue }) => issue.issueKey)).toEqual(["2", "3"]);
  // Nothing of it is left to do, and nobody can say what it was.
  expect(epicsOf([closed(3)])).toEqual([]);
  expect(epicsOf([part(3, { state: "closed" })])).toEqual([]);
  // A tracker's internal ID says nothing to a person, so a part speaks for it.
  const parentIssueId = "01234567-89ab-4def-8123-456789abcdef";
  expect(
    epicsOf([part(4, { parentIssueId })]).map(({ name, key }) => [name, key]),
  ).toEqual([["Parent of #4", "Parent of #4"]]);
});

test("an epic that the tracker names is called so, or by its own issue", () => {
  const named = [part(2, { epicId: "EPIC-4" }), part(3, { epicId: "EPIC-4" })];
  expect(epicsOf(named).map(({ name }) => name)).toEqual(["EPIC-4"]);
  // An equal key in another repository names something else.
  const other = issue(9, "Elsewhere", {
    issueKey: "EPIC-4",
    issueRef: { ...ref(9), namespace: "2002", issueKey: "EPIC-4" },
  });
  expect(epicsOf([...named, other]).map(({ name }) => name)).toEqual([
    "EPIC-4",
  ]);
  const own = issue(9, "Data import", {
    issueKey: "EPIC-4",
    issueRef: { ...ref(9), issueKey: "EPIC-4" },
  });
  expect(epicsOf([...named, own]).map(({ name }) => name)).toEqual([
    "Data import",
  ]);
});

test("epics of two trackers stay apart though their IDs are equal", () => {
  const other = part(3, {
    epicId: "EPIC-4",
    issueRef: { ...ref(3), trackerInstanceId: "linear.app" },
  });
  expect(
    epicsOf([part(2, { epicId: "EPIC-4" }), other]).map(
      ({ children }) => children.length,
    ),
  ).toEqual([1, 1]);
});

test("a dependency outside what the viewer sees leaves the list partial", () => {
  const { blockedBy, ...silent } = part(2);
  const partial = (row: ViewerRowUpdate) =>
    epicsOf([epic, row])[0]?.partialWaits;
  expect(blockedBy).toEqual([]);
  expect(partial(part(2))).toBe(false);
  expect(partial(silent)).toBe(true);
  const gone = part(2, { blockedBy: [ref(99)] });
  // The feed of GitHub issues drops one that closed, and nothing else.
  expect(partial(gone)).toBe(false);
  expect(partial({ ...gone, workId: "linear-2" })).toBe(true);
  // How this one ended is not told, so nobody is said to wait for it.
  const [found] = epicsOf([
    epic,
    issue(5, "Elsewhere", { state: "closed" }),
    part(2, { blockedBy: [ref(5)] }),
  ]);
  expect([found?.waits, found?.partialWaits]).toEqual([[], true]);
});

test("the steps no part is at are not named, and the closures are counted", async () => {
  const { view, asked, said } = open(stateOf([epic, part(2), part(3)]), () => ({
    items: [closed(4), closed(3)],
  }));
  expect(said(".act-note")).toEqual([
    "2visible childrenLoading recently closed work…",
  ]);
  await until(() => said(".act-key b").length === 2);
  expect(asked[0]?.filter).toEqual({
    workflowStates: ["done", "cancelled"],
    includeRecentlyDone: true,
  });
  // The feed still has #3 open, and it knows better than the list.
  expect(said(".act-note")).toEqual([
    "3visible childrenClosed in last 14 days included",
  ]);
  expect(said("section:last-child .act-key span")).toEqual([
    "Done 1",
    "Open 2",
  ]);
  expect(view.root.querySelectorAll(".act-blocks i")).toHaveLength(3);
  expect(panels(view)).toEqual([false, true]);
  view.dispose();
});

test("an issue that leaves the feed has its closure read again", async () => {
  const { view, asked, said } = open(
    stateOf([epic, part(2), part(3)]),
    (read) => ({ items: read > 1 ? [closed(3)] : [] }),
  );
  await until(() => said(".act-coverage")[0]?.includes("14 days") === true);
  view.update(stateOf([epic, part(2), part(3), part(4)]));
  expect(asked).toHaveLength(1);
  expect(said(".act-coverage")).toEqual(["Closed in last 14 days included"]);
  view.update(stateOf([epic, part(2), part(4)]));
  expect(asked).toHaveLength(2);
  // Until that read tells of it, the count is not whole.
  expect(said(".act-coverage")).toEqual(["Loading recently closed work…"]);
  await until(() => said(".act-note strong")[0] === "3");
  expect(said(".act-coverage")).toEqual(["Closed in last 14 days included"]);
  view.dispose();
});

test("a read that began before an issue closed does not complete the count", async () => {
  const second = Promise.withResolvers<Answer>();
  const { view, asked, said } = open(
    stateOf([epic, part(2), part(3)]),
    (read) => (read === 1 ? { items: [closed(4)] } : second.promise),
  );
  const told = () => [
    ...said(".act-coverage"),
    ...said(".epic-open .epic-part"),
  ];
  view.update(stateOf([epic, part(2)]));
  expect(asked).toHaveLength(1);
  // The next read begins as soon as the first one ends.
  await until(() => said(".act-note strong")[0] === "2");
  expect(asked).toHaveLength(2);
  expect(told()).toEqual(["Loading recently closed work…"]);
  second.resolve({ items: [closed(3), closed(4)] });
  await until(() => said(".act-note strong")[0] === "3");
  expect(told()).toEqual(["Closed in last 14 days included", "2/3 done"]);
  view.dispose();
});

test("closures that cannot all be read leave the count partial", async () => {
  const endless = open(stateOf([epic, part(2)]), (read) => ({
    items: [],
    nextCursor: `page-${read}`,
  }));
  await until(() => endless.said(".act-note b").length === 1);
  expect(endless.asked).toHaveLength(5);
  expect(endless.asked[1]?.pageCursor).toBe("page-1");
  expect(endless.said(".act-note")).toEqual([
    "1child loaded · partialSome recently closed work is missing",
  ]);
  endless.view.dispose();

  const refused = open(stateOf([epic, part(2)]), () => {
    throw new ViewerError("hub-busy");
  });
  await until(() => refused.said(".act-note b").length === 1);
  expect(refused.asked).toHaveLength(1);
  refused.view.dispose();
});

test("a refused read waits out its pause, though an issue closes meanwhile", async () => {
  const state = stateOf([epic, part(2), part(3)]);
  const { view, asked, said } = open(state, () => {
    throw new ViewerError("hub-busy");
  });
  // An issue leaves the feed while the read is still on its way.
  view.update(stateOf([epic, part(2)]));
  await until(() => said(".act-note b").length === 1);
  expect(asked).toHaveLength(1);
  view.update(stateOf([epic, part(2)]));
  view.update(stateOf([epic]));
  expect(asked).toHaveLength(1);
  // A connection made again starts afresh.
  view.update({ ...stateOf([epic]), phase: "offline" });
  view.update(stateOf([epic]));
  expect(asked).toHaveLength(2);
  view.dispose();
});

test("rows that move during a read have it made again, after a pause", async () => {
  const { view, asked, said } = open(stateOf([epic, part(2)]), (read) => {
    if (read === 1) throw new ViewerError("superseded");
    return { items: [closed(3)] };
  });
  const started = performance.now();
  await until(() => said(".act-note strong")[0] === "2", 5000);
  expect(performance.now() - started).toBeGreaterThan(400);
  expect(asked).toHaveLength(2);
  view.dispose();
});

test("rows that never rest leave the count partial", async () => {
  const { view, asked, said } = open(stateOf([epic, part(2)]), () => {
    throw new ViewerError("superseded");
  });
  expect(said(".act-coverage")).toEqual(["Loading recently closed work…"]);
  await until(() => said(".act-note b").length === 1, 8000);
  expect(asked).toHaveLength(4);
  view.dispose();
}, 10_000);

test("closures are read again each hour, as old ones drop out", async () => {
  const state = stateOf([epic, part(2)]);
  const { view, asked, said } = open(state, (read) => ({
    items: read > 1 ? [] : [closed(3)],
  }));
  await until(() => said(".act-note strong")[0] === "2");
  view.update({ ...state, now: NOW + 59 * minute });
  expect(asked).toHaveLength(1);
  view.update({ ...state, now: NOW + 60 * minute });
  expect(asked).toHaveLength(2);
  await until(() => said(".act-note strong")[0] === "1");
  view.dispose();
});

test("a page that comes back reads what the browser cut short", async () => {
  const state = stateOf([epic, part(2)]);
  const { view, asked, said } = open(state, () => ({ items: [closed(3)] }));
  // The browser freezes the page, and wakes the same one.
  view.dispose();
  view.update(state);
  expect(asked).toHaveLength(2);
  await until(() => said(".act-note strong")[0] === "2");
  // What closed while the connection was away never shows as a lost row.
  view.update({ ...state, phase: "offline" });
  expect(said(".act-coverage")).toEqual(["Closed in last 14 days included"]);
  view.update(state);
  expect(asked).toHaveLength(3);
  expect(said(".act-coverage")).toEqual(["Loading recently closed work…"]);
  await until(() => said(".act-coverage")[0]?.includes("14 days") === true);
  view.dispose();
});

test("the epic with the most left to do stands first", () => {
  const second = issue(50, "Data import");
  const left = [51, 52].map((number) =>
    issue(number, "Read it", { parentIssueId: "50" }),
  );
  const { view, said } = open(stateOf([epic, part(2), second, ...left]));
  expect(said(".act-note strong")).toEqual(["2"]);
  expect(said(".epic-open .epic-name")).toEqual(["Data import"]);
  view.dispose();
});

test("a lost connection ends the read, and the next one asks again", async () => {
  const state = stateOf([epic, part(2)]);
  const { view, asked, said } = open(state, () => ({ items: [closed(3)] }));
  view.update({ ...state, phase: "offline" });
  expect(asked).toHaveLength(1);
  view.update(state);
  expect(asked).toHaveLength(2);
  await until(() => said(".act-note strong")[0] === "2");
  view.dispose();
});

test("an epic with many parts gets one bar for each step", () => {
  const parts = Array.from({ length: 61 }, (_, index) =>
    part(index + 2, index ? {} : { state: "running" }),
  );
  const { view } = open(stateOf([epic, ...parts]));
  expect(
    [...view.root.querySelectorAll<HTMLElement>(".act-blocks i")].map(
      ({ dataset, style }) => [dataset.kind, style.flexGrow],
    ),
  ).toEqual([
    ["in-progress", "1"],
    ["open", "60"],
  ]);
  view.dispose();
});

test("the chosen epic stays chosen while others come and go", () => {
  const second = issue(50, "Data import");
  const child = issue(51, "Read it", { parentIssueId: "50" });
  const { view, said } = open(stateOf([epic, part(2), part(3), second, child]));
  expect(said(".act-note strong")).toEqual(["2"]);
  expect(said("[role=option] strong")).toEqual([]);
  view.pickEpic();
  expect(said("[role=option] strong")).toEqual([
    "Account access",
    "Data import",
  ]);
  view.root.querySelectorAll<HTMLElement>("[role=option]")[1]?.click();
  expect(view.root.querySelector<HTMLElement>(".epic-menu")?.hidden).toBe(true);
  expect(said(".act-note strong")).toEqual(["1"]);
  view.update(stateOf([epic, part(2), part(3), part(4), second, child]));
  expect(said(".act-note strong")).toEqual(["1"]);
  view.update(stateOf([epic, part(2), part(3), part(4)]));
  expect(said(".act-note strong")).toEqual(["3"]);
  view.dispose();
});

const data = issue(50, "Data import", { repoId: "example/web", priority: 2 });
const read = issue(51, "Read it", {
  parentIssueId: "50",
  repoId: "example/web",
});

test("an epic is found by name, ID or repository, or by an issue in it", () => {
  const epics = epicsOf([epic, part(2), part(5), data, read]);
  const found = (text: string) =>
    findEpics(epics, text).map(({ epic: { name }, child }) =>
      child ? `${name} has ${child.issueKey}` : name,
    );
  expect(found(" ")).toEqual(["Account access", "Data import"]);
  expect(found("IMPORT data")).toEqual(["Data import"]);
  expect(found("example/web")).toEqual(["Data import"]);
  expect(found("50")).toEqual(["Data import"]);
  // Its own ID comes before the epics that only hold those digits.
  const [first] = findEpics(
    epicsOf([
      issue(11, "A first one"),
      part(3, { parentIssueId: "11" }),
      epic,
      part(2),
    ]),
    "#1",
  );
  expect(first?.epic.name).toBe("Account access");
  expect(found("51")).toEqual(["Data import has 51"]);
  expect(found("5")).toEqual(["Data import", "Account access has 5"]);
  // The epic's own text may hold the ID of an issue in it.
  const release = findEpics(epicsOf([issue(1, "Release 51"), part(51)]), "51");
  expect(release.map(({ child }) => child?.issueKey)).toEqual(["51"]);
  expect(found("nothing")).toEqual([]);
});

test("the menu of epics is worked from its field", async () => {
  const { view, said } = open(stateOf([epic, part(2), part(3), data, read]));
  document.body.append(view.root);
  const field = view.root.querySelector<HTMLInputElement>(".epic-find input");
  const opener = view.root.querySelector<HTMLElement>(".epic-open");
  const menu = view.root.querySelector<HTMLElement>(".epic-menu");
  if (!field || !opener || !menu) throw new Error("No menu of epics");
  const press = (key: string) =>
    field.dispatchEvent(
      new window.KeyboardEvent("keydown", { key, bubbles: true }),
    );
  const active = () => said(".active strong");
  const pressed = (node: Element | null) =>
    !node?.dispatchEvent(
      new window.Event("mousedown", { bubbles: true, cancelable: true }),
    );
  expect(pressed(opener)).toBe(false);
  opener.click();
  expect(document.activeElement).toBe(field);
  expect(opener.getAttribute("aria-expanded")).toBe("true");
  expect(active()).toEqual(["Account access"]);
  // Only the field takes the focus while the menu is open.
  expect([opener, menu.querySelector("li"), field].map(pressed)).toEqual([
    true,
    true,
    false,
  ]);
  press("ArrowDown");
  press("ArrowDown");
  expect(active()).toEqual(["Data import"]);
  const id = field.getAttribute("aria-activedescendant");
  expect(menu.querySelector(".active")?.id).toBe(id ?? "none");
  press("Escape");
  expect([menu.hidden, document.activeElement]).toEqual([true, opener]);
  expect(said(".epic-name")).toEqual(["Account access"]);

  opener.click();
  field.value = "51";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  expect(said(".epic-about").at(-1)).toBe("Has #51 Read it");
  expect(active()).toEqual(["Data import"]);
  // New reports leave what a person typed, and where they are.
  const scroll = spyOn(HTMLElement.prototype, "scrollIntoView");
  try {
    view.update(stateOf([epic, part(2), data, read]));
    expect(scroll).not.toHaveBeenCalled();
  } finally {
    scroll.mockRestore();
  }
  expect([field.value, ...active()]).toEqual(["51", "Data import"]);
  press("Enter");
  expect([menu.hidden, document.activeElement]).toEqual([true, opener]);
  expect(said(".epic-name")).toEqual(["Data import"]);

  opener.click();
  field.value = "nothing";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  expect(menu.querySelector("p")?.hidden).toBe(false);
  press("Enter");
  expect(menu.hidden).toBe(false);
  view.dispose();
});

test("an epic shows its repository, ID, rank and share, once all is counted", async () => {
  const { view, said } = open(stateOf([data, read]), () => ({
    items: [
      issue(52, "Write it", {
        parentIssueId: "50",
        repoId: "example/web",
        state: "closed",
        workflowState: "done",
      }),
      issue(53, "Drop it", {
        parentIssueId: "50",
        repoId: "example/web",
        state: "closed",
        workflowState: "cancelled",
      }),
    ],
  }));
  expect(said(".epic-open .epic-part")).toEqual([]);
  expect(said(".act-about > *")).toEqual([
    "example/web",
    "#50",
    "▴ High priority",
    "Open epic →",
  ]);
  expect(view.root.querySelector(".act-about a")?.getAttribute("href")).toBe(
    "#work/issue%3Agithub.com%3A1001%3A50",
  );
  await until(() => said(".epic-open .epic-part").length > 0);
  expect(said(".epic-open .epic-part")).toEqual(["1/2 done"]);
  expect(view.root.querySelectorAll(".epic-open .repo-icon")).toHaveLength(1);
  view.dispose();
});

test("a record leads to its epic, itself or by its issue", () => {
  const rows = [data, read, part(2)];
  const named = (row: ViewerRowUpdate) => {
    const { name, key, href } = epicOfRow(row, rows) ?? {};
    return [name, key, href];
  };
  const href = "#work/issue%3Agithub.com%3A1001%3A50";
  expect(named(read)).toEqual(["Data import", "#50", href]);
  const pull: ViewerRowUpdate = {
    ...ready,
    linkedIssues: [
      { ...ref(2), parentIssueId: "1", linkSource: "tracker" },
      { ...ref(51), parentIssueId: "50", linkSource: "tracker" },
    ],
  };
  expect(named(pull)).toEqual(["Data import", "#50", href]);
  // The epic's issue may have no row, and be known only by a pull request.
  const closes: ViewerRowUpdate = {
    ...ready,
    linkedIssues: [{ ...ref(1), title: "Access", linkSource: "tracker" }],
  };
  const known = epicOfRow(part(2), [closes, part(2)]);
  expect(known?.href).toBe("#work/issue%3Agithub.com%3A1001%3A1");
  // A parent out of sight has only an ID, which says nothing.
  expect(epicOfRow(part(2), rows)).toBeUndefined();
  const { issueRef: _, ...bare } = part(2, { epicId: "EPIC-4" });
  expect(epicOfRow(bare, rows)?.href).toBe("#epic/EPIC-4");
  expect(named(part(2, { epicId: "EPIC-4" }))).toEqual([
    "EPIC-4",
    "EPIC-4",
    "#epic/EPIC-4",
  ]);
});

test("selecting a different item follows its epic and respects a manual pick", async () => {
  const unrelated = issue(22, "Unrelated");
  const second = issue(10, "Data export");
  const exporting = issue(11, "Export invoice", { parentIssueId: "10" });
  const linked = {
    ...ready,
    linkedIssues: [{ ...ref(11), linkSource: "pr-body" as const }],
  };
  const state = stateOf([
    epic,
    part(2),
    part(3),
    second,
    exporting,
    unrelated,
    linked,
  ]);
  const { view, said } = open(state, () => ({ items: [closed(4)] }));
  try {
    await until(() => !!view.root.querySelector(".epic-part"));
    expect(said(".epic-name")).toEqual(["Account access"]);
    view.update(state, linked.workId);
    expect(said(".epic-name")).toEqual(["Data export"]);
    view.pickEpic();
    view.root.querySelector<HTMLElement>(".epic-list li")?.click();
    expect(said(".epic-name")).toEqual(["Account access"]);
    view.update({ ...state, now: NOW + 1000 }, linked.workId);
    view.update(state, unrelated.workId);
    expect(said(".epic-name")).toEqual(["Account access"]);
    view.update(state, exporting.workId);
    expect(said(".epic-name")).toEqual(["Data export"]);
    view.update(state, epic.workId);
    expect(said(".epic-name")).toEqual(["Account access"]);
  } finally {
    view.dispose();
  }
});

test("Work follows a parent in another repository despite an equal local number", async () => {
  const across = (number: number, title: string) =>
    issue(number, title, {
      workId: `issue:github.com:2002:${number}`,
      repoId: "example/web",
      issueRef: { ...ref(number), namespace: "2002" },
    });
  const parent = across(1, "Web access");
  const child = issue(11, "Integrate access", {
    parentIssueRef: { ...ref(1), namespace: "2002" },
  });
  const done = {
    ...across(12, "Shipped access"),
    parentIssueId: "1",
    state: "closed" as const,
    workflowState: "done" as const,
  };
  const state = stateOf([epic, part(2), part(3), parent, child]);
  const { view, said } = open(state, () => ({ items: [done] }));
  try {
    expect(said(".epic-name")).toEqual(["Account access"]);
    view.update(state, child.workId);
    expect(said(".epic-name")).toEqual(["Web access"]);
    await until(() => said(".epic-open .epic-part")[0] === "1/2 done");
    view.pickEpic();
    view.root.querySelector<HTMLElement>(".epic-list li")?.click();
    expect(said(".epic-name")).toEqual(["Account access"]);
    view.update({ ...state, now: NOW + 1000 }, child.workId);
    expect(said(".epic-name")).toEqual(["Account access"]);
  } finally {
    view.dispose();
  }
});

test("each machine shows attempts and slot use, and timestamps missing figures", () => {
  const { view, said } = open(
    stateOf(
      [],
      [
        {
          ...shared,
          displayName: "Cedar",
          metrics24h: { ...metrics, medianAttemptDurationMs: null },
        },
        {
          ...shared,
          displayName: "Elm",
          metrics24h: { ...metrics, slotUtilizationPct: null },
        },
        {
          ...shared,
          displayName: "Pine",
          status: "offline",
          lastSeenAtMs: NOW - 32 * minute,
        },
      ],
    ),
  );
  try {
    expect(panels(view)).toEqual([true, false]);
    expect(view.root.querySelector("select")).toBeNull();
    expect(said(".act-row")[0]).toContain("76%");
    expect(said(".act-row")[1]).toContain("Slot use unavailable");
    expect(said(".act-row")[2]).toContain("No figures in window since");
    expect(
      view.root.querySelector(".act-row time")?.getAttribute("datetime"),
    ).toBe(new Date(NOW - 24 * 60 * minute).toISOString());
    const parts = [
      ...view.root.querySelectorAll(".act-seg[data-tip], .act-single"),
    ];
    expect(parts.map((part) => part.getAttribute("aria-label"))).toEqual([
      "Completed: 6 attempts on Cedar ended with a result in the last 24 hours.",
      "Failed: 3 attempts on Cedar ended with an error in the last 24 hours.",
      "Aborted: 1 attempt on Cedar was stopped before it finished in the last 24 hours.",
      "Slot use: on average 76% of Cedar's slots ran an attempt in the last 24 hours.",
      "Completed: 6 attempts on Elm ended with a result in the last 24 hours.",
      "Failed: 3 attempts on Elm ended with an error in the last 24 hours.",
      "Aborted: 1 attempt on Elm was stopped before it finished in the last 24 hours.",
    ]);
    expect(said("details li")[0]).toContain("Cedar · Duration unavailable");
  } finally {
    view.dispose();
  }
});

test("a machine with no figures still appears, and a Hub without feeds has no activity", () => {
  const { view } = open(stateOf([issue(2, "Alone")], [{ ...shared }]));
  expect(view.root.hidden).toBe(false);
  view.dispose();
  const bare = open(stateOf([epic, part(2)], undefined, { listed: 2 }));
  expect(bare.view.root.hidden).toBe(true);
  expect(bare.asked).toHaveLength(0);
  bare.view.dispose();
});

test("a narrow page folds the panels under a button that says what it opens", () => {
  const { view } = open(stateOf([epic, part(2)]));
  const toggle = view.root.querySelector("button");
  expect(toggle?.textContent).toBe("Epic progress");
  expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  toggle?.click();
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(
    view.root.querySelector<HTMLElement>(".act-panels")?.dataset.open,
  ).toBe("true");
  view.dispose();
});

const hosts = [
  {
    ...shared,
    hostId: "c".repeat(32),
    displayName: "Cedar",
    metrics24h: metrics,
  },
  { ...shared, hostId: "d".repeat(32), displayName: "Pine" },
];
const figures = (view: Activity) => [
  ...view.root.querySelectorAll<HTMLElement>(".act-chart [data-tip]"),
];
const popover = (view: Activity) =>
  view.root.querySelector<HTMLElement>(".act-pop");

test("the empty attempts bar explains a measured zero", () => {
  const { view } = open(
    stateOf(
      [],
      [
        {
          ...shared,
          displayName: "Cedar",
          metrics24h: {
            ...metrics,
            completedAttempts: 0,
            failedAttempts: 0,
            abortedAttempts: 0,
            slotUtilizationPct: 0,
          },
        },
      ],
    ),
  );
  try {
    const empty = view.root.querySelector(".act-measure button[data-tip]");
    expect(empty?.tagName).toBe("BUTTON");
    expect(empty?.getAttribute("aria-label")).toBe(
      "Attempts: 0 attempts ended on Cedar in the last 24 hours.",
    );
    expect(empty?.querySelector(".act-seg")).toBeNull();
    expect(empty?.querySelector(".act-count")?.textContent).toBe("0");
  } finally {
    view.dispose();
  }
});

test("every figure of the last day says what it is, in one place, and the legend is gone", () => {
  const { view } = open(stateOf([], hosts));
  document.body.append(view.root);
  try {
    expect(view.root.querySelector(".act-day .act-key")).toBeNull();
    const said = figures(view).map((figure) => [
      figure.textContent,
      figure.getAttribute("aria-label"),
    ]);
    expect(said).toEqual([
      [
        "Cedar",
        "Cedar: a machine that runs attempts · 26m median attempt · last report 5m ago.",
      ],
      [
        "",
        "Completed: 6 attempts on Cedar ended with a result in the last 24 hours.",
      ],
      [
        "",
        "Failed: 3 attempts on Cedar ended with an error in the last 24 hours.",
      ],
      [
        "",
        "Aborted: 1 attempt on Cedar was stopped before it finished in the last 24 hours.",
      ],
      ["10", "Attempts: 10 attempts ended on Cedar in the last 24 hours."],
      [
        "6\u00a0completed · 3\u00a0failed · 1\u00a0aborted",
        "Of the 10 attempts that ended on Cedar in the last 24 hours, 6 completed, 3 failed, 1 aborted, in the order of the bar.",
      ],
      [
        "76%",
        "Slot use: on average 76% of Cedar's slots ran an attempt in the last 24 hours.",
      ],
      ["Pine", expect.stringContaining("Pine: a machine that runs attempts")],
      [
        expect.stringContaining("No figures in window since"),
        expect.stringMatching(
          /^No figures: Jig has no figures it can show for Pine since /,
        ),
      ],
    ]);
    // The figure says it to a screen reader; the popover's words do not.
    expect(popover(view)?.firstElementChild?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    // Each is a control a finger, a key or a pointer can reach.
    expect(figures(view).every((figure) => figure.tagName === "BUTTON")).toBe(
      true,
    );
  } finally {
    view.dispose();
    view.root.remove();
  }
});

test("focus opens the one popover with the figure's words, keys move it, Escape and a tap elsewhere close it", () => {
  const { view } = open(stateOf([], hosts));
  document.body.append(view.root);
  try {
    const all = figures(view);
    const label = (index: number) =>
      all[index]?.getAttribute("aria-label") ?? "";
    const says = () => popover(view)?.firstElementChild?.textContent ?? "";
    const stops = () =>
      all.flatMap((figure, index) => (figure.tabIndex === 0 ? [index] : []));
    expect(stops()).toEqual([0]);
    expect(popover(view)?.hidden).toBe(true);
    all[0]?.focus();
    expect(popover(view)?.hidden).toBe(false);
    expect(says()).toBe(label(0));
    all[0]?.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(document.activeElement).toBe(all[1] ?? null);
    expect(says()).toBe(label(1));
    expect(view.root.querySelectorAll(".act-pop")).toHaveLength(1);
    expect(stops()).toEqual([1]);
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(popover(view)?.hidden).toBe(true);
    all[4]?.click();
    expect(popover(view)?.hidden).toBe(false);
    expect(says()).toBe(label(4));
    document.body.dispatchEvent(
      new window.PointerEvent("pointerdown", { bubbles: true }),
    );
    expect(popover(view)?.hidden).toBe(true);
    // A repaint keeps the Tab stop where the keyboard left it.
    view.update(stateOf([], hosts));
    expect(figures(view)[4]?.tabIndex).toBe(0);
  } finally {
    view.dispose();
    view.root.remove();
  }
});

test("a thin part keeps its target against a wide neighbour, wider for a finger", () => {
  const at = (left: number, width: number) => {
    const node = document.createElement("button");
    node.getBoundingClientRect = () =>
      ({
        left,
        right: left + width,
        top: 0,
        bottom: 11,
        width,
        height: 11,
        x: left,
        y: 0,
      }) as DOMRect;
    return node;
  };
  const wide = at(0, 200);
  const thin = at(200, 2);
  // 10 px into the wide part, 11 px from the thin one's centre.
  expect(aimed([wide, thin], 190, 5, AIM_PX)).toBe(thin);
  expect(aimed([wide, thin], 180, 5, AIM_PX)).toBe(wide);
  expect(aimed([wide, thin], 182, 5, TOUCH_AIM_PX)).toBe(thin);
  expect(aimed([wide, thin], 201, 25, AIM_PX)).toBeUndefined();
  expect(aimed([wide, thin], 201, 25, TOUCH_AIM_PX)).toBe(thin);
  // Two parts narrower than the target share the space at the middle.
  const narrow = at(0, 20);
  const beside = at(20, 2);
  expect(aimed([narrow, beside], 17, 5, AIM_PX)).toBe(beside);
  expect(aimed([narrow, beside], 15, 5, AIM_PX)).toBe(narrow);
  expect(aimed([narrow, beside], 21, 5, AIM_PX)).toBe(beside);
});

test("a view that goes away takes its popover and its listeners with it", () => {
  const { view } = open(stateOf([], hosts));
  document.body.append(view.root);
  figures(view)[0]?.focus();
  expect(popover(view)?.hidden).toBe(false);
  view.dispose();
  view.root.remove();
  expect(popover(view)?.hidden).toBe(true);
  let heard = false;
  const hear = () => {
    heard = true;
  };
  document.addEventListener("keydown", hear);
  document.dispatchEvent(
    new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  document.removeEventListener("keydown", hear);
  expect(heard).toBe(true);
});
