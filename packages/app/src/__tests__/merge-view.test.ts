// Scope: how Merge looks at the pull requests: which it suggests first, what it
// says of each, and what it says where the Hub says nothing.
import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { LiveState } from "../live-viewer.ts";
import { candidate, othersReady, Suggestions } from "../merge-order.ts";
import { mergeStatus } from "../merge-evidence.ts";
import { WorkActions } from "../work-actions.ts";
import { WorkDetail } from "../work-detail.ts";
import { WorkList } from "../work-list.ts";
import { until, useDocument } from "./dom.ts";
import { NOW, ready, scope, snapshot } from "./fixtures.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

const { mergeTarget } = ready;
if (!mergeTarget) throw new Error("The fixture has no merge target");

function pull(
  prNumber: number,
  over: Partial<ViewerRowUpdate> = {},
  baseRef = "main",
): ViewerRowUpdate {
  const repoId = over.repoId ?? ready.repoId;
  return {
    ...ready,
    workId: `w${prNumber}`,
    prNumber,
    title: `Change ${prNumber}`,
    url: `https://github.com/${repoId}/pull/${prNumber}`,
    mergeTarget: { ...mergeTarget, repoId, prNumber, baseRef } as NonNullable<
      ViewerRowUpdate["mergeTarget"]
    >,
    ...over,
  };
}
const size = (lines: number) => ({ additions: lines, deletions: 0 });
const waiting: Partial<ViewerRowUpdate> = {
  state: "blocked",
  mergeReadiness: "blocked",
};

async function openMerge(...items: ViewerRowUpdate[]) {
  const fixture = await writesFixture();
  fixture.rows(...items);
  let served = items;
  fixture.viewer.list = async () => ({
    ...scope,
    items: served,
    page: snapshot.page,
  });
  const picks: (string | undefined)[][] = [];
  const list = new WorkList(fixture.viewer, "merge", (id, label) =>
    picks.push([id, label]),
  );
  const show = (selected?: string, state: LiveState = fixture.state) =>
    list.update(state, selected, true);
  const titles = (name: string) =>
    [
      ...(list.root.querySelector(`ul[aria-label='${name}']`)?.children ?? []),
    ].map((row) => row.querySelector(".record-title")?.textContent);
  document.body.append(list.root);
  await until(() => !!list.root.querySelector(".merge-state"));
  show();
  return {
    fixture,
    list,
    picks,
    show,
    titles,
    async serve(...rows: ViewerRowUpdate[]) {
      served = rows;
      fixture.rows(...rows);
      show();
      await until(() => list.root.querySelector("[aria-busy='true']") === null);
    },
  };
}

test("the order goes by priority, then size, and puts what is unknown last", () => {
  const issue: ViewerRowUpdate = {
    workId: "issue:12",
    repoId: ready.repoId,
    issueKey: "12",
    state: "waiting",
    priority: 1,
    evidenceRevision: 1,
    updatedAtMs: NOW,
  };
  const link = {
    trackerInstanceId: "tracker",
    namespace: ready.repoId,
    issueId: "I_12",
    issueKey: "12",
    linkSource: "pr-body",
  } as const;
  const rows = [
    pull(1),
    pull(2, size(40)),
    pull(3, size(90)),
    pull(4, { priority: null, ...size(5) }),
    pull(5, { priority: 3 }),
    // The pull request has no rank of its own. Its issue is urgent.
    pull(6, { linkedIssues: [link] }),
  ];
  const all = new Map([...rows, issue].map((row) => [row.workId, row]));
  const order = (ranked: boolean) =>
    new Suggestions()
      .split(
        rows.map((row) => candidate(row, "ready", all)),
        ranked,
      )
      .suggested.map(({ row }) => row.prNumber);
  expect(order(true)).toEqual([6, 5, 4, 3, 2, 1]);
  // A person's own order is left as the Hub sent it.
  expect(order(false)).toEqual([1, 2, 3, 4, 5, 6]);
});

test("what is ready is suggested in order, and the rest is tracked below", async () => {
  const { list, picks, titles } = await openMerge(
    pull(1, { ...waiting, blockerKinds: ["ci-failing"] }),
    pull(2, size(10)),
    pull(3, { ...size(30), priority: 2 }),
  );
  expect(titles("Suggested order")).toEqual(["Change 3", "Change 2"]);
  expect(titles("Also tracking")).toEqual(["Change 1"]);
  expect(picks.at(-1)).toEqual(["w3", "Recommended first"]);
  const [first] = list.root.querySelectorAll(".work-row");
  expect(first?.className).toContain("selected");
  expect(
    [...(first?.querySelectorAll(".sr-only") ?? [])].map(
      ({ textContent }) => textContent,
    ),
  ).toEqual([" priority"]);
  expect(first?.querySelector(".merge-lines")?.textContent).toBe("30 lines");
  // No Hub reports waiting pickups or risk, so no column stands for them.
  expect(list.root.querySelector(".table-head")?.textContent).toBe(
    "PickChangeMergeChanged lines",
  );
  expect(list.root.querySelector(".merge-reason p")?.textContent).toBe(
    "PR #3 ranks first in this view.",
  );
  list.dispose();
});

test("picking another one compares it with the first", async () => {
  const { list, picks, show } = await openMerge(
    pull(1, size(10)),
    pull(2, size(30)),
    pull(3, waiting),
  );
  const reason = () => list.root.querySelector(".merge-reason");
  show("w1");
  expect(picks.at(-1)?.[1]).toBe("Alternative pick");
  expect(reason()?.querySelector("h3")?.textContent).toBe("Compare your pick");
  expect(reason()?.querySelector("p")?.textContent).toBe(
    "PR #2 ranks first on change size (30 lines before 10 for PR #1).",
  );
  show("w3");
  expect(picks.at(-1)?.[1]).toBe("Pull request");
  expect(reason()).toBeNull();
  list.dispose();
});

test("one that stops being ready keeps its place and is no longer first pick", async () => {
  const { list, picks, titles, serve } = await openMerge(
    pull(1, size(30)),
    pull(2, size(10)),
  );
  await serve(
    pull(1, { ...size(30), ...waiting, evidenceRevision: 10 }),
    pull(2, size(10)),
  );
  expect(titles("Suggested order")).toEqual(["Change 1", "Change 2"]);
  expect(list.root.querySelector(".merge-state")?.textContent).toBe("Waiting");
  expect(picks.at(-1)).toEqual(["w1", "Pull request"]);
  // Another question starts another order.
  list.root.querySelector("form")?.requestSubmit();
  await until(() => titles("Also tracking").length === 1);
  expect(titles("Suggested order")).toEqual(["Change 2"]);
  list.dispose();
});

test("an order of one's own is not called a suggestion", async () => {
  const { list, picks, titles } = await openMerge(
    pull(1, size(10)),
    pull(2, size(30)),
  );
  const order = list.root.querySelector<HTMLSelectElement>(
    "[aria-label='Sort order']",
  );
  if (!order) throw new Error("No order");
  order.value = "1";
  order.dispatchEvent(new Event("change"));
  await until(() => titles("Your order").length === 2);
  expect(titles("Your order")).toEqual(["Change 1", "Change 2"]);
  expect(picks.at(-1)).toEqual(["w1", "Your first pick"]);
  expect(list.root.querySelector(".merge-reason")).toBeNull();
  list.dispose();
});

test("a merge makes the Hub recheck only what goes into the same branch", () => {
  const rows = new Map(
    [
      pull(1),
      pull(2),
      pull(3, {}, "release"),
      pull(4, { repoId: "example/site" }),
      pull(5, waiting),
    ].map((row) => [row.workId, row]),
  );
  const { recheck, elsewhere } = othersReady(pull(1), rows, NOW);
  expect(recheck.map(({ workId }) => workId)).toEqual(["w2"]);
  expect(elsewhere.map(({ workId }) => workId)).toEqual(["w3", "w4"]);
});

async function details(...rows: [ViewerRowUpdate, ...ViewerRowUpdate[]]) {
  const fixture = await writesFixture();
  fixture.rows(...rows);
  fixture.hub.row = rows[0];
  const view = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  const show = (state: LiveState = fixture.state) =>
    view.update(
      state,
      { section: "merge", workId: rows[0].workId },
      undefined,
      "Recommended first",
    );
  show();
  const said = (selector: string) =>
    [...view.root.querySelectorAll(selector)].map(
      ({ textContent }) => textContent,
    );
  return { view, show, fixture, said };
}

test("the details of a ready one say what merging it would change", async () => {
  const { view, show, fixture, said } = await details(
    pull(1, { ...size(14), ciStatus: "passed", unresolvedThreadCount: 0 }),
    pull(2),
    pull(3, {}, "release"),
  );
  expect(said(".merge-pick > *")).toEqual(["Recommended first", "example/app"]);
  expect(said(".merge-id")).toEqual(["PR #1 · aaaaaaa → main"]);
  // No approval came, so none is claimed.
  expect(said(".merge-standing > :not(.desktop-command)")).toEqual([
    "Ready",
    "Checks passed. Merge on GitHub.",
  ]);
  expect(said(".merge-proof li")).toEqual(["Checks passed", "No open threads"]);
  expect(said(".merge-map li")).toEqual([
    "? Pickups waiting",
    "1 PR to recheck",
    "1 On other targets",
  ]);
  expect(said(".merge-after li")).toEqual(["PR #2 Change 2"]);
  // The evidence of the other one ends before this one's does.
  fixture.rows(
    pull(1),
    pull(2, { readinessExpiresAtMs: NOW + 1000 }),
    pull(3, {}, "release"),
  );
  show();
  expect(said(".merge-map li")[1]).toBe("1 PR to recheck");
  show({ ...fixture.state, now: NOW + 2000 });
  expect(said(".merge-map li")[1]).toBe("0 PRs to recheck");
  view.dispose();
});

test("the details of one that cannot merge say what it waits for", async () => {
  const state = async (over: Partial<ViewerRowUpdate>) => {
    const { view, said } = await details(pull(1, { ...waiting, ...over }));
    const text = said(".merge-standing > *");
    expect(view.root.querySelector(".merge-map")).toBeNull();
    view.dispose();
    return text;
  };
  expect(await state({ reason: "Waiting for checks to finish." })).toEqual([
    "Waiting",
    "Waiting for checks to finish.",
  ]);
  expect(await state({ blockerKinds: ["hold", "conflict"] })).toEqual([
    "On hold",
    "A person must lift the hold before this can merge. Also in the way: Conflict.",
  ]);
  expect(
    await state({ readinessExpiresAtMs: NOW, reason: "A check failed." }),
  ).toEqual(["Checking again", "Waiting for fresh facts from GitHub."]);
  expect(mergeStatus(pull(1, waiting), NOW)).toBe("blocked");
});

test("a priority or a size that is not known is left out, and gives no reason", async () => {
  const { list } = await openMerge(
    pull(1, { ...size(30), priority: 1 }),
    pull(2, { ...size(20), priority: 3 }),
    pull(3, { priority: null }),
  );
  const said = (selector: string) =>
    [...list.root.querySelectorAll(selector)].map(
      ({ textContent }) => textContent,
    );
  expect(said(".record-priority")).toEqual([
    "Urgent priority",
    "Medium priority",
  ]);
  expect(said(".merge-lines")).toEqual(["30 lines", "20 lines", ""]);
  expect(said(".merge-reason p")[0]).toBe(
    "PR #1 ranks first on issue priority (urgent before medium for PR #2).",
  );
  list.dispose();
  const { list: unsized } = await openMerge(pull(1, size(30)), pull(2));
  expect(unsized.root.querySelector(".merge-reason p")?.textContent).toBe(
    "PR #1 ranks first in this view.",
  );
  unsized.dispose();
});

test("the details say how many lines change, and nothing when that is unknown", async () => {
  for (const [over, said] of [
    [{ additions: 12, deletions: 0 }, "Changed lines +12 −0"],
    [{}, undefined],
  ] as const) {
    const { view } = await details(pull(1, over));
    expect(view.root.querySelector(".detail-lines")?.textContent).toBe(said);
    expect(view.root.textContent).not.toContain("High-risk");
    view.dispose();
  }
});
