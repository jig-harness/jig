// Scope: under which tab of the Inbox each kind of item stands, the counts on
// the tabs beside the menu's, and what stays open while a person chooses.
import { expect, test } from "bun:test";
import type { InboxMessage } from "@jig/protocol/inbox-post";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { h } from "../dom.ts";
import { groupSections } from "../inbox-groups.ts";
import { countWaiting, isIn, placeOf, PLACES } from "../inbox-kinds.ts";
import { InboxMessages, type MessageReader } from "../inbox-messages.ts";
import { InboxView } from "../inbox-view.ts";
import { KINDS, kindOf } from "../inbox-words.ts";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { inboxHref, type InboxTab, relayRoute } from "../routes.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, snapshot } from "./fixtures.ts";
import { held, heldRow, inbox } from "./inbox-fixture.ts";
import { question, REPO, writesFixture } from "./personal-fixtures.ts";

useDocument();

const TABS = [
  "all",
  "decisions",
  "tasks",
  "merges",
] as const satisfies InboxTab[];

type LiveCapabilities = NonNullable<LiveState["authority"]>["capabilities"];
const MERGES: LiveCapabilities = ["work.read", "work.operate", "work.merge"];

type Case = readonly [
  category: ViewerInboxItem["category"],
  inboxId: string,
  summary: string,
];
const handedOff = "budget-exhausted";

/** One item of each kind, as the Hub writes its ID and summary, by the tab the
 * design names for it. */
const cases: Readonly<
  Record<"decision" | "task" | "pull", Readonly<Record<string, Case>>>
> = {
  decision: {
    question: ["needs-decision", "question:op-1", "An agent asks: #1 · A"],
    publication: [
      "review-ready",
      "publication:0123456789abcdef01234567",
      "Draft pull request waits for approval: #2 · B",
    ],
    refused: [
      handedOff,
      "refused:op-3",
      "Publication refused — The branch is missing. (#3 · C)",
    ],
    hold: [handedOff, `hold:${"4".repeat(32)}`, "Follow-up held: PR #4 · D"],
    "hold-result": [
      handedOff,
      `hold:${"5".repeat(32)}`,
      "Follow-up result held: PR #5 · E",
    ],
    round: [
      handedOff,
      "round:pull:github.com:1:6:2:no-progress",
      "Two repair rounds made no progress: PR #6 · F",
    ],
    followup: [
      handedOff,
      "followup:pull:github.com:1:7:3",
      "Follow-up needs a person: PR #7 · G",
    ],
    exhausted: [
      handedOff,
      "exhausted:issue:github.com:1:8:1",
      "No attempts remain: #8 · H",
    ],
    "unknown-write": [
      "escalated-effect",
      "effect:push-9",
      "Branch push outcome unknown for #9 · I",
    ],
    "unknown-merge": [
      "escalated-effect",
      "merge-escalation:req-10",
      "Merge outcome unknown for PR #10 · J",
    ],
  },
  task: {
    "unknown-launch": [
      "escalated-effect",
      "effect:launch-11",
      "Agent launch outcome unknown for #11 · K",
    ],
    "base-red": [
      handedOff,
      "base-red:x",
      "“ci: lint” also fails on main and did not pass there in time — needs a person: PR #12 · L",
    ],
    away: [
      handedOff,
      "away:issue:github.com:1:13:1",
      "Machine away with an unpublished result: #13 · M",
    ],
    "away-write": [
      handedOff,
      "away:issue:github.com:1:14:1",
      "Machine away with a write of unknown outcome: #14 · N",
    ],
    "followup-manual": [
      handedOff,
      "followup-manual:pull:github.com:1:15",
      "Follow-up needs a person: PR #15 · O",
    ],
  },
  pull: {
    "merge-ready": [
      "merge-ready",
      "merge-ready:pull:github.com:1:16:abc",
      "Ready to merge: PR #16 · P",
    ],
    "changes-requested": [
      "review-ready",
      "pull-review:pull:github.com:1:17:abc:changes-requested",
      "Changes requested: PR #17 · Q",
    ],
    approval: [
      "review-ready",
      "pull-review:pull:github.com:1:18:abc:approval",
      "Approval needed: PR #18 · R",
    ],
    "merge-decision": [
      "review-ready",
      "pull-review:pull:github.com:1:19:abc:human-gate",
      "Merge needs a decision: PR #19 · S",
    ],
    "review-asked": [
      "review-ready",
      "review-asked:pull:github.com:1:21",
      "Review requested: PR #21 · U",
    ],
  },
};

const itemOf = ([category, inboxId, summary]: Case): ViewerInboxItem => ({
  inboxId,
  workId: /pull:github\.com:1:\d+/.exec(inboxId)?.[0] ?? `work-${inboxId}`,
  repoId: REPO,
  category,
  summary,
  createdAtMs: NOW - 60_000,
  occurrenceId: inboxId,
});
const kinds = Object.entries(cases).flatMap(([place, named]) =>
  Object.entries(named).map(([kind, one]) => ({
    place,
    kind,
    item: itemOf(one),
  })),
);
const everything = kinds.map(({ item }) => item);

test("every kind of item the Inbox can name has the place the design gives it", () => {
  for (const { kind, place, item } of kinds) {
    expect<string | undefined>(kindOf(item)).toBe(kind);
    expect<string>(placeOf(item)).toBe(place);
  }
  // A kind that is added without a case above fails here.
  const named: string[] = kinds.map(({ kind }) => kind);
  expect(named.toSorted()).toEqual([...KINDS].toSorted());
  expect(Object.keys(PLACES).toSorted()).toEqual([...KINDS].toSorted());
});

const authority = {
  ...hello,
  capabilities: MERGES,
  repositories: [REPO],
  workIdentities: [{ source: "github.com", id: "octo" }],
};
const reviewsIn = (list: readonly ViewerInboxItem[]) =>
  list
    .filter(
      (item) => item.category === "review-ready" && placeOf(item) === "pull",
    )
    .map(
      ({ workId, repoId }): ViewerRowUpdate => ({
        workId,
        repoId,
        prNumber: Number(workId.split(":").at(-1)),
        evidenceRevision: 1,
        state: "blocked",
        mergeReadiness: "blocked",
        updatedAtMs: NOW,
        requestedReviewers: ["octo"],
      }),
    );

async function open(items: readonly ViewerInboxItem[] = everything) {
  const fixture = await writesFixture();
  fixture.set({ authority });
  const view = new InboxView(fixture.state, fixture.writes);
  let tab: InboxTab = "all";
  let selected: string | undefined;
  const show = (
    next: { tab?: InboxTab; selected?: string | undefined } = {},
  ) => {
    if (next.tab) tab = next.tab;
    if ("selected" in next) selected = next.selected;
    view.update(fixture.state, selected, true, tab);
  };
  const set = (
    list: readonly ViewerInboxItem[],
    over: Partial<LiveState> = {},
    degradedSources: string[] = [],
  ) => {
    const { view: seen } = fixture.state;
    if (!seen) throw new Error("No view");
    fixture.set({
      view: {
        ...seen,
        rows: new Map(reviewsIn(list).map((row) => [row.workId, row])),
        inbox: new Map(list.map((item) => [item.inboxId, item])),
        health: { ...seen.health, degradedSources },
      },
      ...over,
    });
    show();
  };
  set(items);
  const rows = () =>
    [...view.root.querySelectorAll<HTMLElement>(".inbox-row [data-focus]")].map(
      ({ dataset }) => dataset.focus,
    );
  const headings = () =>
    [...view.root.querySelectorAll("h2")].map((node) => node.textContent);
  const tabs = () =>
    Object.fromEntries(
      [...view.root.querySelectorAll<HTMLElement>(".inbox-tabs a")].map(
        (node) => [
          node.querySelector(".tab-label")?.textContent,
          node.querySelector<HTMLElement>(".count:not([hidden])")?.firstChild
            ?.textContent ?? "",
        ],
      ),
    );
  const current = () =>
    [...view.root.querySelectorAll(".inbox-tabs a[aria-current]")].map(
      (node) => node.querySelector(".tab-label")?.textContent,
    );
  return { fixture, view, show, set, rows, headings, tabs, current };
}

test("each item is under exactly one kind, and All holds every one but later pull requests", async () => {
  const { view, show, rows, headings } = await open();
  const isPull = (id: string | undefined) =>
    kinds.some(({ item, place }) => item.inboxId === id && place === "pull");
  const ids = everything.map(({ inboxId }) => inboxId);
  expect(
    rows()
      .filter((id) => !isPull(id))
      .toSorted(),
  ).toEqual(ids.filter((id) => !isPull(id)).toSorted());
  expect(rows().filter(isPull)).toHaveLength(3);
  expect(
    [
      ...view.root.querySelectorAll(
        '.inbox-unasked a[href="#inbox?tab=merges"]',
      ),
    ].map(({ textContent }) => textContent),
  ).toEqual(["See all 5 in Merges"]);
  expect(headings()).toEqual([
    "Waits for you · 15",
    "Pull requests · 5",
    "Recent outcomes · 0",
  ]);
  const listed = Object.fromEntries(
    TABS.map((tab) => {
      show({ tab });
      return [tab, rows()];
    }),
  );
  const names: Record<string, InboxTab[]> = {
    decision: ["decisions"],
    task: ["tasks"],
    pull: ["merges"],
  };
  for (const { item, place } of kinds) {
    // The list under Merges is Merge's own: inbox-merges.test.ts.
    const isListed = (tab: InboxTab) =>
      tab === "merges"
        ? isIn(tab, item)
        : listed[tab]?.includes(item.inboxId) === true;
    const under = TABS.filter((tab) => tab !== "all" && isListed(tab));
    expect([item.inboxId, under]).toEqual([item.inboxId, names[place] ?? []]);
  }
  view.dispose();
});

test("an unrecognized item still has its original text under Decisions and All", async () => {
  const unknown = itemOf([
    handedOff,
    "future-handoff:issue:github.com:1:20",
    "A new reason waits: #20 · T",
  ]);
  const { view, show, rows } = await open([unknown]);
  try {
    expect(kindOf(unknown)).toBeUndefined();
    for (const tab of ["all", "decisions"] as const) {
      show({ tab, selected: unknown.inboxId });
      expect(rows()).toEqual([unknown.inboxId]);
      expect(view.detail.querySelector("h2")?.textContent).toBe(
        unknown.summary,
      );
    }
    show({ tab: "tasks", selected: undefined });
    expect(rows()).toEqual([]);
  } finally {
    view.dispose();
  }
});

test("the tabs count what they hold, and a list that is cut short says so", async () => {
  const { view, set, tabs, headings } = await open();
  expect(tabs()).toEqual({
    All: "20",
    Decisions: "10",
    Tasks: "5",
    Merges: "5",
  });
  for (const source of ["inbox:truncated", "example/app"]) {
    set(everything, {}, [source]);
    expect(tabs()).toEqual({
      All: "20+",
      Decisions: "10+",
      Tasks: "5+",
      Merges: "5+",
    });
    expect(headings().slice(0, 2)).toEqual([
      "Waits for you · 15+",
      "Pull requests · 5+",
    ]);
    // None among those that came is not none.
    set([itemOf(cases.decision.hold as Case)], {}, [source]);
    expect(tabs()).toEqual({
      All: "1+",
      Decisions: "1+",
      Tasks: "0+",
      Merges: "0+",
    });
  }
  set([]);
  expect(tabs()).toEqual({ All: "", Decisions: "", Tasks: "", Merges: "" });
  // What a device kept is no count, as in the menu.
  set(everything, { kept: true });
  expect(tabs()).toEqual({ All: "", Decisions: "", Tasks: "", Merges: "" });
  view.dispose();
});

test("a screen reader hears what each count is of", async () => {
  const { view } = await open([itemOf(cases.decision.hold as Case)]);
  expect(view.root.querySelector("nav")?.getAttribute("aria-label")).toBe(
    "Kinds of items",
  );
  expect(
    [...view.root.querySelectorAll(".inbox-tabs a")].map((node) =>
      [...node.querySelectorAll(".tab-label, .count:not([hidden])")]
        .map(({ textContent }) => textContent)
        .join(" "),
    ),
  ).toEqual([
    "All 1 item waiting",
    "Decisions 1 decision waiting",
    "Tasks",
    "Merges",
  ]);
  view.dispose();
});

test("coverage describes an empty tab without changing its group text", async () => {
  const { view, show, set } = await open([question]);
  const text = () => view.root.textContent ?? "";
  const empty = "No task is shown in this group.";
  show({ tab: "tasks" });
  expect(text()).toContain(empty);
  expect(text()).not.toContain("Source coverage is partial");
  expect(view.detail.hidden).toBe(true);
  set([question], {}, ["inbox:truncated"]);
  expect(text()).toContain(empty);
  expect(text()).toContain("Showing the first 200 waiting items by priority.");
  set([question], {}, ["example/app"]);
  expect(text()).toContain(empty);
  expect(text()).toContain("Source coverage is partial (example/app).");
  set([question], {}, []);
  expect(text()).toContain(empty);
  expect(text()).not.toContain("Source coverage is partial");
  view.dispose();
});

test("the address names the tab, and older addresses keep their meaning", () => {
  expect(relayRoute("#inbox")).toEqual({ section: "inbox" });
  expect(relayRoute("#inbox/hold%3Ax")).toEqual({
    section: "inbox",
    workId: "hold:x",
  });
  expect(inboxHref()).toBe("#inbox");
  expect(relayRoute(inboxHref("decisions"))).toEqual({
    section: "inbox",
    tab: "decisions",
  });
  expect(relayRoute(inboxHref("tasks", "away:x"))).toEqual({
    section: "inbox",
    workId: "away:x",
    tab: "tasks",
  });
  // An item may have any ID, also one that reads like a tab.
  expect(relayRoute("#inbox/tasks")).toEqual({
    section: "inbox",
    workId: "tasks",
  });
  for (const hash of ["#inbox?tab=pulls", "#inbox?tab=all", "#inbox?tab="])
    expect(relayRoute(hash)).toEqual({ section: "inbox" });
  // A pull request stands under Merges, however its address came about.
  for (const hash of [
    inboxHref("merges", "pull:github.com:1:7"),
    "#inbox/pull%3Agithub.com%3A1%3A7",
  ])
    expect(relayRoute(hash)).toEqual({
      section: "inbox",
      workId: "pull:github.com:1:7",
      tab: "merges",
    });
  expect(relayRoute("#work?tab=tasks")).toEqual({ section: "work" });
});

test("an item opened by a link is shown under a tab that holds it", async () => {
  const task = itemOf(cases.task.away as Case);
  const decision = itemOf(cases.decision.hold as Case);
  const { view, show, current, rows } = await open([task, decision]);
  show({ tab: "tasks", selected: task.inboxId });
  expect(current()).toEqual(["Tasks"]);
  expect(rows()).toEqual([task.inboxId]);
  show({ tab: "tasks", selected: decision.inboxId });
  expect(current()).toEqual(["All"]);
  expect(rows()).toContain(decision.inboxId);
  expect(view.detail.textContent).toContain("Release");
  // Its row and the way back stay under the tab that is shown.
  show({ tab: "decisions", selected: decision.inboxId });
  expect(
    view.root.querySelector(".inbox-row .record-title")?.getAttribute("href"),
  ).toBe(inboxHref("decisions", decision.inboxId));
  expect(view.detail.querySelector(".detail-back")?.getAttribute("href")).toBe(
    inboxHref("decisions"),
  );
  view.dispose();
});

test("an item with a choice that is not sent stays open when others arrive and when a tab is pressed", async () => {
  const task = itemOf(cases.task.away as Case);
  const { view, show, set } = await open([question]);
  const option = () =>
    view.detail.querySelector<HTMLInputElement>('input[value="yes"]');
  const picked = option();
  if (!picked) throw new Error("No option");
  picked.checked = true;
  picked.dispatchEvent(new Event("change", { bubbles: true }));
  // An older question and a more urgent item go before it in the list.
  const older = { ...question, inboxId: "older", createdAtMs: NOW - 9e6 };
  set([older, itemOf(cases.decision["unknown-write"] as Case), question, task]);
  expect(option()).toBe(picked);
  expect(picked.checked).toBe(true);
  show({ tab: "tasks" });
  expect(option()).toBe(picked);
  set([older, question]);
  expect(option()).toBe(picked);
  show({ tab: "decisions" });
  expect(option()).toBe(picked);
  expect(picked.checked).toBe(true);
  view.dispose();
});

test("without a choice the open item follows the tab", async () => {
  const task = itemOf(cases.task.away as Case);
  const { view, show } = await open([question, task]);
  const heading = () => view.detail.querySelector("h2")?.textContent;
  expect(heading()).toBe("Include the draft?");
  show({ tab: "tasks" });
  expect(heading()).toBe("Wait for the machine that holds “M”?");
  // All holds it too, so nothing changes beside the list.
  show({ tab: "all" });
  expect(heading()).toBe("Wait for the machine that holds “M”?");
  show({ tab: "decisions" });
  expect(heading()).toBe("Include the draft?");
  view.dispose();
});

test("what was settled here stays under its own tab", async () => {
  const on = await inbox(["work.read", "work.operate"], held, heldRow);
  const countOf = (tab: InboxTab) => {
    on.view.update(on.state(), undefined, true, tab);
    return on.view.root.querySelectorAll('[data-stage="Recorded"]').length;
  };
  await on.press("Release");
  await on.press("Release it");
  await until(() => on.sent.length > 0);
  await until(() => {
    on.set([]);
    return countOf("all") === 1;
  });
  expect(TABS.map(countOf)).toEqual([1, 1, 0, 0]);
  on.view.dispose();
});

test.each([
  ["a Hub question", "hub"],
  ["a parked decision", undefined],
] as const)(
  "the recommended option stands first on %s, although the sender put it last",
  async (_, answerTo) => {
    const { decision } = question;
    if (!decision) throw new Error("No decision");
    const { call } = decision.framing;
    expect(call.options.at(-1)?.id).toBe(call.recommended);
    const item: ViewerInboxItem = {
      ...question,
      decision: { ...decision, ...(answerTo ? { answerTo } : {}) },
    };
    const on = await inbox(["work.read", "work.operate"], item);
    expect(
      [...on.view.detail.querySelectorAll(".answer-option strong")]
        .slice(0, 2)
        .map(({ textContent }) => textContent),
    ).toEqual(["Wait", "Include"]);
    expect(
      on.view.detail.querySelector(".answer-option")?.textContent,
    ).toContain("Suggested");
    on.view.dispose();
  },
);

const posted = (over: Partial<InboxMessage>): InboxMessage => ({
  messageId: `msg_${"a".repeat(32)}`,
  repoId: REPO,
  workId: null,
  kind: "question",
  text: "Ship it?",
  dueAtMs: null,
  frees: null,
  device: null,
  answerWhere: null,
  sender: "front:alice:40example.com",
  postedAtMs: NOW,
  untrusted: true,
  ...over,
});

test("posted questions stand under Decisions too, posted messages under All alone", async () => {
  const state = {
    scopeEpoch: 1,
    phase: "live",
    now: NOW,
  } as LiveState;
  const viewer = {
    state,
    capacityFrom: 0,
    status: async () => ({
      serverTimeMs: NOW,
      messages: [
        posted({ text: "Which one?" }),
        posted({ kind: "message", text: "It moved." }),
      ],
      more: 0,
    }),
  } as unknown as MessageReader;
  const section = new InboxMessages(viewer);
  section.update(state);
  await until(() => !section.root.hidden);
  const texts = (tab: InboxTab) => {
    section.update(state, tab);
    return [...section.root.querySelectorAll(".inbox-message-text")].map(
      ({ textContent }) => textContent,
    );
  };
  expect(texts("all")).toEqual(["Which one?", "It moved."]);
  expect(texts("decisions")).toEqual(["Which one?"]);
  expect(texts("tasks")).toEqual([]);
  expect(section.root.hidden).toBe(true);
  section.dispose();
});

test("the number on All is the menu's, also after an answer, with a list cut short and with an unread source", async () => {
  const hubQuestion: ViewerInboxItem = {
    ...question,
    decision: {
      ...(question.decision as NonNullable<ViewerInboxItem["decision"]>),
      answerTo: "hub",
    },
  };
  const items = [hubQuestion, ...everything.slice(1)];
  const seen = {
    cursor: snapshot.cursor,
    streamSeq: snapshot.streamSeq,
    health: snapshot.health,
    rows: new Map(reviewsIn(items).map((row) => [row.workId, row])),
    inbox: new Map(items.map((item) => [item.inboxId, item])),
  };
  let state = {
    authority,
    view: seen,
    kept: false,
    current: true,
    confirmedAtMs: NOW,
    phase: "live",
    now: NOW,
    scopeEpoch: 1,
    dataVersion: 1,
  } as unknown as LiveState;
  const listeners = new Set<(next: LiveState) => void>();
  const viewer = {
    get state() {
      return state;
    },
    capacityFrom: 0,
    subscribe(listener: (next: LiveState) => void) {
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    },
    setActive: () => undefined,
    dispose: () => listeners.clear(),
    forgetDevice: async () => undefined,
    openWork: { confirmed: () => false, set: () => undefined },
    // Posted questions are in neither number.
    status: async () => ({
      serverTimeMs: NOW,
      messages: [posted({}), posted({ device: "computer" })],
      more: 0,
    }),
    change: async () => ({
      requestId: "req-1",
      state: "recorded",
      recordedAtMs: NOW,
    }),
  } as unknown as LiveViewer;
  const set = (patch: Partial<LiveState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  };
  const degraded = (...degradedSources: string[]) =>
    set({ view: { ...seen, health: { ...seen.health, degradedSources } } });

  const root = document.createElement("div");
  document.body.append(root);
  location.hash = inboxHref(undefined, hubQuestion.inboxId);
  const { mountRelay } = await import("../relay.ts");
  const unmount = mountRelay(root, viewer);
  const numbers = () =>
    [".relay-nav .count.inbox", ".inbox-tabs .count"].map(
      (selector) => root.querySelector(selector)?.firstChild?.textContent,
    );
  const press = async (label: string) => {
    const find = () =>
      [...root.querySelectorAll<HTMLButtonElement>(".work-detail button")].find(
        ({ textContent, disabled }) => textContent === label && !disabled,
      );
    await until(() => find() !== undefined);
    find()?.click();
  };
  try {
    await until(() => root.querySelector(".inbox-message") !== null);
    expect(numbers()).toEqual(["20", "20"]);
    degraded("inbox:truncated");
    expect(numbers()).toEqual(["20+", "20+"]);
    degraded("example/app");
    expect(numbers()).toEqual(["20+", "20+"]);
    degraded();
    root.querySelector<HTMLInputElement>('input[value="no"]')?.click();
    await press("Preview answer");
    await press("Send answer");
    await until(() => !!root.textContent?.includes("Decision receipt"));
    expect(numbers()).toEqual(["19", "19"]);
    set({ kept: true });
    expect(numbers()).toEqual([undefined, undefined]);
  } finally {
    unmount();
    root.remove();
    location.hash = "";
  }
});

test("what a tab holds and what it counts are the same", () => {
  const counts = countWaiting(everything);
  for (const tab of TABS)
    expect(counts[tab]).toBe(
      everything.filter((item) => isIn(tab, item)).length,
    );
});

test("questions that could not be read are never called absent", () => {
  const drawn = (
    tab: "all" | "tasks",
    unread: boolean,
    rows = 0,
    served = false,
  ) => {
    const sections = groupSections(
      {
        tab,
        waiting: [],
        outcomes: [],
        degraded: false,
        truncated: false,
        asks: rows > 0,
        topics: {
          waiting: Array.from({ length: rows }, () => h("li", "", "One")),
          aside: [],
          settled: [],
          more: false,
          asideUnknown: false,
          served,
          unread,
        },
        kept: false,
        unasked: [],
      },
      () => h("li", ""),
    );
    return sections.map(({ textContent }) => textContent).join(" | ");
  };
  expect(drawn("all", false)).toContain("Not covered yet.");
  expect(drawn("all", true)).toMatch(/^Waits for youJig could not read the/);
  expect(drawn("all", true, 2)).toMatch(
    /^Waits for you · 2\+OneOne \| Recent.+here\.Jig could not read the/,
  );
  // A list that is read and empty covers the topics, and nothing else.
  const empty = drawn("all", false, 0, true);
  expect(empty).toStartWith("Waits for youNo agent’s question from a topic");
  expect(empty).toContain("Not covered yet: questions about dispatched work.");
  expect(drawn("tasks", false)).toStartWith("Waits for you · 0");
});

test("a task from a topic counts once, under All and Tasks, and never as a decision", () => {
  const none = countWaiting(everything);
  expect(countWaiting(everything, 2, 3)).toEqual({
    ...none,
    all: none.all + 5,
    decisions: none.decisions + 2,
    tasks: none.tasks + 3,
  });
});

test("tasks that need a computer have a group of their own, and unread ones are said", () => {
  const drawn = (tab: "all" | "tasks", unread: boolean) =>
    groupSections(
      {
        tab,
        waiting: [],
        outcomes: [],
        degraded: false,
        truncated: false,
        asks: true,
        tasks: {
          waiting: [h("li", "", "Phone")],
          computer: [h("li", "", "Desk")],
          settled: [h("li", "", "Before")],
          unread,
        },
        kept: false,
        unasked: [],
      },
      () => h("li", ""),
    )
      .map(({ textContent }) => textContent)
      .join(" | ");
  const groups =
    "Waits for you · 1Phone | Needs a computer · 1Desk | Recent outcomes · 1Before";
  for (const tab of ["all", "tasks"] as const)
    expect(drawn(tab, false)).toBe(groups);
  expect(drawn("tasks", true)).toContain(
    "Jig could not read your tasks just now",
  );
});
