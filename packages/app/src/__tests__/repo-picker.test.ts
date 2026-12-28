// Scope: the kept choice of repositories on the page: what Work, Merge, Queue
// and the search ask and show under it, what they say of the rest, the menu in
// the bar, and what happens when the Hub can't read or save the choice.
import { expect, test } from "bun:test";
import type { ViewerRowUpdate, WorkListRequest } from "@jig/protocol/contract";
import type {
  WorkingSetRequest,
  WorkingSetState,
} from "@jig/protocol/working-set";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { readable } from "../viewer-rules.ts";
import { deviceNow } from "../wall-time.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, ready, scope, snapshot } from "./fixtures.ts";

useDocument();

const APP = "north/app";
const DOCS = "north/docs";
const OPS = "south/ops";
const THREE = [APP, DOCS, OPS];
const pull = (repoId: string, prNumber: number): ViewerRowUpdate => ({
  ...ready,
  workId: `pull:${prNumber}`,
  repoId,
  prNumber,
  title: `Change ${prNumber}`,
  ...(ready.mergeTarget && {
    mergeTarget: { ...ready.mergeTarget, repoId, prNumber },
  }),
});
const queued = (repoId: string, number: number): ViewerRowUpdate => ({
  workId: `issue:${number}`,
  repoId,
  issueKey: String(number),
  title: `Issue ${number}`,
  state: "queued",
  workflowState: "queued",
  hostId: null,
  blockedBy: [],
  evidenceRevision: 1,
  updatedAtMs: NOW,
});
const ROWS = [pull(APP, 1), pull(DOCS, 2), queued(APP, 3), queued(OPS, 4)];

type Asked = WorkListRequest["payload"];
type Payload = WorkingSetRequest["payload"];

/** Relay before a Hub that keeps a choice and narrows a list by its filter. */
async function openRelay({
  hash = "#merge",
  repositories = THREE,
  kept = { repositories: null, revision: 0 },
  rows = ROWS,
}: {
  hash?: string;
  repositories?: readonly string[];
  kept?: WorkingSetState;
  rows?: readonly ViewerRowUpdate[];
} = {}) {
  let state: LiveState = {
    authority: { ...hello, repositories: [...repositories], csrfToken: "t" },
    view: {
      cursor: snapshot.cursor,
      streamSeq: snapshot.streamSeq,
      rows: new Map(rows.map((row) => [row.workId, row])),
      inbox: new Map(),
      health: snapshot.health,
    },
    confirmedAtMs: NOW,
    current: true,
    phase: "live",
    problem: undefined,
    diagnostic: undefined,
    now: NOW,
    scopeEpoch: 1,
    dataVersion: 1,
  };
  const hub = {
    kept,
    /** What the next calls meet instead of the Hub's answer. */
    faults: [] as (Error | Promise<WorkingSetState | undefined>)[],
    calls: [] as Payload[],
    asked: [] as Asked[],
    /** What the next list waits for. */
    listing: undefined as Promise<void> | undefined,
    saved: 0,
  };
  const listeners = new Set<(state: LiveState) => void>();
  const viewer = {
    get state() {
      return state;
    },
    subscribe(listener: (state: LiveState) => void) {
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    },
    setActive: () => undefined,
    dispose: () => listeners.clear(),
    openWork: { confirmed: () => false, set: () => undefined },
    show: () => new Promise(() => undefined),
    keepWork: () => {
      hub.saved += 1;
    },
    async list(query: Asked) {
      hub.asked.push(query);
      await hub.listing;
      const { repoIds, mergeReadiness, group } = query.filter ?? {};
      const items = rows.filter(
        (row) =>
          (!repoIds || repoIds.includes(row.repoId)) &&
          (!(mergeReadiness || group === "pulls") || row.prNumber),
      );
      return {
        ...scope,
        items,
        page: snapshot.page,
        ...(group
          ? {
              groupCounts: {
                active: 0,
                pulls: 0,
                queue: 0,
                outsideProgress: 0,
              },
            }
          : {}),
      };
    },
    async change(_kind: "working-set", payload: Payload) {
      hub.calls.push(payload);
      const fault = hub.faults.shift();
      if (fault instanceof Error) throw fault;
      const answer = await fault;
      if (answer) return answer;
      const { repositories: names, expectedRevision } = payload;
      if (names === undefined) return hub.kept;
      if (expectedRevision !== hub.kept.revision)
        throw new ViewerRefusal("stale-revision");
      hub.kept = { repositories: names, revision: hub.kept.revision + 1 };
      return hub.kept;
    },
  } as unknown as LiveViewer;
  window.history.replaceState(null, "", hash);
  const root = document.createElement("div");
  document.body.append(root);
  const { mountRelay } = await import("../relay.ts");
  const close = mountRelay(root, viewer);
  const one = <T extends HTMLElement>(selector: string): T => {
    const node = root.querySelector<T>(selector);
    if (!node) throw new Error(`No ${selector}`);
    return node;
  };
  const set = (patch: Partial<LiveState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  };
  return {
    hub,
    set,
    state: () => state,
    root,
    one,
    trigger: () => one(".repo-picker-open"),
    menu: () => one(".repo-picker-menu"),
    error: () => one(".repo-picker-error"),
    note: () => one(".view-hint .hidden-note"),
    results: () => one(".results-panel").textContent ?? "",
    box: (repo: string) => one<HTMLInputElement>(`input[value="${repo}"]`),
    press: (text: string) =>
      [...one(".repo-picker-menu").querySelectorAll("button")]
        .find(({ textContent }) => textContent === text)
        ?.click(),
    settled: () => new Promise((resolve) => setTimeout(resolve, 5)),
    [Symbol.dispose]() {
      close();
      root.remove();
      window.history.replaceState(null, "", "#work");
    },
  };
}

const only = (...repositories: string[]) => ({ repositories, revision: 4 });

test("a list waits for the choice and asks for it by name", async () => {
  const gate = Promise.withResolvers<void>();
  using relay = await openRelay({ kept: only(DOCS) });
  await until(() => relay.hub.asked.length === 1);
  expect(relay.hub.asked[0]?.filter?.repoIds).toEqual([DOCS]);
  expect(relay.trigger().textContent).toBe("1 of 3 repos");
  // The same person after a new sign-in: nothing is asked or told meanwhile.
  relay.hub.faults.push(gate.promise.then(() => undefined));
  relay.set({ scopeEpoch: 2 });
  await relay.settled();
  expect(relay.hub.asked).toHaveLength(1);
  expect(relay.results()).toContain("Loading work…");
  expect(relay.one(".repo-picker").hidden).toBe(true);
  expect(relay.note().hidden).toBe(true);
  gate.resolve();
  await until(() => relay.hub.asked.length === 2);
  expect(relay.hub.asked[1]?.filter?.repoIds).toEqual([DOCS]);
});

test("a narrowed list says what is hidden, and the counts tell of everything", async () => {
  using relay = await openRelay({ kept: only(DOCS) });
  await until(() => relay.results().includes("Change 2"));
  expect(relay.results()).not.toContain("Change 1");
  expect(relay.note().hidden).toBe(false);
  expect(relay.note().textContent).toBe(
    "2 repositories hidden, 1 ready to merge there. Show all",
  );
  expect(relay.one(".heading-count").textContent).toBe("2");
  expect(relay.one(".count.merge").textContent).toStartWith("2");
  expect(document.title).toStartWith("(2) ");
  relay.note().querySelector("button")?.focus();
  relay.note().querySelector("button")?.click();
  expect(relay.note().hidden).toBe(true);
  expect(document.activeElement).toBe(relay.one("h1"));
  await until(() => relay.results().includes("Change 1"));
  expect(relay.hub.asked.at(-1)?.filter?.repoIds).toBeUndefined();
  expect(relay.hub.kept.repositories).toBeNull();
});

test("an empty list says that a choice stands behind it", async () => {
  using relay = await openRelay({ kept: only(OPS) });
  await until(() => relay.results().includes("Nothing here"));
  expect(relay.results()).toBe("Nothing here in the 1 repository shown.");
  const { length } = relay.hub.asked;
  relay.trigger().click();
  relay.press("None");
  await relay.settled();
  expect(relay.results()).toBe("No repositories chosen.");
  expect(relay.note().textContent).toStartWith("3 repositories hidden, 2 ");
  expect(relay.trigger().textContent).toBe("0 of 3 repos");
  // A filter can't ask for nothing.
  expect(relay.hub.asked).toHaveLength(length);
});

test("a list that can't be read again tells so, also under a choice", async () => {
  using relay = await openRelay({ kept: only(OPS) });
  await until(() => relay.results().includes("Nothing here"));
  const { length } = relay.hub.asked;
  const failed = Promise.withResolvers<void>();
  relay.hub.listing = failed.promise;
  relay.set({ phase: "offline", current: false, parallelWork: true });
  relay.set({ phase: "live", current: true });
  await until(() => relay.hub.asked.length > length);
  failed.reject(new ViewerError("transport"));
  await until(() => relay.results().includes("Work results unavailable."));
  expect(relay.results()).not.toContain("Nothing here");
});

test("an empty list that nothing narrows says so as before", async () => {
  using relay = await openRelay({ rows: [] });
  await until(() => relay.results().includes("No open pull requests"));
});

test("a choice made while a list is on its way asks for the new one", async () => {
  using relay = await openRelay();
  const slow = Promise.withResolvers<void>();
  relay.hub.listing = slow.promise;
  await until(() => relay.hub.asked.length === 1);
  relay.hub.listing = undefined;
  relay.trigger().click();
  relay.box(APP).click();
  await until(() => relay.hub.asked.length === 2);
  await until(() => relay.results().includes("Change 2"));
  slow.resolve();
  await relay.settled();
  expect(relay.results()).not.toContain("Change 1");
});

test("a figure of a day covers every repository", async () => {
  const hash = `#work?ended=${"a".repeat(32)}.failed`;
  using relay = await openRelay({ hash, kept: only(DOCS) });
  const day = () => relay.hub.asked.find(({ filter }) => filter?.endedOn);
  await until(() => day() !== undefined);
  expect(day()?.filter?.repoIds).toBeUndefined();
  expect(relay.note().hidden).toBe(true);
  await until(() => relay.results().includes("Change 1"));
});

test("a page kept on the device does not show under a narrower choice", async () => {
  using relay = await openRelay({ hash: "#work", kept: only(DOCS) });
  relay.hub.listing = new Promise(() => undefined);
  await until(() => relay.hub.asked.some(({ filter }) => filter?.group));
  const page = {
    ...scope,
    items: [pull(APP, 1)],
    page: snapshot.page,
    groupCounts: { active: 1, pulls: 0, queue: 0, outsideProgress: 0 },
  };
  const readAtMs = deviceNow();
  const pages = [
    { scope: "everyone", group: "active", readAtMs, page } as const,
  ];
  relay.set({ phase: "offline", keptWork: { identified: false, pages } });
  expect(relay.results()).toContain("can’t be shown offline");
  relay.trigger().click();
  relay.press("All");
  expect(relay.results()).toContain("Change 1");
});

test("the queue waits for the choice too, and its empty text follows it", async () => {
  using relay = await openRelay({ hash: "#queue", kept: only(DOCS) });
  const grid = () => relay.one(".rq-grid").textContent;
  expect(grid()).toBe("Waiting for Jig.");
  await until(() => grid() === "Nothing here in the 1 repository shown.");
  relay.trigger().click();
  relay.press("None");
  expect(grid()).toBe("No repositories chosen.");
  relay.press("All");
  expect(grid()).toContain("Issue 3");
  // One menu for the choice is enough.
  const own = relay.root.querySelectorAll("select[aria-label='Repository']");
  expect(own.length).toBeGreaterThan(0);
  expect([...own].every((menu) => (menu as HTMLElement).hidden)).toBe(true);
});

test("the choice is read before the first list, while the page catches up", () => {
  expect(readable("working-set", "catching-up", true)).toBe(true);
  expect(readable("working-set", "catching-up")).toBe(false);
});

test("a Hub with a list of work alone has no menu", async () => {
  using relay = await openRelay({ hash: "#work" });
  await until(() => !relay.one(".repo-picker").hidden);
  const { view } = relay.state();
  relay.set({ view: view && { ...view, listed: 4 } });
  expect(relay.one(".repo-picker").hidden).toBe(true);
});

test("Work narrows its groups, and the queue its lines", async () => {
  using relay = await openRelay({ hash: "#work", kept: only(OPS) });
  const work = () => relay.hub.asked.find(({ filter }) => filter?.group);
  await until(() => work() !== undefined);
  expect(work()?.filter).toMatchObject({ group: "active", repoIds: [OPS] });
  await until(() => relay.results().includes("Issue 4"));
  expect(relay.one("h1").textContent?.trim()).toBe("Work");
  // This device keeps no page that is only a part.
  expect(relay.hub.saved).toBe(0);
  location.hash = "#queue";
  await until(() => relay.root.querySelector(".rq-grid") !== null);
  expect(relay.one(".rq-grid").textContent).toContain("Issue 4");
  expect(relay.one(".rq-grid").textContent).not.toContain("Issue 3");
  expect(relay.note().textContent).toStartWith("2 repositories hidden");
  location.hash = "#account";
  await until(() => relay.note().hidden === true);
});

test("a filter by name stays within the choice", async () => {
  using relay = await openRelay({ kept: only(APP, DOCS) });
  await until(() => relay.hub.asked.length === 1);
  const form = relay.one<HTMLFormElement>(".query-form");
  const [named] = form.querySelectorAll("textarea");
  if (!named) throw new Error("No field");
  named.value = `${DOCS}\n${OPS}`;
  form.requestSubmit();
  await until(() => relay.hub.asked.length === 2);
  expect(relay.hub.asked[1]?.filter?.repoIds).toEqual([DOCS]);
});

test("a change that is still checked shows only within the choice", async () => {
  const early = (repoId: string, prNumber: number): ViewerRowUpdate => {
    const { mergeReadiness: _, ...row } = pull(repoId, prNumber);
    return {
      ...row,
      state: "checking",
      checking: true,
      title: `Early ${prNumber}`,
    };
  };
  const rows = [pull(APP, 1), early(APP, 5), early(OPS, 6)];
  using relay = await openRelay({ kept: only(APP), rows });
  await until(() => relay.results().includes("Early 5"));
  expect(relay.results()).not.toContain("Early 6");
});

test("the search keeps to the choice and says so", async () => {
  using relay = await openRelay({ kept: only(DOCS) });
  await until(() => relay.hub.asked.length === 1);
  relay.one(".search-button").click();
  const input = relay.one<HTMLInputElement>(".palette-input");
  input.value = "Change";
  input.dispatchEvent(new Event("input"));
  const looked = () =>
    relay.hub.asked.flatMap(({ filter }) => (filter?.query ? [filter] : []));
  await until(() => looked().length === 1);
  expect(looked()).toEqual([{ query: "Change", repoIds: [DOCS] }]);
  const note = relay.one(".palette .hidden-note");
  expect(note.textContent).toContain("2 repositories hidden");
  note.querySelector("button")?.click();
  expect(document.activeElement).toBe(input);
  await until(() => looked().at(-1)?.repoIds === undefined);
  expect(note.hidden).toBe(true);
  const { length } = looked();
  relay.trigger().click();
  relay.press("None");
  await until(() => relay.one(".search-results").childElementCount === 0);
  expect(relay.one(".palette > [role=status]").textContent).toContain("No ");
  expect(looked()).toHaveLength(length);
});

test("the search waits for the choice too", async () => {
  using relay = await openRelay({ kept: only(DOCS) });
  await until(() => relay.hub.asked.length === 1);
  const gate = Promise.withResolvers<void>();
  relay.hub.faults.push(gate.promise.then(() => undefined));
  relay.set({ scopeEpoch: 2 });
  relay.one(".search-button").click();
  const input = relay.one<HTMLInputElement>(".palette-input");
  input.value = "Change";
  input.dispatchEvent(new Event("input"));
  // Longer than the page waits for the next letter.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const looked = () =>
    relay.hub.asked.flatMap(({ filter }) => (filter?.query ? [filter] : []));
  expect(looked()).toEqual([]);
  expect(relay.one(".palette > [role=status]").textContent).toBe("Searching…");
  gate.resolve();
  await until(() => looked().length === 1);
  expect(looked()).toEqual([{ query: "Change", repoIds: [DOCS] }]);
});

test("a tick narrows at once, and quick ones reach the Hub as one", async () => {
  using relay = await openRelay();
  await until(() => !relay.one(".repo-picker").hidden);
  expect(relay.trigger().textContent).toBe("All 3 repos");
  relay.trigger().click();
  relay.box(DOCS).click();
  expect(relay.trigger().textContent).toBe("2 of 3 repos");
  relay.box(OPS).click();
  expect(relay.trigger().textContent).toBe("1 of 3 repos");
  relay.box(OPS).click();
  await until(() => relay.hub.kept.revision === 2);
  expect(relay.hub.calls.slice(1)).toEqual([
    { repositories: [APP, OPS], expectedRevision: 0 },
    { repositories: [APP, OPS], expectedRevision: 1 },
  ]);
  expect(relay.menu().textContent).toContain("stay hidden until you tick them");
  // Every box ticked by hand means all, also those to come.
  relay.box(DOCS).click();
  await until(() => relay.hub.kept.repositories === null);
  expect(relay.menu().textContent).toContain("show by themselves");
});

test("more than 100 are not chosen by name", async () => {
  const many = Array.from({ length: 102 }, (_, i) => `north/r${i}`);
  using relay = await openRelay({ repositories: many });
  await until(() => !relay.one(".repo-picker").hidden);
  relay.trigger().click();
  relay.box("north/r7").click();
  expect(relay.error().textContent).toContain("up to 100 by name, or all");
  expect(relay.box("north/r7").checked).toBe(true);
  expect(relay.trigger().textContent).toBe("All 102 repos");
  expect(relay.hub.calls).toHaveLength(1);
});

test("a save that fails goes back and is told with the menu closed", async () => {
  using relay = await openRelay({ kept: only(APP, DOCS) });
  await until(() => relay.hub.asked.length === 1);
  relay.trigger().click();
  relay.hub.faults.push(new ViewerError("server-error"));
  relay.box(DOCS).click();
  relay.trigger().click();
  await until(() => !relay.error().hidden);
  expect(relay.menu().hidden).toBe(true);
  expect(relay.menu().contains(relay.error())).toBe(false);
  expect(relay.error().textContent).toContain(
    "Your choice may not have been saved.",
  );
  expect(relay.trigger().textContent).toBe("2 of 3 repos");
  await until(() => relay.hub.asked.at(-1)?.filter?.repoIds?.length === 2);
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(relay.error().hidden).toBe(true);
});

test("with the menu open an error is told inside it", async () => {
  using relay = await openRelay({ kept: only(APP, DOCS) });
  await until(() => relay.hub.asked.length === 1);
  relay.trigger().click();
  relay.hub.faults.push(new ViewerError("server-error"));
  relay.box(DOCS).click();
  await until(() => !relay.error().hidden);
  expect(relay.menu().contains(relay.error())).toBe(true);
  relay.trigger().click();
  expect(relay.menu().contains(relay.error())).toBe(false);
  expect(relay.error().hidden).toBe(false);
});

test("a button of the menu that switches off hands on the focus", async () => {
  using relay = await openRelay();
  await until(() => relay.hub.asked.length === 1);
  relay.trigger().click();
  const [all, none] = [
    ...relay.menu().querySelectorAll<HTMLButtonElement>(".button"),
  ];
  none?.focus();
  none?.click();
  expect(document.activeElement).toBe(relay.menu());
  await until(() => relay.hub.kept.revision === 1);
  all?.focus();
  all?.click();
  expect(document.activeElement).toBe(relay.menu());
  await until(() => relay.hub.kept.revision === 2);
  // A save that fails goes back, and switches off the button in use.
  const save = Promise.withResolvers<WorkingSetState>();
  relay.hub.faults.push(save.promise);
  none?.click();
  all?.focus();
  save.reject(new ViewerError("server-error"));
  await until(() => all?.disabled === true);
  expect(document.activeElement).toBe(relay.menu());
});

test("a choice that changed elsewhere is read again", async () => {
  using relay = await openRelay();
  await until(() => relay.hub.asked.length === 1);
  relay.hub.kept = only(OPS);
  relay.trigger().click();
  relay.box(DOCS).click();
  await until(() => !relay.error().hidden);
  expect(relay.error().textContent).toContain("had changed meanwhile");
  expect(relay.trigger().textContent).toBe("1 of 3 repos");
  await until(() => relay.hub.asked.at(-1)?.filter?.repoIds?.[0] === OPS);
  relay.box(DOCS).click();
  await until(() => relay.hub.kept.revision === 5);
  expect(relay.hub.kept.repositories).toEqual([DOCS, OPS]);
});

test("a choice that can't be read shows all, says so and is asked for again", async () => {
  using relay = await openRelay({ kept: only(DOCS) });
  relay.hub.faults.push(new ViewerError("server-error"));
  relay.set({ scopeEpoch: 2 });
  await until(() => !relay.error().hidden);
  expect(relay.error().textContent).toContain("so all are shown");
  expect(relay.trigger().textContent).toBe("All 3 repos");
  await until(() => relay.hub.asked.at(-1)?.filter?.repoIds === undefined);
  const { length } = relay.hub.calls;
  relay.set({ now: NOW + 29_000 });
  expect(relay.hub.calls).toHaveLength(length);
  relay.set({ now: NOW + 30_000 });
  await until(() => relay.trigger().textContent === "1 of 3 repos");
  expect(relay.error().hidden).toBe(true);
  relay.hub.faults.push(new ViewerError("server-error"));
  relay.set({ scopeEpoch: 3 });
  await until(() => !relay.error().hidden);
  // A connection that comes back does not wait.
  relay.set({ phase: "connecting" });
  relay.set({ phase: "live" });
  await until(() => relay.trigger().textContent === "1 of 3 repos");
});

test("a Hub without the route has the menu of each list", async () => {
  using relay = await openRelay();
  relay.hub.faults.push(new ViewerRefusal("not-found"));
  relay.set({ scopeEpoch: 2 });
  const bar = () =>
    relay.one<HTMLSelectElement>("select[aria-label='Repository']");
  await until(() => !bar().hidden);
  expect([...bar().options].map(({ value }) => value)).toEqual(["", ...THREE]);
  expect(relay.one(".repo-picker").hidden).toBe(true);
  location.hash = "#queue";
  await until(() => relay.root.querySelector(".rq-grid") !== null);
  await until(() => !bar().hidden);
});

test("a Hub that lost the route meanwhile gives the menu back at a save", async () => {
  using relay = await openRelay({ kept: only(DOCS) });
  await until(() => relay.hub.asked.length === 1);
  expect(relay.one("select[aria-label='Repository']").hidden).toBe(true);
  relay.hub.faults.push(new ViewerRefusal("not-found"));
  relay.trigger().click();
  relay.box(APP).click();
  await until(() => relay.one(".repo-picker").hidden === true);
  expect(relay.one("select[aria-label='Repository']").hidden).toBe(false);
  await until(() => relay.hub.asked.at(-1)?.filter?.repoIds === undefined);
});

test("one repository needs no choice, and its list waits for none", async () => {
  using relay = await openRelay({ repositories: [APP], kept: only(DOCS) });
  await until(() => relay.hub.asked.length === 1);
  expect(relay.hub.calls).toEqual([]);
  expect(relay.one(".repo-picker").hidden).toBe(true);
  expect(relay.note().hidden).toBe(true);
});

test("an answer for the person before counts for nobody", async () => {
  using relay = await openRelay({ kept: only(DOCS) });
  await until(() => relay.hub.asked.length === 1);
  const late = Promise.withResolvers<void>();
  relay.hub.faults.push(late.promise.then(() => undefined));
  relay.trigger().click();
  relay.box(APP).click();
  relay.hub.kept = { repositories: null, revision: 0 };
  relay.set({ scopeEpoch: 2 });
  await until(() => relay.one(".repo-picker").hidden === false);
  expect(relay.trigger().textContent).toBe("All 3 repos");
  // The save of the one before holds up nobody.
  relay.box(DOCS).click();
  await until(() => relay.hub.kept.revision === 1);
  late.resolve();
  await relay.settled();
  expect(relay.trigger().textContent).toBe("2 of 3 repos");
  expect(relay.error().hidden).toBe(true);
  const read = Promise.withResolvers<WorkingSetState>();
  relay.hub.faults.push(read.promise);
  relay.set({ scopeEpoch: 3 });
  relay.set({ scopeEpoch: 4 });
  await until(() => relay.trigger().textContent === "2 of 3 repos");
  read.resolve(only(OPS));
  await relay.settled();
  expect(relay.trigger().textContent).toBe("2 of 3 repos");
});

test("while the Hub confirms who reads, no name is shown", async () => {
  using relay = await openRelay();
  await until(() => !relay.one(".repo-picker").hidden);
  relay.trigger().click();
  relay.set({ withheld: true, authority: undefined, phase: "connecting" });
  expect(relay.menu().hidden).toBe(true);
  expect(relay.one<HTMLButtonElement>(".repo-picker-open").disabled).toBe(true);
  expect(relay.trigger().title).toBe("Waiting for Jig.");
  expect(relay.trigger().textContent).toBe("All 3 repos");
});

test("the menu finds, closes by itself and keeps the page's letters away", async () => {
  const six = [...THREE, "south/web", "south/api", "west/app"];
  using relay = await openRelay({ repositories: six });
  await until(() => !relay.one(".repo-picker").hidden);
  const heard: string[] = [];
  const hear = ({ key }: KeyboardEvent) => heard.push(key);
  document.addEventListener("keydown", hear);
  const press = (key: string, ctrlKey = false) =>
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true }),
    );
  relay.trigger().click();
  const find = relay.one<HTMLInputElement>(".repo-picker input[type=search]");
  expect(document.activeElement).toBe(find);
  find.value = "SOUTH";
  find.dispatchEvent(new Event("input"));
  const offered = [...relay.menu().querySelectorAll("li")].filter(
    ({ hidden }) => !hidden,
  );
  expect(offered.map(({ textContent }) => textContent)).toEqual([
    "apisouth",
    "opssouth",
    "websouth",
  ]);
  press("j");
  press("k", true);
  expect(heard).toEqual(["k"]);
  press("Escape");
  expect(relay.menu().hidden).toBe(true);
  expect(document.activeElement).toBe(relay.trigger());
  relay.trigger().click();
  expect(find.value).toBe("");
  relay.one<HTMLElement>(".search-button").focus();
  expect(relay.menu().hidden).toBe(true);
  document.removeEventListener("keydown", hear);
});
