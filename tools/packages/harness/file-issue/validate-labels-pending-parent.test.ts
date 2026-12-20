import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { PendingParent } from "../../../../plugin/shared/tracker/port.ts";
import { JIG_TAXONOMY } from "../../../../plugin/skills/do-item/__tests__/github-fixtures.ts";
import { TYPES } from "../../../../plugin/skills/do-item/__tests__/jira-facet-fixtures.ts";
import {
  jira,
  page,
  routes,
  writes,
} from "../../../../plugin/skills/do-item/__tests__/jira-fixtures.ts";
import {
  type Deps,
  main,
} from "../../../../packages/harness/src/skills/file-issue/validate-labels.ts";

const fixture = join(
  import.meta.dir,
  "fixtures",
  "validator",
  "label-taxonomy.yaml",
);
const argv = ["--check-tracker", "--json", "--taxonomy", fixture];

const capture = async (deps: Deps) => {
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (line: string) => lines.push(line);
  console.error = (line: string) => lines.push(line);
  try {
    return { code: await main(argv, deps), out: lines.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
};

const draft = (parentPending?: unknown) =>
  JSON.stringify({
    title: "Draft",
    description: "",
    type: "feature",
    priority: 3,
    size: "small",
    labels: ["app"],
    ...(parentPending === undefined ? {} : { parentPending }),
  });

describe("--check-tracker with a pending parent", () => {
  const seen: unknown[] = [];
  const stub = (
    stdin: string,
    filedAs: () => Promise<{ nativeType: string; labels: string[] }>,
  ): Deps => ({
    openTracker: () => ({
      listLabels: async () => [{ name: "app", group: null }],
      filedAs: async (_issue, options) => {
        seen.push(options);
        return filedAs();
      },
      unavailableFacets: async () => [],
    }),
    readStdin: async () => stdin,
  });

  test.each([
    [true, { parentPending: true }],
    [{ type: "feature" }, { parentPending: { type: "feature" } }],
    [
      { type: "feature", parent: "ENG-2" },
      { parentPending: { type: "feature", parent: "ENG-2" } },
    ],
    [false, undefined],
    [undefined, undefined],
  ] as Array<[unknown, unknown]>)(
    "passes %p to the tracker as %p",
    async (given, expected) => {
      seen.length = 0;
      const { code } = await capture(
        stub(draft(given), async () => ({ nativeType: "Task", labels: [] })),
      );
      expect(code).toBe(0);
      expect(seen).toEqual([expected]);
    },
  );

  test.each([
    [{}],
    [{ type: "" }],
    [{ type: 3 }],
    [{ type: "feature", parent: 3 }],
    ["story"],
    [1],
    [null],
    [["feature"]],
  ])("refuses the shape %p as a usage error", async (given) => {
    const { code } = await capture(
      stub(draft(given), async () => ({ nativeType: "Task", labels: [] })),
    );
    expect(code).toBe(2);
  });

  test("a refusal from the tracker's placement is exit 3", async () => {
    const { code, out } = await capture(
      stub(draft({ type: "docs" }), async () => {
        const { TrackerRequestError } = await import(
          "../../../../plugin/shared/tracker/port.ts"
        );
        throw new TrackerRequestError("refused", "no child there");
      }),
    );
    expect(code).toBe(3);
    expect(out).toContain("no child there");
  });
});

describe("--check-tracker against the Jira adapter", () => {
  const screen = (...ids: string[]) => ({
    fields: ids.map((fieldId) => ({ fieldId })),
    startAt: 0,
    maxResults: 100,
    total: ids.length,
  });
  const site = () =>
    jira(
      routes({
        "GET field": [],
        "GET issue/createmeta/ENG/issuetypes": TYPES,
        "GET issue/createmeta/ENG/issuetypes/t0": screen("priority"),
        "GET issue/createmeta/ENG/issuetypes/t2": screen("priority"),
        "GET issue/createmeta/ENG/issuetypes/t4": screen("priority"),
        "GET label": { values: ["app"], isLast: true },
        "POST search/jql": page(),
      }),
      {
        issue_tracker: {
          states: { todo: "To Do" },
          jira: { issue_type: "Epic" },
          facets: { type: { store: "native", values: { feature: "Story" } } },
        },
        taxonomy: JIG_TAXONOMY,
      },
    );
  const run = (parentPending: PendingParent) => {
    const { t, calls } = site();
    return capture({
      openTracker: () => t,
      readStdin: async () => draft(parentPending),
    }).then((r) => ({ ...r, calls }));
  };

  test("a pending parent kept as a standard issue type passes", async () => {
    const { code, out, calls } = await run({ type: "feature" });
    expect({ code, out }).toMatchObject({ code: 0 });
    expect(writes(calls)).toEqual([]);
  });

  test("a pending parent that falls back to an Epic is refused before any write", async () => {
    const { code, out, calls } = await run({ type: "docs" });
    expect(code).toBe(3);
    expect(out).toContain("issue_tracker.jira.issue_type");
    expect(writes(calls)).toEqual([]);
  });

  test("true asks for the parent's type where it decides the issue type", async () => {
    const { code, out } = await run(true);
    expect(code).toBe(3);
    expect(out).toContain("parentPending");
  });
});
