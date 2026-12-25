import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { LiveState } from "../live-viewer.ts";
import { queueItems, queueList } from "../queue.ts";
import { QueueView } from "../queue-view.ts";
import { useDocument } from "./dom.ts";
import { hello, NOW, ready, snapshot } from "./fixtures.ts";
import { minute, shared } from "./health-case.ts";

useDocument();

const LABEL = "agent-ready";
const ref = (number: number) => ({
  trackerInstanceId: "github.com",
  namespace: "1001",
  issueId: String(number),
  issueKey: String(number),
});
const idOf = (number: number) => `issue:github.com:1001:${number}`;
const issue = (
  number: number,
  facts: Partial<ViewerRowUpdate> = {},
): ViewerRowUpdate => ({
  workId: idOf(number),
  repoId: "example/app",
  issueKey: String(number),
  issueRef: ref(number),
  title: `Issue ${number}`,
  state: "waiting",
  hostId: null,
  issueLabels: [LABEL],
  blockedBy: [],
  evidenceRevision: 1,
  updatedAtMs: NOW - number * minute,
  ...facts,
});

type PullState = "open" | "draft" | "closed";
const linked = (...states: PullState[]) =>
  ({
    linkedPulls: states.map((state, index) => ({
      forgeId: "github.com",
      repoId: "example/app",
      pullId: String(9 + index),
      prNumber: 9 + index,
      state,
      linkSource: "dispatcher",
    })),
  }) as Partial<ViewerRowUpdate>;

function stateOf(
  rows: readonly ViewerRowUpdate[],
  label: string | undefined = LABEL,
  more: Partial<LiveState> = {},
): LiveState {
  return {
    phase: "live",
    now: NOW,
    scopeEpoch: 1,
    dataVersion: rows.length,
    authority: {
      ...hello,
      fleetScope: "all",
      ...(label ? { githubPickupLabel: label } : {}),
    },
    view: {
      rows: new Map(rows.map((row) => [row.workId, row])),
      inbox: new Map(),
      health: snapshot.health,
    },
    ...more,
  } as unknown as LiveState;
}

const keys = (view: QueueView) =>
  [...view.root.querySelectorAll(".work-row .record-title")].map((node) =>
    Number(node.textContent?.replace("Issue ", "")),
  );
const said = (view: QueueView, selector: string) =>
  [...view.root.querySelectorAll<HTMLElement>(selector)].map(
    (node) => node.textContent,
  );
function press(view: QueueView, name: string) {
  const found = [view.action, ...view.root.querySelectorAll("button")].find(
    (node) =>
      node.textContent?.includes(name) ||
      node.getAttribute("aria-label") === name,
  );
  if (!found) throw new Error(`No button ${name}`);
  found.click();
}

test("the pickup label queues a GitHub issue until its work has begun", () => {
  const queued = (row: ViewerRowUpdate) =>
    queueItems(stateOf([row])).length === 1;
  expect(queued(issue(1))).toBe(true);
  expect(queued(issue(1, { state: "queued" }))).toBe(true);
  expect(queued(issue(1, { blockerKinds: ["hold"] }))).toBe(true);
  // The Hub never offers an issue whose pickup label differs in case.
  expect(queued(issue(1, { issueLabels: [LABEL.toUpperCase()] }))).toBe(false);
  expect(queued(issue(1, { issueLabels: [] }))).toBe(false);
  const { issueLabels, ...unlabelled } = issue(1);
  expect(issueLabels).toEqual([LABEL]);
  expect(queued(unlabelled)).toBe(false);
  expect(queued(issue(1, { state: "running" }))).toBe(false);
  expect(queued(issue(1, { blockerKinds: ["human-decision"] }))).toBe(false);
  const opened = (state: PullState) => issue(1, linked(state));
  expect(queued(opened("open"))).toBe(false);
  expect(queued(opened("draft"))).toBe(false);
  expect(queued(opened("closed"))).toBe(true);
  expect(queued(ready)).toBe(false);
});

test("an issue the Hub offered is queued before its label is there", () => {
  const offered = issue(1, { state: "queued", issueLabels: [] });
  for (const label of [LABEL, undefined])
    for (const capabilities of [["work.read"], ["work.read", "work.operate"]]) {
      const state = stateOf([offered], label);
      const authority = { ...state.authority, capabilities };
      expect(queueItems({ ...state, authority } as LiveState)).toHaveLength(1);
    }
  expect(
    queueItems(stateOf([issue(1, { state: "running", issueLabels: [] })])),
  ).toEqual([]);
});

test("another tracker says itself which issues are queued", () => {
  const other = issue(1, { workId: "linear-1", issueLabels: [] });
  const queued = (facts: Partial<ViewerRowUpdate>) =>
    queueItems(stateOf([{ ...other, ...facts }])).length;
  expect(queued({ workflowState: "queued" })).toBe(1);
  expect(queued({ workflowState: "backlogged" })).toBe(0);
  // A pull request may carry its issue's facts, and is not in the queue.
  expect(queued({ workflowState: "queued", prNumber: 4 })).toBe(0);
  // A claim may set only an assignee, and its pull request still shows it began.
  expect(queued({ workflowState: "queued", ...linked("open") })).toBe(0);
  expect(queued({ workflowState: "queued", ...linked("draft") })).toBe(0);
  expect(queued({ workflowState: "queued", ...linked("closed") })).toBe(1);
  expect(
    queued({ workflowState: "queued", ...linked("closed", "draft") }),
  ).toBe(0);
});

test("the list is ordered by rank, then by number, or by its last update", () => {
  const items = queueItems(
    stateOf([
      issue(10, { priority: 0 }),
      issue(9),
      issue(3, { priority: 4 }),
      issue(5, { priority: 1 }),
    ]),
  );
  const order = (order: "Priority" | "Recently updated" | "Oldest update") =>
    queueList(items, { text: "", repo: "", order }).map(
      ({ row }) => row.issueKey,
    );
  expect(order("Priority")).toEqual(["5", "3", "9", "10"]);
  expect(order("Recently updated")).toEqual(["3", "5", "9", "10"]);
  expect(order("Oldest update")).toEqual(["10", "9", "5", "3"]);
});

test("what blocks an issue follows the rule of its tracker", () => {
  const needs = (rows: ViewerRowUpdate[]) =>
    queueItems(stateOf(rows)).map(({ row, needs }) => [row.issueKey, needs]);
  // On GitHub a blocker that closed is gone, or says so.
  expect(
    needs([
      issue(2, { blockedBy: [ref(1), ref(3)] }),
      issue(1, { issueLabels: [], state: "closed" }),
      issue(3, { issueLabels: [], state: "running" }),
      // A pull request may carry the facts of the issue it closes.
      { ...ready, workId: "pr-9", issueRef: ref(3), state: "closed" },
    ]),
  ).toEqual([["2", ["3"]]]);
  const linear = (number: number, facts: Partial<ViewerRowUpdate> = {}) =>
    issue(number, {
      workId: `linear-${number}`,
      workflowState: "queued",
      issueLabels: [],
      ...facts,
    });
  // Elsewhere one that is not done blocks, also when nobody shows it.
  expect(
    needs([
      linear(2, { blockedBy: [ref(1), ref(3), ref(4)] }),
      linear(1, { workflowState: "done" }),
      linear(3, { workflowState: "in-progress" }),
    ]),
  ).toEqual([["2", ["3", "4"]]]);
});

test("a line tells what an issue waits for and who has it", () => {
  const { blockedBy, ...silent } = issue(5);
  expect(blockedBy).toEqual([]);
  const { hostId, ...hidden } = issue(6);
  expect(hostId).toBeNull();
  const view = new QueueView(
    stateOf([
      issue(1, { state: "queued", priority: 1 }),
      issue(2, { blockedBy: [ref(1), ref(7)], blockerKinds: ["hold"] }),
      // The feed no longer has #40, so it closed.
      issue(3, { blockedBy: [ref(40)], state: "stopped" }),
      silent,
      hidden,
      issue(7, { issueLabels: [], state: "running", hostId: "a".repeat(32) }),
      // A host the viewer may not see is no less a host.
      issue(8, { hostId: "b".repeat(32) }),
    ]),
  );
  expect(said(view, ".rq-dep")).toEqual([
    "No dependencies",
    "Needs #1 +1",
    "Dependencies closed",
    "Deps unknown",
    "No dependencies",
    "No dependencies",
  ]);
  expect(said(view, ".rq-host")).toEqual([
    "Offered",
    "WaitingOn hold",
    "WaitingStopped",
    "Waiting",
    "Waiting",
    "Waiting",
  ]);
  expect(said(view, ".rq-priority")).toEqual(["Urgent priority"]);
  // The column names the time, or the line itself where there is no column.
  expect(said(view, ".rq-head > :last-child")).toEqual(["Last update"]);
  expect(said(view, ".rq-age").slice(0, 2)).toEqual([
    "Last update 1m",
    "Last update 2m",
  ]);
  expect(said(view, ".rq-facets button")).toEqual([
    "All 6",
    "Unclaimed 4",
    "Dependency 1",
  ]);
  expect(
    view.root.querySelector<HTMLAnchorElement>(".record-title")?.hash,
  ).toBe(`#work/${encodeURIComponent(idOf(1))}`);
  press(view, "Dependency");
  expect(keys(view)).toEqual([2]);
});

test("a paused priority lane holds its pickups apart from work that can start", () => {
  const view = new QueueView(
    stateOf([issue(1, { pausedLane: "tactical" }), issue(2)]),
  );
  expect(said(view, ".rq-host")).toEqual([
    "HeldTactical priority lane paused",
    "Waiting",
  ]);
  const previous = stateOf([
    issue(1, { pausedLane: "tactical", hostId: shared.hostId }),
  ]);
  if (!previous.view) throw new Error("expected Queue data");
  expect(
    said(
      new QueueView({
        ...previous,
        view: {
          ...previous.view,
          health: { ...snapshot.health, hosts: [shared] },
        },
      }),
      ".rq-host",
    ),
  ).toEqual(["HeldTactical priority lane pausedShared runner"]);
  // Once the lane resumes, the pickup is offered like any other.
  view.update(
    stateOf([issue(1, { state: "queued", evidenceRevision: 2 }), issue(2)]),
  );
  expect(said(view, ".rq-host")).toEqual(["Offered", "Waiting"]);
});

test("search, repository and their counts follow one query", () => {
  const view = new QueueView(
    stateOf([issue(1), issue(2), issue(12, { repoId: "example/site" })]),
  );
  const find = view.root.querySelector("input");
  const [repo, order] = view.root.querySelectorAll("select");
  if (!find || !repo || !order) throw new Error("The tools are missing");
  // Nothing here has a rank to be ordered by.
  expect(order.options[0]?.textContent).toBe("Default order");
  find.value = " #1";
  find.dispatchEvent(new Event("input"));
  expect(keys(view)).toEqual([1, 12]);
  expect(said(view, ".rq-facets button")[0]).toBe("All 2");
  repo.value = "example/site";
  repo.dispatchEvent(new Event("change"));
  expect(keys(view)).toEqual([12]);
  find.value = "nothing like it";
  find.dispatchEvent(new Event("input"));
  expect(said(view, ".rq-empty h3")).toEqual(["No matching issues"]);
  expect(view.action.disabled).toBe(true);
  press(view, "Dependency");
  press(view, "Clear filters");
  expect(keys(view)).toEqual([1, 2, 12]);
  expect(view.root.querySelector("[aria-pressed=true]")?.textContent).toBe(
    "All 3",
  );
  repo.value = "example/site";
  repo.dispatchEvent(new Event("change"));
  view.update(stateOf([issue(1), issue(2)]));
  expect([repo.hidden, repo.selectedIndex]).toEqual([true, 0]);
  expect(keys(view)).toEqual([1, 2]);
});

test("a preview moves lines in this browser, and leaving it restores the order", () => {
  const rows = [issue(1), issue(2), issue(3)];
  const view = new QueueView(stateOf(rows));
  expect(view.root.querySelector(".rq-actions")).toBeNull();
  press(view, "Preview order");
  expect(view.action.textContent).toBe("Exit preview");
  press(view, "Move #1 down");
  expect(keys(view)).toEqual([2, 1, 3]);
  expect(said(view, "[role=status]")).toEqual(["#1 moved to position 2 of 3"]);
  press(view, "Move #2 up");
  press(view, "Move #3 down");
  expect(keys(view)).toEqual([2, 1, 3]);
  expect(said(view, "[role=status]")).toEqual(["#1 moved to position 2 of 3"]);
  // What left the queue is gone, and what came since stands at the end.
  view.update(stateOf([issue(0), issue(1), issue(2), issue(4)]));
  expect(keys(view)).toEqual([2, 1, 0, 4]);
  press(view, "Reset");
  expect(keys(view)).toEqual([0, 1, 2, 4]);
  press(view, "Move #0 down");
  press(view, "Exit preview");
  expect(keys(view)).toEqual([0, 1, 2, 4]);
  expect(view.root.querySelector(".rq-actions")).toBeNull();
});

test("a line can be dragged, and an update meanwhile does not end the drag", () => {
  const view = new QueueView(stateOf([issue(1), issue(2), issue(3)]));
  press(view, "Preview order");
  const at = (index: number, kind: string, selector = ".work-row") => {
    const node = view.root.querySelectorAll(selector)[index];
    if (!node) throw new Error("No such line");
    node.dispatchEvent(new Event(kind, { bubbles: true, cancelable: true }));
    return node;
  };
  const grip = at(0, "dragstart", ".rq-grip");
  const last = at(2, "dragover");
  expect(last.classList.contains("over")).toBe(true);
  view.update(stateOf([issue(1), issue(2), issue(3), issue(4)]));
  expect(grip.isConnected || view.root.contains(grip)).toBe(true);
  expect(keys(view)).toHaveLength(3);
  at(2, "drop");
  expect(keys(view)).toEqual([2, 3, 1, 4]);
  expect(view.root.querySelector(".over")).toBeNull();
  // A line above the held one leaves while it is held.
  at(1, "dragstart", ".rq-grip");
  view.update(stateOf([issue(1), issue(3), issue(4)]));
  // The lines stay as they were until the drop, which lands on #1.
  at(2, "drop");
  expect(keys(view)).toEqual([1, 3, 4]);
});

test("an empty queue is told apart from one nobody reports", () => {
  const none = new QueueView(stateOf([issue(1, { issueLabels: [] })]));
  expect(said(none, ".rq-empty h3")).toEqual(["Nothing is queued"]);
  expect(none.root.querySelector<HTMLElement>(".rq-tools")?.hidden).toBe(true);
  const unknown = new QueueView(stateOf([issue(1)], ""));
  expect(said(unknown, ".rq-empty h3")).toEqual(["Unknown"]);
  expect(said(unknown, ".rq-gap")[0]).toContain("GitHub issues are left out.");
  const waiting = new QueueView(
    stateOf([], LABEL, { view: undefined } as Partial<LiveState>),
  );
  expect(said(waiting, ".rq-empty h3")).toEqual(["Waiting for Jig."]);
});

test("a long queue says how much of it is shown", () => {
  const view = new QueueView(
    stateOf(Array.from({ length: 205 }, (_, index) => issue(index + 1))),
  );
  expect(keys(view)).toHaveLength(200);
  expect(said(view, ".rq-more")).toEqual([
    "The first 200 of 205 are shown. Search for the others.",
  ]);
  // A preview orders all of them, and offers no search.
  press(view, "Preview order");
  expect(keys(view)).toHaveLength(205);
  expect(said(view, ".rq-more")).toEqual([]);
});
