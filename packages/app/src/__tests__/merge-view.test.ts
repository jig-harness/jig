// Scope: how Merge looks at the pull requests: which it suggests first, what it
// says of each, and what it says where the Hub says nothing.
import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h } from "../dom.ts";
import type { LiveState } from "../live-viewer.ts";
import { mergeImpact, mergeStanding } from "../merge-detail.ts";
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

test("an issue ranks only the pull requests that answer it", () => {
  const issue = (trackerInstanceId: string, priority: number) =>
    ({
      workId: `issue:${trackerInstanceId}`,
      repoId: ready.repoId,
      issueKey: "12",
      issueRef: {
        trackerInstanceId,
        namespace: ready.repoId,
        issueId: "I_12",
        issueKey: "12",
      },
      state: "waiting",
      priority,
      evidenceRevision: 1,
      updatedAtMs: NOW,
    }) satisfies ViewerRowUpdate;
  const link = (trackerInstanceId: string) => ({
    trackerInstanceId,
    namespace: ready.repoId,
    issueId: "I_12",
    issueKey: "12",
    linkSource: "pr-body" as const,
  });
  const all = new Map(
    [issue("first", 1), issue("second", 3), issue("third", 2)].map((row) => [
      row.workId,
      row,
    ]),
  );
  const rankOf = (...trackers: string[]) =>
    candidate(pull(1, { linkedIssues: trackers.map(link) }), "ready", all)
      .priority;
  expect(rankOf("second")).toBe(3);
  // The most urgent one counts, whichever comes first.
  expect(rankOf("second", "third")).toBe(2);
  expect(rankOf("elsewhere")).toBeUndefined();
  // A key that went to another issue says nothing of this one.
  const moved = { ...link("first"), issueId: "I_99" };
  expect(
    candidate(pull(1, { linkedIssues: [moved] }), "ready", all).priority,
  ).toBeUndefined();
  // Nor does the pull request's own key, while it names another issue by ID.
  const another = { ...moved, issueKey: "40" };
  const ranked = (facts: Partial<ViewerRowUpdate>) =>
    candidate(pull(1, { issueKey: "12", ...facts }), "ready", all).priority;
  expect(ranked({ linkedIssues: [another] })).toBeUndefined();
  expect(ranked({ issueRef: moved })).toBeUndefined();
  expect(ranked({})).toBe(1);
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
  ).toEqual(["example/", " priority"]);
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

test("one that stops being ready stays put while the others are ranked again", () => {
  const suggestions = new Suggestions();
  const split = (...rows: ViewerRowUpdate[]) =>
    suggestions
      .split(
        rows.map((row) =>
          candidate(row, mergeStatus(row, NOW) ?? "blocked", new Map()),
        ),
        true,
      )
      .suggested.map(({ row }) => row.prNumber);
  expect(
    split(pull(1, size(30)), pull(2, size(20)), pull(3, size(10))),
  ).toEqual([1, 2, 3]);
  // Its own size would put it last now, and the others change places.
  expect(
    split(
      pull(1, size(5)),
      pull(2, { ...size(1), ...waiting }),
      pull(3, size(90)),
    ),
  ).toEqual([3, 2, 1]);
  // One that left makes room, and the stopped one moves up with the rest.
  expect(split(pull(1, size(5)), pull(2, waiting))).toEqual([2, 1]);
});

test("the order reads the whole queue, and says so when it cannot", async () => {
  const { list, fixture, picks } = await openMerge(
    pull(1, size(30)),
    pull(2, size(10)),
  );
  expect(
    list.root.querySelector("[aria-label='Sort order']")?.textContent,
  ).toContain("Suggested order");
  const asked: (number | undefined)[] = [];
  fixture.viewer.list = async ({ limit }) => {
    asked.push(limit);
    return {
      ...scope,
      items: [pull(1, size(30)), pull(2, size(10))],
      page: { ...snapshot.page, hasMore: true, nextCursor: "next" },
    };
  };
  list.root.querySelector("form")?.requestSubmit();
  await until(() => picks.at(-1)?.[1] === "First on this page");
  expect(asked).toEqual([200]);
  expect(list.root.querySelector(".merge-reason p")?.textContent).toBe(
    "PR #1 ranks first on this page on change size (30 lines before 10 for PR #2).",
  );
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
  const row = rows[0];
  fixture.viewer.merge = async () => {
    const held = row.blockerKinds?.includes("hold");
    const gated = mergeStatus(row, NOW);
    return {
      grantRevision: scope.grantRevision,
      grantExpiresAtMs: scope.grantExpiresAtMs,
      serverTimeMs: NOW,
      items: [
        {
          workId: row.workId,
          repoId: row.repoId,
          prNumber: row.prNumber ?? 1,
          evidenceRevision: row.evidenceRevision,
          button: gated === "ready" ? "merge" : "none",
          whenReady: "unavailable",
          waitsFor:
            gated === "checking"
              ? ["evidence"]
              : held
                ? ["hold"]
                : gated === "ready"
                  ? []
                  : ["checks"],
          ...(held ? { unavailable: "held" } : {}),
        },
      ],
    };
  };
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
  await until(
    () =>
      view.root.querySelector("[data-merge-status]")?.textContent !==
      "Checking again",
  );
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
    "Checks and review passed.",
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
    "Nobody needs to act: this settles by itself.",
  ]);
  expect(await state({ blockerKinds: ["hold", "conflict"] })).toEqual([
    "On hold",
    "A person must lift the hold before this can merge.",
  ]);
  expect(
    await state({ readinessExpiresAtMs: NOW, reason: "A check failed." }),
  ).toEqual([
    "Waiting",
    "Waiting for fresh facts from GitHub.",
    "Nobody needs to act: this settles by itself.",
  ]);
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

test("the status has no merge action outside the merge grant", async () => {
  const gitHub = await details(pull(1));
  expect(gitHub.said(".merge-standing button")).toEqual([]);
  gitHub.view.dispose();
  const other = await details(
    pull(1, { url: "https://forge.example.com/example/app/pull/1" }),
  );
  expect(other.said(".merge-standing button")).toEqual([]);
  other.view.dispose();
});

test("what stands beside one the live view does not follow is unknown", () => {
  const impact = h(
    "div",
    "",
    ...mergeImpact(
      pull(1),
      new Map([["w2", pull(2, {}, "release")]]),
      NOW,
      false,
    ),
  );
  expect(
    [...impact.querySelectorAll(".merge-map b")].map(
      (node) => node.textContent,
    ),
  ).toEqual(["?", "?", "?"]);
  expect(impact.querySelector(".merge-after")?.textContent).toContain(
    "The live view does not follow this pull request.",
  );
  // One that is known does not make the list complete.
  const partly = h(
    "div",
    "",
    ...mergeImpact(pull(1), new Map([["w2", pull(2)]]), NOW, false),
  );
  expect(partly.textContent).toContain("so there may be more.");
});

test("stale or list-only data leaves overlap unknown", async () => {
  const { view, show, fixture, said } = await details(pull(1));
  const live = fixture.state;
  const overlap = () => said(".merge-after p:last-child")[0];
  expect(overlap()).toContain("No other ready pull request");
  show({ ...live, current: false });
  expect(overlap()).toContain("Unknown");
  if (!live.view) throw new Error("Missing live view");
  show({ ...live, view: { ...live.view, listed: 51 } });
  expect(overlap()).toContain("Unknown");
  view.dispose();
});

test("a source that misses facts leaves no overlap unproven, not absent", () => {
  const impact = (rows: ViewerRowUpdate[], gaps: boolean) => {
    const root = h(
      "div",
      "",
      ...mergeImpact(
        pull(1),
        new Map([pull(1), ...rows].map((row) => [row.workId, row])),
        NOW,
        gaps,
      ),
    );
    return [
      [...root.querySelectorAll(".merge-map b")].map(
        (node) => node.textContent,
      ),
      root.querySelector(".merge-after p:last-child")?.textContent,
    ];
  };
  expect(impact([], false)).toEqual([
    ["?", "0", "0"],
    "No other ready pull request here merges into main.",
  ]);
  expect(impact([], true)).toEqual([
    ["?", "?", "?"],
    "Unknown. Source coverage is partial.",
  ]);
  const [counts, text] = impact([pull(2)], true);
  expect(counts).toEqual(["?", "1", "?"]);
  expect(text).toContain("Source coverage is partial, so there may be more.");
});

test("Merge marks outside work and says how long each has been ready", async () => {
  const hours = (count: number) => NOW - count * 3_600_000;
  const { list } = await openMerge(
    pull(1, { openedOutside: true, readySinceMs: hours(3), ...size(9) }),
    pull(2, { readySinceMs: hours(5), ...size(4) }),
    pull(3, { ...waiting, openedOutside: true, readySinceMs: hours(9) }),
  );
  const said = (selector: string) =>
    [...list.root.querySelectorAll(selector)].map((node) => {
      const copy = node.cloneNode(true) as HTMLElement;
      for (const spoken of copy.querySelectorAll(".sr-only")) spoken.remove();
      return copy.textContent;
    });
  expect(said(".merge-state")).toEqual([
    "Readyfor 3h 0m",
    "Readyfor 5h 0m",
    "Waiting",
  ]);
  expect(
    [...list.root.querySelectorAll(".merge-table > li")].map(
      (line) => line.querySelector(".merge-outside")?.textContent,
    ),
  ).toEqual(["Outside Jig", undefined, "Outside Jig"]);
  // The longest wait of those that are ready, not of one that stopped.
  expect(said(".merge-section > span")[0]).toBe(
    "Heavier work first · longest ready for 5h 0m",
  );
  list.dispose();
});

test("the pane says whose work it is, and the wait only while it is ready", () => {
  const row = pull(1, {
    openedOutside: true,
    readySinceMs: NOW - 90 * 60_000,
  });
  const text = (node?: HTMLElement) => {
    for (const spoken of node?.querySelectorAll(".sr-only") ?? [])
      spoken.remove();
    return node?.textContent;
  };
  expect(text(mergeStanding(row, true, NOW))).toBe(
    "This work was done outside Jig. Ready to merge for 1h 30m.",
  );
  expect(text(mergeStanding(row, false, NOW))).toBe(
    "This work was done outside Jig.",
  );
  expect(mergeStanding(pull(2), true, NOW)).toBeUndefined();
});

test("Merge shows an unanswered reason to read-only viewers and offline views, and once when live with merge access", async () => {
  const held =
    "The forge gave no answer. Jig has not read the pull request since 1970-01-01 00:01 UTC. The next try is due after 1970-01-01 01:00 UTC. Every machine needs an update before it can take this since 1970-01-01 00:00 UTC; whoever runs one has to install it.";
  const row = pull(1, { ...waiting, reason: held });
  const fixture = await writesFixture();
  fixture.rows(row);
  fixture.hub.row = row;
  const view = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  try {
    const render = (state: LiveState) =>
      view.update(
        state,
        { section: "merge", workId: row.workId },
        undefined,
        "Pull request",
      );

    const visible = () =>
      [...view.root.querySelectorAll("p, strong")]
        .filter((el) => !el.closest("[hidden]"))
        .map((el) => el.textContent ?? "")
        .join(" ");

    // Viewer with work.read only: MergeActions is hidden, so Merge must show row.reason.
    const authority = fixture.state.authority;
    if (!authority) throw new Error("expected authority");
    render({
      ...fixture.state,
      authority: {
        ...authority,
        capabilities: ["work.read"],
      },
    });
    expect(visible()).toContain("The forge gave no answer.");
    expect(visible()).toContain("Every machine needs an update");

    // Viewer with work.merge while not live: MergeActions shows offline state, so row.reason must stay visible.
    render({ ...fixture.state, phase: "connecting" });
    expect(visible()).toContain("Every machine needs an update");

    // Viewer with work.merge while live: MergeActions shows it once under "No answer from the forge".
    let failAskAgain = false;
    fixture.viewer.merge = async (_workId, _signal, fresh) => {
      if (fresh && failAskAgain) throw new TypeError("network down");
      return {
        items: [],
        grantRevision: 1,
        grantExpiresAtMs: NOW + 60_000,
        serverTimeMs: NOW,
      };
    };
    render({
      ...fixture.state,
      phase: "live",
      authority: { ...authority, capabilities: ["work.read", "work.merge"] },
    });
    expect(visible()).toContain("No answer from the forge");
    expect(visible().split("Every machine needs an update")).toHaveLength(2);

    // Clicking "Ask again" when the request fails must still keep the unanswered reason visible once.
    failAskAgain = true;
    const askAgain = [...view.root.querySelectorAll("button")].find(
      (button) => button.textContent === "Ask again",
    );
    expect(askAgain).toBeDefined();
    askAgain?.click();
    await Bun.sleep(20);
    expect(visible()).toContain("Checking whether Jig got this.");
    expect(visible().split("Every machine needs an update")).toHaveLength(2);
  } finally {
    view.dispose();
  }
});
