import { expect, test } from "bun:test";
import type { PrioritiesStatus } from "@jig/protocol/priorities-status";
import { ViewerError } from "../protocol.ts";
import { until, useDocument } from "./dom.ts";
import { ready as row, scope } from "./fixtures.ts";
import { minute, setup } from "./health-case.ts";

useDocument();

const status: PrioritiesStatus = {
  ...scope,
  weekStartMs: Date.UTC(2026, 0, 5),
  individualRevision: 8,
  records: [
    {
      level: "individual",
      scope: "owner",
      revision: 8,
      repositories: ["example/app", "example/site"],
      objectives: [
        {
          name: "First goal",
          lane: "core",
          sharePercent: 60,
          started: 3,
          work: [row.workId, "issue:example:1:404"],
        },
        {
          name: "Second goal",
          lane: "tactical",
          sharePercent: 100,
          started: 0,
          work: [],
        },
      ],
    },
  ],
  lanes: [
    { lane: "core", sharePercent: 50, started: 3 },
    { lane: "bug-other", sharePercent: 0, started: 0 },
  ],
  holds: [{ repository: "example/site", held: ["work in no objective"] }],
  urgent: 1,
  highBugs: 2,
  unallocated: 4,
  problems: [
    "Second goal: no host may work in example/later",
    "example/web: it has no priorities record, so none of its issues is in an objective",
  ],
};

type View = ReturnType<typeof setup>;
const section = ({ fleet }: View) => {
  const found = fleet.root.querySelector<HTMLElement>(".priorities-section");
  if (!found) throw new Error("Missing section");
  return found;
};
const shown = (view: View) => until(() => !section(view).hidden);

function open(options: Parameters<typeof setup>[0]) {
  const view = setup(options);
  return Object.assign(view, { [Symbol.dispose]: () => view.fleet.dispose() });
}

test("Health shows each objective with its share of the lane over all repositories, the holds, and a missing record", async () => {
  using view = open({ priorities: () => Promise.resolve(status) });
  await shown(view);
  const { view: feed } = view.state();
  if (!feed) throw new Error("Missing test view");
  view.change({ view: { ...feed, rows: new Map([[row.workId, row]]) } });
  const card = section(view);
  expect(card.querySelector(".eyebrow")?.textContent).toBe("Since Jan 5 UTC");
  expect(card.querySelector("h3")?.textContent).toBe(
    "Individual record, revision 8",
  );
  expect(card.textContent).toContain("Orders example/app, example/site");
  expect(
    [...card.querySelectorAll(".priority-objective")].map(({ children }) =>
      [...children].map(({ textContent }) => textContent),
    ),
  ).toEqual([
    [
      "First goalCore · 60% of the lane over all repositories",
      "3 started or offered",
    ],
    [
      "Second goalTactical · 100% of the lane over all repositories",
      "0 started or offered",
    ],
  ]);
  expect(
    [...card.querySelectorAll(".health-facts div")].map(({ children }) =>
      [...children].map(({ textContent }) => textContent),
    ),
  ).toEqual([
    ["Core, 50% of the starts in lanes", "3 started or offered"],
    ["Other bugs, 0% of the starts in lanes", "0 started or offered"],
    ["Urgent, before all lanes", "1 started or offered"],
    ["High bugs, before the lanes", "2 started or offered"],
    ["In no objective, last", "4 started or offered"],
  ]);
  // Work that the feed does not list is only counted.
  const links = [...card.querySelectorAll(".priority-work a")];
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    `#work/${encodeURIComponent(row.workId)}`,
  ]);
  const [held, problems] = [...card.querySelectorAll(".health-list")];
  expect(held?.textContent).toBe("example/site: work in no objective");
  expect(card.textContent).toContain(
    "A dispatch of a held issue still starts it.",
  );
  // A repository without a record shows while another record governs.
  expect(problems?.textContent).toBe(status.problems.join(""));
});

test("the section says when no record orders anything", async () => {
  using view = open({
    priorities: () => Promise.resolve({ ...status, records: [], problems: [] }),
  });
  await shown(view);
  const { textContent } = section(view);
  expect(textContent).toContain("The tracker’s priority decides.");
  expect(textContent).toContain("revision 8, orders no repository");
  // What started counts also without a record.
  expect(textContent).toContain("1 started or offered");
});

test("a first read that fails says so", async () => {
  using view = open({
    priorities: () => Promise.reject(new ViewerError("dependency-unavailable")),
  });
  await shown(view);
  expect(section(view).querySelector(".checking-text")?.textContent).toMatch(
    /unavailable/i,
  );
});

test("a Hub that serves no priorities leaves the page as it was and is asked rarely", async () => {
  using view = open({});
  await until(() => view.priorities.mock.calls.length === 1);
  await view.settled();
  view.elapse(minute);
  view.change({});
  expect(section(view).hidden).toBe(true);
  expect(view.priorities).toHaveBeenCalledTimes(1);
});

test("a failed read keeps the last report and names the problem", async () => {
  let fail = false;
  using view = open({
    priorities: () =>
      fail
        ? Promise.reject(new ViewerError("dependency-unavailable"))
        : Promise.resolve(status),
  });
  await shown(view);
  fail = true;
  view.elapse(minute);
  view.change({});
  await until(() => !!section(view).querySelector(".checking-text"));
  await until(() => /unavailable/i.test(section(view).textContent ?? ""));
  expect(section(view).textContent).toContain("First goal");
});
