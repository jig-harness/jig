import { test, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ID } from "./shared";
import { route, items, visible } from "./model";
import { holds } from "./mergeData";
import { pickTheme } from "./theme";
import Work from "./Work";
import { questionIssues } from "./Inbox";
import Merge, { Impact } from "./Merge";
import { candidates } from "./mergeData";
test("work across visible hosts follows priority without changing input order", () => {
  const ids = items.map((i) => i.issue);
  expect(
    visible(items, "All")
      .slice(0, 3)
      .map((i) => i.priority),
  ).toEqual(["Urgent", "Urgent", "High"]);
  expect(visible(items, "Elm", "#176")[0].issue).toBe(48);
  expect(visible(items, "Cedar", "#176")).toHaveLength(0);
  expect(
    visible(items, "All", "schema", "", "rounds")[0].comments,
  ).toHaveLength(20);
  expect(visible(items, "All", "", "", "stall")[0].issue).toBe(79);
  expect(items.map((i) => i.issue)).toEqual(ids);
});
test("every synthetic record links to a unique record and holds reference work", () => {
  const keys = new Set<number>(),
    prs = new Set<number>();
  for (const i of items) {
    keys.add(i.issue);
    expect(renderToStaticMarkup(<ID item={i} />)).toContain(
      `href="#issue/${i.issue}"`,
    );
    if (i.pr) {
      prs.add(i.pr);
      expect(renderToStaticMarkup(<ID kind="pr" item={i} />)).toContain(
        `href="#pr/${i.pr}"`,
      );
    }
  }
  for (const h of holds) {
    expect(keys.has(h.after)).toBe(true);
    keys.add(h.issue);
  }
  expect(keys.size).toBe(items.length + holds.length);
  expect(prs.size).toBe(items.filter((i) => i.pr).length);
  expect(
    renderToStaticMarkup(
      <ID kind="pr" item={{ ...items[0], prUrl: undefined }} />,
    ),
  ).not.toContain("href");
});
test("phone route selection, theme fallback and gaps", () => {
  expect(route("#work/79")).toEqual({ page: "work", selected: 79 });
  expect(route("#merge/88").selected).toBe(88);
  expect(route("#inbox/46").selected).toBe(46);
  expect(route("#work").selected).toBeUndefined();
  expect(route("#invalid").page).toBe("work");
  expect(pickTheme("other")).toBe("system");
  const account = items.find((r) => r.issue === 79);
  expect(account?.threads[6]).toBeNull();
  expect(account?.comments.reduce((a, b) => a + b)).toBe(67);
});
test("work links to a decision only for issues that have inbox questions", () => {
  const props = {
    items,
    scope: "All" as const,
    order: [] as number[],
    setScope: () => undefined,
    setOrder: () => undefined,
    open: 0,
    status: () => undefined,
  };
  const link = (issue: number) =>
    renderToStaticMarkup(<Work {...props} selected={issue} />).match(
      /href="#inbox\/(\d+)">View decision/,
    )?.[1];
  const check = () => {
    for (const { issue } of items)
      expect(link(issue)).toBe(
        questionIssues.includes(issue) ? String(issue) : undefined,
      );
  };
  for (const issue of questionIssues)
    expect(items.some((i) => i.issue === issue)).toBe(true);
  check();
  const original = [...questionIssues];
  const added = items.find((i) => !original.includes(i.issue))?.issue ?? 0;
  questionIssues.splice(0, questionIssues.length, added);
  try {
    check();
  } finally {
    questionIssues.splice(0, questionIssues.length, ...original);
  }
});
test("work previews the merge position within the selected host", () => {
  const markup = renderToStaticMarkup(
    <Work
      items={items}
      scope="Elm"
      selected={87}
      order={[83, 87, 88, 42, 89]}
      setScope={() => undefined}
      setOrder={() => undefined}
      open={0}
      status={() => undefined}
    />,
  );
  expect(markup).toContain("Preview merge order · Pick 1");
});
test("merge wording describes waits, not released holds", () => {
  const all = candidates(items);
  const pick = all.find((c) => c.blocked.length) ?? all[0];
  const normal = renderToStaticMarkup(
    <Impact selected={pick} all={all} sim={false} />,
  );
  expect(normal).toContain("Pickups waiting");
  expect(normal).toContain("Waiting for this merge");
  expect(normal).toContain("These pickups still need to pass other checks.");
  const sim = renderToStaticMarkup(
    <Impact selected={pick} all={all} sim={true} />,
  );
  expect(sim).toContain("Waits ended");
  expect(sim).toContain("Dependency cleared");
  const page = renderToStaticMarkup(
    <Merge
      items={items}
      scope="All"
      selected={undefined}
      order={all.map((c) => c.issue)}
      setScope={() => undefined}
      setOrder={() => undefined}
    />,
  );
  for (const text of [normal, sim, page]) {
    expect(text).not.toContain("Holds released");
    expect(text).not.toContain("Pickup holds to release");
  }
  expect(page).toContain("Waits");
});
function cards(rows: typeof items) {
  return renderToStaticMarkup(
    <Work
      items={rows}
      scope="All"
      selected={undefined}
      order={[]}
      setScope={() => undefined}
      setOrder={() => undefined}
      open={0}
      status={() => undefined}
    />,
  );
}
test("optional priority and areas drop from studio without dropping line counts", () => {
  const html = cards(items.filter((r) => r.repo === "studio"));
  expect(html).not.toContain("Priority first");
  expect(html).not.toContain(">Priority<");
  expect(html).not.toContain("Change areas");
  expect(html).not.toContain("Diff · Area");
  expect(html).toContain(">Diff<");
  expect(html).toContain("+72");
  expect(html).toContain("−14");
});
test("priorities with no evidence tie and follow the known ones", () => {
  const base = items[0];
  const rows = (["Unknown", "Low", "Unset", "High"] as const).map(
    (priority) => ({ ...base, priority }),
  );
  expect(visible(rows, "All").map((r) => r.priority)).toEqual([
    "High",
    "Low",
    "Unknown",
    "Unset",
  ]);
  expect(visible(rows, "All", "unset")).toHaveLength(0);
  expect(cards(rows)).not.toContain("Unset");
});
test("missing and zero diffs are distinct", () => {
  for (const issue of [65, 92])
    expect(cards(items.filter((i) => i.issue === issue))).not.toContain(
      "+0</span>",
    );
  expect(
    cards([{ ...items[0], areas: [], high: [], plus: 0, minus: 0 }]),
  ).toContain("+0</span>");
});
