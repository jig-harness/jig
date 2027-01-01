// Scope: the tab Merges of the Inbox: which pull requests it holds for whom,
// that it says of them what Merge says, and a merge followed there to its end.
import { expect, test } from "bun:test";
import type {
  MergeControl,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { isTheirs, theirItems } from "../inbox-pulls.ts";
import { MergeList, type MergePageContext } from "../merge-list.ts";
import { mountRelay } from "../relay.ts";
import { inboxHref, relayHref } from "../routes.ts";
import { WorkList } from "../work-list.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, ready, scope, snapshot } from "./fixtures.ts";
import { withStorage } from "./storage.ts";

useDocument();

const { mergeTarget } = ready;
if (!mergeTarget) throw new Error("The fixture has no merge target");
const idOf = (prNumber: number) => `pull:github.com:1001:${prNumber}`;

function pull(
  prNumber: number,
  over: Partial<ViewerRowUpdate> = {},
): ViewerRowUpdate {
  const repoId = over.repoId ?? ready.repoId;
  return {
    ...ready,
    workId: idOf(prNumber),
    prNumber,
    title: `Change ${prNumber}`,
    url: `https://github.com/${repoId}/pull/${prNumber}`,
    mergeTarget: { ...mergeTarget, repoId, prNumber } as NonNullable<
      ViewerRowUpdate["mergeTarget"]
    >,
    ...over,
  };
}
const waits: Partial<ViewerRowUpdate> = {
  state: "blocked",
  mergeReadiness: "blocked",
};
const readyItem = ({
  workId,
  repoId,
  prNumber,
  title,
}: ViewerRowUpdate): ViewerInboxItem => ({
  inboxId: `merge-ready:${workId}`,
  occurrenceId: `merge-ready:${workId}`,
  workId,
  repoId,
  category: "merge-ready",
  summary: `Ready to merge: PR #${prNumber} · ${title}`,
  createdAtMs: NOW - 60_000,
});

const blockerItem = (row: ViewerRowUpdate): ViewerInboxItem => {
  const inboxId = `pull-review:${row.workId}:head:approval`;
  return {
    ...readyItem(row),
    inboxId,
    occurrenceId: inboxId,
    category: "review-ready",
    summary: `Approval needed: PR #${row.prNumber} · ${row.title}`,
  };
};

const people = {
  merges: { capabilities: ["work.read", "work.merge"] },
  reads: { capabilities: ["work.read"] },
  reviews: {
    capabilities: ["work.read"],
    workIdentities: [{ source: "github.com", id: "Octo" }],
  },
} as const;
type Person = keyof typeof people;

const viewOf = (
  rows: readonly ViewerRowUpdate[],
  items = rows
    .filter(({ mergeReadiness }) => mergeReadiness === "ready")
    .map(readyItem),
) => ({
  cursor: snapshot.cursor,
  streamSeq: snapshot.streamSeq,
  health: snapshot.health,
  rows: new Map(rows.map((row) => [row.workId, row])),
  inbox: new Map(items.map((item) => [item.inboxId, item])),
});

const stateFor = (person: Person, rows: readonly ViewerRowUpdate[]) =>
  ({
    authority: {
      ...hello,
      ...people[person],
      repositories: [...new Set(rows.map(({ repoId }) => repoId))],
    },
    view: viewOf(rows),
    phase: "live",
    confirmedAtMs: NOW,
    current: true,
    dataVersion: 1,
    scopeEpoch: 1,
    now: NOW,
  }) as unknown as LiveState;

/** The dashboard at `hash`, over a Hub held in memory. */
async function open(
  person: Person,
  rows: readonly ViewerRowUpdate[],
  hash = inboxHref("merges"),
  chosen: readonly string[] | null = null,
  /** What a read of one item finds beside the live rows. */
  others = new Map<string, ViewerRowUpdate>(),
) {
  let state = stateFor(person, rows);
  let served = rows;
  const controls = new Map<string, Partial<MergeControl>>();
  const wishes: Record<string, unknown>[] = [];
  const listeners = new Set<(next: LiveState) => void>();
  /** Where the Hub's log stands, and a read just after the newest feed. */
  const at = (later = 0) => ({ serial: state.dataVersion, atMs: NOW + later });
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
    status: async () => ({ serverTimeMs: NOW, messages: [], more: 0 }),
    list: async () => ({ ...scope, items: served, page: snapshot.page }),
    show: async (workId: string) => {
      const row =
        others.get(workId) ?? served.find((one) => one.workId === workId);
      if (!row) throw new Error("not found");
      return { row, readPosition: at(1) };
    },
    merge: async (workId: string) => {
      const { prNumber, title, evidenceRevision, mergeReadiness } =
        served.find((one) => one.workId === workId) ?? pull(1, waits);
      const isReady = mergeReadiness === "ready";
      return {
        ...scope,
        items: [
          {
            workId,
            repoId: ready.repoId,
            prNumber,
            title,
            evidenceRevision,
            headSha: "a".repeat(40),
            baseRef: "main",
            comparison: {
              baseSha: "b".repeat(40),
              files: [{ path: "src/a.ts" }],
              checks: [],
            },
            button: isReady && person === "merges" ? "merge" : "none",
            whenReady: "unavailable",
            waitsFor: isReady ? [] : ["checks"],
            ...controls.get(workId),
          },
        ],
      };
    },
    change: async (kind: string, payload: Record<string, unknown>) => {
      if (kind === "decision.list" || kind === "task.list")
        return { waiting: [], settled: [], waitingInAll: 0 };
      if (kind === "working-set") return { repositories: chosen, revision: 1 };
      wishes.push({ kind, ...payload });
      return { requestId: "req-1", state: "recorded", recordedAtMs: NOW };
    },
  } as unknown as LiveViewer;
  const root = document.createElement("div");
  document.body.append(root);
  location.hash = hash;
  const unmount = mountRelay(root, viewer);
  const all = (selector: string) =>
    [...root.querySelectorAll<HTMLElement>(selector)].filter(
      (node) => !node.closest("[hidden]"),
    );
  const said = (selector: string) =>
    all(selector).map(({ textContent }) => textContent);
  return {
    root,
    all,
    said,
    others,
    controls,
    wishes,
    set(patch: Partial<LiveState>, listRows?: readonly ViewerRowUpdate[]) {
      state = { ...state, ...patch, dataVersion: state.dataVersion + 1 };
      if (state.view)
        state = { ...state, view: { ...state.view, readPosition: at() } };
      served = listRows ?? [...(state.view?.rows.values() ?? [])];
      for (const listener of listeners) listener(state);
    },
    titles: () => said(".inbox-merges .record-title"),
    tab: () => said(".inbox-tabs a[aria-current] .tab-label"),
    /** What the menu and the four tabs count. */
    counts: () =>
      [".relay-nav .count.inbox", ".inbox-tabs a"].flatMap((selector) =>
        [...root.querySelectorAll<HTMLElement>(selector)].map((node) => {
          const count = node.matches("a") ? node.querySelector(".count") : node;
          return count?.hasAttribute("hidden")
            ? ""
            : (count?.firstChild?.textContent ?? "");
        }),
      ),
    async press(label: string, within = ".work-detail") {
      const find = () =>
        all(`${within} button`).find(
          (node) =>
            node.textContent === label && !node.hasAttribute("disabled"),
        );
      await until(() => find() !== undefined);
      find()?.click();
    },
    [Symbol.dispose]() {
      unmount();
      root.remove();
      location.hash = "";
    },
  };
}
const settled = (page: Awaited<ReturnType<typeof open>>) =>
  until(() => page.root.querySelector(".inbox-merges .merge-state") !== null);

test("the tab gives the order, the reason and the changed lines that Merge gives", async () => {
  const rows = [
    pull(1),
    pull(2, { additions: 30, deletions: 10 }),
    pull(3, { priority: 1, additions: 5, deletions: 0 }),
    pull(4, { priority: null, additions: 90, deletions: 0 }),
    pull(5, { priority: 3, openedOutside: true }),
  ];
  using page = await open("merges", rows);
  await settled(page);
  const viewer = {
    state: stateFor("merges", rows),
    list: async () => ({ ...scope, items: rows, page: snapshot.page }),
  } as unknown as LiveViewer;
  const merge = new WorkList(viewer, "merge", () => undefined);
  merge.update(viewer.state, undefined, true);
  await until(() => merge.root.querySelector(".merge-state") !== null);
  const factsOf = (root: ParentNode) =>
    [".record-title", ".merge-state", ".merge-lines", ".merge-reason p"].map(
      (selector) =>
        [...root.querySelectorAll(selector)].map(
          ({ textContent }) => textContent,
        ),
    );
  const list = page.root.querySelector(".inbox-merges");
  if (!list) throw new Error("No list");
  expect(factsOf(list)).toEqual(factsOf(merge.root));
  expect(page.titles()).toEqual([3, 5, 4, 2, 1].map((n) => `Change ${n}`));
  // What nobody reports stays empty.
  expect(factsOf(list)[2]).toEqual(["5 lines", "", "90 lines", "40 lines", ""]);
  merge.dispose();
});

test("each person sees what they may merge or are asked to review, and the rest as a number", async () => {
  const rows = [
    pull(1),
    pull(2, { requestedReviewers: ["octo"] }),
    pull(3, { ...waits, requestedReviewers: ["octo", "example/team"] }),
    pull(4, waits),
    pull(5, { ...waits, isDraft: true, requestedReviewers: ["octo"] }),
  ];
  const seen = async (person: Person) => {
    using page = await open(person, rows);
    await until(() => page.said(".merge-elsewhere").length > 0);
    const answer = [
      page.titles(),
      page.said(".merge-elsewhere"),
      page.counts(),
    ];
    return answer;
  };
  const link = "See them in Work";
  // Said only where one of them is not listed.
  const team = "Reviews asked of a team are not listed here.";
  const unknown =
    "Jig cannot tell which login is yours for some repositories. To look for review requests there, open Work and choose Everyone.";
  expect(await seen("merges")).toEqual([
    ["Change 1", "Change 2"],
    [`3 open pull requests not ready to merge. ${team} ${unknown} ${link}`],
    ["2", "2", "", "", "2"],
  ]);
  expect(await seen("reads")).toEqual([
    [],
    [
      `3 open pull requests not ready to merge. 2 open pull requests ready for somebody who may merge. ${team} ${unknown} ${link}`,
    ],
    ["", "", "", "", ""],
  ]);
  expect(await seen("reviews")).toEqual([
    ["Change 2", "Change 3"],
    [
      `2 open pull requests not ready to merge. 1 open pull request ready for somebody who may merge. ${link}`,
    ],
    ["2", "2", "", "", "2"],
  ]);
});

const pullCases = [false, true].flatMap((inFeed) =>
  [false, true].flatMap((ready) =>
    [false, true].flatMap((namedReview) =>
      [false, true].map((mayMerge) => ({
        inFeed,
        ready,
        namedReview,
        mayMerge,
      })),
    ),
  ),
);

test.each(pullCases)(
  "Merges and the Inbox agree for %j",
  async ({ inFeed, ready, namedReview, mayMerge }) => {
    const row = pull(1, {
      ...(ready ? {} : waits),
      requestedReviewers: namedReview ? ["octo"] : [],
    });
    const item = ready ? readyItem(row) : blockerItem(row);
    const view = viewOf([row], inFeed ? [item] : []);
    const person = mayMerge ? "merges" : "reviews";
    const authority = {
      ...hello,
      repositories: [row.repoId],
      capabilities: [...people[person].capabilities],
      workIdentities: [...people.reviews.workIdentities],
    };
    const waiting = (ready && mayMerge) || namedReview;
    const count = waiting ? "1" : "";
    using page = await open(person, [row]);
    page.set({ authority, view });
    await until(
      () =>
        page.titles().length > 0 || page.said(".merge-elsewhere").length > 0,
    );
    expect(page.titles()).toEqual(waiting ? ["Change 1"] : []);
    expect(page.counts()).toEqual([count, count, "", "", count]);

    using all = await open(person, [row], inboxHref());
    all.set({ authority, view });
    expect(all.all(".inbox-row").length).toBe(Number(waiting));
    expect(all.counts()).toEqual([count, count, "", "", count]);
    expect(all.said(".heading-count")).toEqual([count]);
  },
);

test("a login counts at its own forge only, and nothing is left out before the Hub names the person", () => {
  const row = pull(1, { requestedReviewers: ["octo"] });
  const asks = (source: string, id: string) =>
    isTheirs(row, {
      now: NOW,
      authority: {
        ...hello,
        capabilities: ["work.read"],
        repositories: [row.repoId],
        workIdentities: [{ source, id }],
      },
    });
  expect(asks("github.com", "OCTO")).toBe(true);
  expect(asks("forge.example", "octo")).toBe(false);
  expect(asks("github.com", "octopus")).toBe(false);
  expect(isTheirs(row, { authority: undefined, now: NOW })).toBe(true);
  // A review that is asked for is one item, also where the Hub sent one.
  const state = stateFor("reviews", [row]);
  expect(theirItems(state).map(({ inboxId }) => inboxId)).toEqual([
    `merge-ready:${row.workId}`,
  ]);
  const { view } = state;
  if (!view) throw new Error("No view");
  expect(
    theirItems({ ...state, view: { ...view, inbox: new Map() } }).map(
      ({ inboxId, workId }) => [inboxId, workId],
    ),
  ).toEqual([[`review-asked:${row.workId}`, row.workId]]);
});

test("merge access does not make an unassigned blocker wait in the Inbox", async () => {
  const first = pull(1);
  const nobody = pull(2, waits);
  const yours = pull(3, { ...waits, requestedReviewers: ["octo"] });
  const rows = [first, nobody, yours];
  const view = viewOf(rows, [
    readyItem(first),
    blockerItem(nobody),
    blockerItem(yours),
  ]);
  const authority: NonNullable<LiveState["authority"]> = {
    ...hello,
    capabilities: [...people.merges.capabilities],
    repositories: [first.repoId],
    workIdentities: [{ source: "github.com", id: "octo" }],
  };
  using page = await open("merges", rows);
  page.set({ authority, view });
  await settled(page);
  expect(page.titles()).toEqual(["Change 1", "Change 3"]);
  expect(page.counts()).toEqual(["2", "2", "", "", "2"]);
  expect(page.said(".merge-elsewhere")).toEqual([
    "1 open pull request not ready to merge. See them in Work",
  ]);
  using all = await open("merges", rows, inboxHref());
  all.set({ authority, view });
  await until(() => all.all(".inbox-row").length > 0);
  expect(all.said(".inbox-group")).toContain("Pull requests · 2");
  expect(all.said(".inbox-row .record-title")).toEqual([
    "Merge “Change 1”?",
    "Approve “Change 3”?",
  ]);
  expect(all.counts()).toEqual(["2", "2", "", "", "2"]);
});

test("a same-forge login without an owner association does not establish a named review", () => {
  const first = pull(1, { ...waits, requestedReviewers: ["octo"] });
  const second = pull(2, {
    ...waits,
    repoId: "another/site",
    requestedReviewers: ["OCTO"],
  });
  const state = stateFor("reviews", [first, second]);
  const authority: NonNullable<LiveState["authority"]> = {
    ...hello,
    capabilities: ["work.read"],
    repositories: ["example/app", "another/site"],
    workIdentities: [
      { source: "github.com", id: "octo" },
      { source: "github.com", id: "other-octo" },
    ],
  };
  const view = viewOf([first, second], [blockerItem(second)]);
  expect(theirItems({ ...state, authority, view })).toEqual([]);
  const onlyOcto = [{ source: "github.com", id: "octo" }];
  expect(
    theirItems({
      ...state,
      authority: { ...authority, workIdentities: onlyOcto },
      view,
    }),
  ).toEqual([]);
  expect(
    isTheirs(first, {
      now: NOW,
      authority: {
        ...authority,
        repositories: ["EXAMPLE/app", "example/docs"],
        workIdentities: onlyOcto,
      },
    }),
  ).toBe(true);
  expect(
    isTheirs(
      { ...first, requestedReviewers: ["example/team"] },
      {
        now: NOW,
        authority: {
          ...authority,
          repositories: ["example/app"],
          workIdentities: [{ source: "github.com", id: "example/team" }],
        },
      },
    ),
  ).toBe(false);
});

test("Merges keeps order for the same page and starts again on another page", () => {
  const one = pull(1);
  const two = pull(2);
  const three = pull(3);
  const state = stateFor("merges", [one, two, three]);
  const list = new MergeList({ isSettled: () => false });
  const first = {
    keepOrder: true,
    limit: 1,
    filter: {},
    index: 1,
    cursor: undefined,
  };
  const second = { ...first, index: 2, cursor: "next" };
  const shown = (row: ViewerRowUpdate, page: MergePageContext) => {
    const { suggested, tab } = list.of(
      [{ row, status: "ready" }],
      state,
      true,
      page,
    );
    return [...suggested, ...(tab?.arrivals ?? [])].map(
      ({ row }) => row.workId,
    );
  };
  expect(shown(one, first)).toEqual([one.workId]);
  expect(shown(two, second)).toEqual([two.workId]);
  expect(shown(three, second)).toEqual([two.workId, three.workId]);
  list.acceptPage(true);
  expect(
    shown(three, { ...second, filter: { titleContains: "Change 3" } }),
  ).toEqual([three.workId]);
});

test("the tab covers all repositories, and says so where the other pages show fewer", async () => {
  const rows = [pull(1), pull(2, { repoId: "example/site" })];
  const covers = (page: Awaited<ReturnType<typeof open>>) =>
    page.said(".inbox-merges-covers");
  using fewer = await open("merges", rows, undefined, ["example/app"]);
  await settled(fewer);
  await until(() => covers(fewer).length > 0);
  expect(fewer.titles().toSorted()).toEqual(["Change 1", "Change 2"]);
  expect(covers(fewer)).toEqual([
    "Merges covers all your repositories. The other pages show 1 of 2.",
  ]);
  using every = await open("merges", rows);
  await settled(every);
  expect(covers(every)).toEqual([]);
});

test("All shows three pull requests and the way to the others", async () => {
  const shown = async (count: number) => {
    using page = await open(
      "merges",
      Array.from({ length: count }, (_, index) => pull(index + 1)),
      inboxHref(),
    );
    await until(() => page.all(".inbox-row").length > 0);
    const answer = [
      page.all(".inbox-row").length,
      page
        .all('.inbox-list a[href="#inbox?tab=merges"]')
        .filter((node) => !node.closest(".inbox-tabs"))
        .map(({ textContent }) => textContent),
      page.said(".inbox-group").filter((text) => text?.startsWith("Pull")),
      page.counts(),
    ];
    return answer;
  };
  expect(await shown(3)).toEqual([
    3,
    [],
    ["Pull requests · 3"],
    ["3", "3", "", "", "3"],
  ]);
  expect(await shown(5)).toEqual([
    3,
    ["See all 5 in Merges"],
    ["Pull requests · 5"],
    ["5", "5", "", "", "5"],
  ]);
});

test("a merge is followed in the tab from the press to GitHub's answer", () =>
  withStorage(async () => {
    const first = pull(1);
    using page = await open("merges", [first, pull(2)]);
    await settled(page);
    const at = inboxHref("merges", first.workId);
    await page.press("Merge");
    // Asking to merge the first pick chooses it, under the same tab.
    expect(location.hash).toBe(at);
    const dialog = page.root.querySelector(".work-detail dialog");
    expect(dialog?.textContent).toContain("a".repeat(40));
    await page.press("Merge", ".work-detail dialog");
    await until(() => page.wishes.length > 0);
    expect(page.wishes).toMatchObject([
      { workId: first.workId, mode: "merge", expectedHeadSha: "a".repeat(40) },
    ]);
    const wish = {
      requestId: "req-1",
      mode: "merge",
      askedBy: "viewer",
      askedAtMs: NOW,
      endsAtMs: NOW + 600_000,
      headSha: "a".repeat(40),
    } as const;
    const follow = async (
      control: Partial<MergeControl>,
      rows: ViewerRowUpdate[],
      text: string,
    ) => {
      page.controls.set(first.workId, { button: "none", ...control });
      // The Hub's item goes with the press. The pull request stays open here.
      page.set({ view: viewOf(rows, [readyItem(pull(2))]) });
      await until(() => page.said(".work-detail").join().includes(text));
      expect([location.hash, page.tab()]).toEqual([at, ["Merges"]]);
    };
    const next = { ...first, evidenceRevision: 10 };
    await follow(
      { wish: { ...wish, stage: "sending" } } as Partial<MergeControl>,
      [next, pull(2)],
      "Requested by viewer.",
    );
    page.others.set(first.workId, { ...next, state: "merged" });
    await follow(
      {
        wish: { ...wish, stage: "merged", mergeCommitSha: "c".repeat(40) },
      } as Partial<MergeControl>,
      [pull(2)],
      "GitHub confirmed ccccccc.",
    );
    expect(page.said(".work-detail .merge-why")).toEqual([
      "This pull request is merged.",
    ]);
    expect(page.titles()).toEqual(["Change 2"]);
  }));

test("a merge asked for under Merges leaves the numbers at once, and its row keeps its place", () =>
  withStorage(async () => {
    const [first, second, third] = [pull(1), pull(2), pull(3)];
    const rows = [first, second, third];
    using page = await open("merges", rows);
    await settled(page);
    const order = page.titles();
    const top = rows.find(({ title }) => title === order[0]);
    if (!top) throw new Error("No first row");
    await page.press("Merge");
    await page.press("Merge", ".work-detail dialog");
    await until(() => page.wishes.length > 0);
    // The Hub takes its card away. The row is ready until GitHub answers.
    const others = rows.filter((row) => row !== top).map(readyItem);
    const checked = { ...top, evidenceRevision: top.evidenceRevision + 1 };
    if (checked.mergeTarget)
      checked.mergeTarget = {
        ...checked.mergeTarget,
        headSha: "a".repeat(40),
        evidenceRevision: checked.evidenceRevision,
      };
    const after = rows.map((row) => (row === top ? checked : row));
    page.set({ view: viewOf(after, others) });
    await until(() => page.counts()[0] === "2");
    expect(page.counts()).toEqual(["2", "2", "", "", "2"]);
    expect(page.said(".heading-count")).toEqual(["2"]);
    expect(page.titles()).toEqual(order);
    // Another page in between brings it back into no number.
    location.hash = "#work";
    await until(() => page.said("h1").join().includes("work"));
    expect(page.counts()[0]).toBe("2");
    location.hash = inboxHref();
    await until(() => page.all(".inbox-row").length > 0);
    expect(page.counts()).toEqual(["2", "2", "", "", "2"]);
    expect(page.all(".inbox-row").length).toBe(2);
    // GitHub did not merge it, and the Hub's card waits again.
    page.set({ view: viewOf(after) });
    expect(page.counts()).toEqual(["3", "3", "", "", "3"]);
  }));

test("a newer commit while the confirmation is open sends nothing", () =>
  withStorage(async () => {
    const first = pull(1);
    using page = await open(
      "merges",
      [first],
      inboxHref("merges", first.workId),
    );
    await page.press("Merge");
    page.controls.set(first.workId, {
      headSha: "d".repeat(40),
      evidenceRevision: 10,
    });
    await page.press("Merge", ".work-detail dialog");
    const notice =
      "This request changed. Close this window and review it again.";
    await until(() => page.said("[data-confirmation-notice]").includes(notice));
    expect(page.wishes).toEqual([]);
    // Asked again, it is about the commit that is there now.
    await page.press("Cancel", ".work-detail dialog");
    page.set({ view: viewOf([pull(1, { evidenceRevision: 10 })]) });
    const dialog = page.root.querySelector<HTMLDialogElement>(
      ".work-detail dialog",
    );
    await until(() => {
      dialog?.close();
      page.root
        .querySelector<HTMLButtonElement>(".merge-standing .button")
        ?.click();
      return dialog?.textContent?.includes("d".repeat(40)) === true;
    });
    expect(page.wishes).toEqual([]);
  }));

test("an opened pull request says why it does not wait for the person", async () => {
  const rows = [pull(1), pull(2, waits)];
  const says = async (
    person: Person,
    workId: string,
    row?: ViewerRowUpdate,
  ) => {
    const others = new Map(row && [[workId, row]]);
    const hash = inboxHref("merges", workId);
    using page = await open(person, rows, hash, null, others);
    await until(
      () =>
        page.said(".work-detail h2").length > 0 ||
        page.said(".work-detail .notice").join().includes("unavailable"),
    );
    const answer = [
      page.tab(),
      page.said(".work-detail .merge-why"),
      page.said(".work-detail .detail-back"),
      page
        .all(".work-detail .detail-links a")
        .map((node) => node.getAttribute("href")),
    ];
    return answer;
  };
  const tab = ["Merges"];
  const way = ["← Merges"];
  expect(await says("merges", idOf(1))).toEqual([
    tab,
    [],
    way,
    [relayHref("work", idOf(1))],
  ]);
  expect(await says("reads", idOf(1))).toEqual([
    tab,
    ["This pull request is ready for somebody who may merge."],
    way,
    [relayHref("work", idOf(1))],
  ]);
  expect(await says("merges", idOf(2))).toEqual([
    tab,
    ["This pull request is not ready to merge. Work lists it until it is."],
    way,
    [relayHref("work", idOf(2))],
  ]);
  expect(
    await says(
      "merges",
      idOf(3),
      pull(3, { state: "merged", closedAtMs: NOW }),
    ),
  ).toEqual([
    tab,
    ["This pull request is merged."],
    way,
    [relayHref("work", idOf(3))],
  ]);
  // One that the person may not see is like one that is not there.
  expect(await says("merges", idOf(9))).toEqual([tab, [], way, []]);
});

/** The view in which only `sent` have a card of the Hub. */
const viewWith = (
  rows: readonly ViewerRowUpdate[],
  sent: readonly ViewerInboxItem[],
) => ({ view: viewOf(rows, [...sent]) });

test("a pull request stays open and in focus while the Hub's card and its row take turns", async () => {
  const [first, second] = [pull(1), pull(2)];
  const rows = [first, second];
  const occurrenceId = `merge-ready:${second.workId}:${"a".repeat(40)}`;
  const card = { ...readyItem(second), inboxId: occurrenceId, occurrenceId };
  for (const start of [`merge-ready-row:${second.workId}`, card.inboxId]) {
    const isSent = start === card.inboxId;
    using page = await open("merges", rows, inboxHref());
    page.controls.set(second.workId, { occurrenceId });
    page.set(viewWith(rows, isSent ? [card] : []));
    const title = () =>
      page.all(".inbox-row .record-title").find(({ textContent }) => {
        return textContent?.includes("Change 2");
      });
    title()?.focus();
    expect(document.activeElement).toBe(title() ?? null);
    location.hash = inboxHref("all", start);
    const opened = () => [
      page.said(".work-detail h2"),
      page.said(".inbox-row .record-title"),
      page.said(".inbox-row .record-title[aria-current]"),
      page.counts(),
    ];
    const open2 = [
      ["Merge “Change 2”?"],
      ["Merge “Change 1”?", "Merge “Change 2”?"],
      ["Merge “Change 2”?"],
      ["2", "2", "", "", "2"],
    ];
    await until(() => page.said(".work-detail h2").join() === open2[0]?.[0]);
    expect(opened()).toEqual(open2);
    for (const sent of [!isSent, isSent, !isSent]) {
      title()?.focus();
      page.set(viewWith(rows, sent ? [card] : []));
      expect(opened()).toEqual(open2);
      expect(document.activeElement).toBe(title() ?? null);
    }
    // Closed, the row that opened it has the focus again.
    location.hash = inboxHref();
    await until(() => document.activeElement === title());
  }
});

test("in All, a new pull request stands after those already shown", async () => {
  const rows = [pull(1), pull(2), pull(3)];
  const [first, second, third] = rows as [
    ViewerRowUpdate,
    ViewerRowUpdate,
    ViewerRowUpdate,
  ];
  using page = await open("merges", rows, inboxHref());
  const show = (...ready: ViewerRowUpdate[]) => {
    page.set(viewWith(ready, ready.map(readyItem)));
    return page.said(".inbox-row .record-title");
  };
  const named = (...numbers: number[]) =>
    numbers.map((n) => `Merge “Change ${n}”?`);
  expect(show(second)).toEqual(named(2));
  expect(show(first, second)).toEqual(named(2, 1));
  expect(show(first, second, third)).toEqual(named(2, 1, 3));
  // One that left and comes back is new.
  expect(show(first, third)).toEqual(named(1, 3));
  expect(show(first, second, third)).toEqual(named(1, 3, 2));
});

test("an address of an item outside the list still opens its pull request", async () => {
  const [first, nobodys] = [pull(1), pull(2, waits)];
  const rows = [first, nobodys];
  const card = readyItem(first);
  const later = { ...card, inboxId: `${card.inboxId}:later` };
  const blocker = blockerItem(nobodys);
  for (const [item, title, marked] of [
    [later, "Merge “Change 1”?", ["Merge “Change 1”?"]],
    [blocker, "Approve “Change 2”?", []],
  ] as const) {
    using page = await open("merges", rows, inboxHref("all", item.inboxId));
    page.set(viewWith(rows, [card, later, blocker]));
    await until(() => page.said(".work-detail h2").length > 0);
    expect(page.said(".work-detail h2")).toEqual([title]);
    expect(page.said(".inbox-row .record-title[aria-current]")).toEqual([
      ...marked,
    ]);
    // It opens, and is counted no second time.
    expect(page.counts()).toEqual(["1", "1", "", "", "1"]);
  }
});

test("a newer commit's card does not open in place of the one in the address", async () => {
  const row = pull(1);
  const [old, next] = ["a", "b"].map((sha) => ({
    ...readyItem(row),
    inboxId: `merge-ready:${row.workId}:${sha.repeat(40)}`,
  }));
  if (!old || !next) throw new Error("No cards");
  using page = await open("merges", [row], inboxHref("all", old.inboxId));
  page.set(viewWith([row], [old]));
  await until(() => page.said(".work-detail h2").length > 0);
  page.set(viewWith([row], [next]));
  expect(page.said(".work-detail h2")).toEqual([]);
  expect(page.said(".work-detail").join()).toContain(
    "This item is no longer in your Inbox.",
  );
});

test("a pull request that merges by itself, or whose merge has no known end, is no second item", async () => {
  const automatic = pull(1, { autoMergeUntilMs: NOW + 60_000 });
  const unknown = pull(2);
  const rows = [automatic, unknown, pull(3)];
  const escalated: ViewerInboxItem = {
    ...readyItem(unknown),
    inboxId: "merge-escalation:req-2",
    occurrenceId: "merge-escalation:req-2",
    category: "escalated-effect",
    summary: "Merge outcome unknown: PR #2 · Change 2",
  };
  using page = await open("merges", rows, inboxHref());
  page.set(viewWith(rows, [escalated]));
  location.hash = inboxHref("merges");
  await settled(page);
  expect(page.titles()).toEqual(["Change 3"]);
  expect(page.counts()).toEqual(["2", "2", "1", "", "1"]);
  expect(page.said(".merge-elsewhere")).toEqual([
    "1 open pull request with auto-merge on. See them in Work",
  ]);
});
