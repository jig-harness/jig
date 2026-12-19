import { describe, expect, it } from "bun:test";
import type { NewIssue } from "../../../shared/tracker/port.ts";
import { JIG_TAXONOMY } from "./github-fixtures.ts";
import { TYPES } from "./jira-facet-fixtures.ts";
import { issue, jira, page, routes, writes } from "./jira-fixtures.ts";

/** A create screen with and without the Story Points field. */
const screen = (...ids: string[]) => ({
  fields: ids.map((fieldId) => ({ fieldId })),
  startAt: 0,
  maxResults: 100,
  total: ids.length,
});
const WITH = screen("customfield_10016", "priority");
const WITHOUT = screen("priority");

/** Epic's create screen holds Story Points; every other screen lacks it. */
const SITE = {
  "GET field": [
    {
      id: "customfield_10016",
      name: "Story Points",
      schema: { type: "number" },
    },
  ],
  "GET issue/createmeta/ENG/issuetypes": TYPES,
  "GET issue/createmeta/ENG/issuetypes/t0": WITH,
  "GET issue/createmeta/ENG/issuetypes/t1": WITHOUT,
  "GET issue/createmeta/ENG/issuetypes/t2": WITHOUT,
  "GET issue/createmeta/ENG/issuetypes/t3": WITHOUT,
  "GET issue/createmeta/ENG/issuetypes/t4": WITHOUT,
  "GET priority/search": {
    values: ["Highest", "High", "Medium", "Low"].map((name, i) => ({
      id: String(i + 1),
      name,
    })),
    startAt: 0,
    maxResults: 100,
    isLast: true,
  },
  "POST search/jql": page(),
  "GET issue/ENG-2": issue({ key: "ENG-2", type: "Story" }),
  "GET issue/ENG-3": issue({ key: "ENG-3", type: "Epic", typeLevel: 1 }),
  "GET issue/ENG-4": issue({ key: "ENG-4", type: "Initiative", typeLevel: 2 }),
  "POST issue": { id: "1", key: "ENG-9" },
};

/** The project's config: `issueType` as the fallback, type kept natively or not. */
const config = (issueType: string | undefined, native: boolean) => ({
  issue_tracker: {
    states: { todo: "To Do" },
    jira: issueType === undefined ? {} : { issue_type: issueType },
    ...(native
      ? {
          facets: {
            type: { store: "native", values: { feature: "Story" } },
            size: {
              store: "field",
              field: "Story Points",
              values: { xs: 1, small: 2, medium: 3, large: 5, xl: 8 },
            },
          },
        }
      : {}),
  },
  taxonomy: JIG_TAXONOMY,
});

const site = (issueType: string | undefined, native: boolean) =>
  jira(routes(SITE), config(issueType, native));

const child = (more: Partial<NewIssue> = {}): NewIssue => ({
  title: "T",
  description: "",
  labels: [],
  priority: 3,
  ...more,
});

const placed = async (
  t: ReturnType<typeof site>["t"],
  draft: NewIssue,
  options?: Parameters<NonNullable<ReturnType<typeof site>["t"]["filedAs"]>>[1],
) => {
  const out = await (t.filedAs as NonNullable<typeof t.filedAs>)(
    draft,
    options,
  );
  const unavailable = await (
    t.unavailableFacets as NonNullable<typeof t.unavailableFacets>
  )(out.nativeType, ["size"]);
  return { nativeType: out.nativeType, unavailable };
};

describe("Jira: a child checked before its parent is filed", () => {
  it("is placed under a pending standard parent as filing places it under a real one", async () => {
    const { t, calls } = site("Epic", true);
    const pending = await placed(t, child({ type: "feature" }), {
      parentPending: { type: "feature" },
    });
    const real = await placed(t, child({ type: "feature", parent: "ENG-2" }));
    expect(pending).toEqual({ nativeType: "Sub-task", unavailable: ["size"] });
    expect(real).toEqual(pending);
    expect(writes(calls)).toEqual([]);
    await t.createIssue(child({ type: "feature" }));
    await t.createIssue(child({ type: "feature", parent: "ENG-2" }));
    expect(
      calls
        .filter((c) => c.route === "POST issue")
        .map((c) => (c.body.fields as Record<string, unknown>).issuetype),
    ).toEqual([{ name: "Story" }, { name: "Sub-task" }]);
  });

  it("is refused under a pending parent that falls back to a higher-level type, and so is a child of a real Epic", async () => {
    const { t, calls } = site("Epic", true);
    await expect(
      placed(t, child(), { parentPending: { type: "docs" } }),
    ).rejects.toThrow(/Epic/);
    await expect(
      t.createIssue(child({ type: "feature", parent: "ENG-3" })),
    ).rejects.toThrow(/issue_tracker\.jira\.issue_type/);
    await expect(placed(t, child({ parent: "ENG-3" }))).rejects.toThrow(
      /ENG-3/,
    );
    expect(writes(calls)).toEqual([]);
  });

  it("is placed by the pending parent's own parent, which decides its issue type", async () => {
    const { t, calls } = site("Epic", true);
    // Under an Initiative a feature is filed as the fallback Epic, not a Story.
    const under = (parent: string) =>
      placed(t, child({ type: "feature" }), {
        parentPending: { type: "feature", parent },
      });
    expect((await placed(t, child({ parent: "ENG-4" }))).nativeType).toBe(
      "Epic",
    );
    await expect(under("ENG-4")).rejects.toThrow(
      /^the pending parent \(Epic\) takes only a child of a lower level/,
    );
    await expect(under("ENG-2")).rejects.toThrow(
      "the pending parent is a sub-task",
    );
    expect(writes(calls)).toEqual([]);
  });

  it("files the issue type below a higher parent, as the fallback", async () => {
    const epic = site("Epic", false);
    expect((await placed(epic.t, child({ parent: "ENG-4" }))).nativeType).toBe(
      "Epic",
    );
    const task = site(undefined, false);
    expect((await placed(task.t, child({ parent: "ENG-3" }))).nativeType).toBe(
      "Task",
    );
  });

  it("refuses true under a standard fallback, which does not say whether the pending parent has its own parent", async () => {
    for (const native of [false, true]) {
      const { t, calls } = site(undefined, native);
      await expect(placed(t, child(), { parentPending: true })).rejects.toThrow(
        /sub-task/,
      );
      expect(writes(calls)).toEqual([]);
    }
  });

  it("refuses a configured subtask_type that is not a sub-task", async () => {
    const base = config("Epic", true);
    const { t, calls } = jira(routes(SITE), {
      ...base,
      issue_tracker: {
        ...base.issue_tracker,
        jira: {
          ...(base.issue_tracker.jira as Record<string, unknown>),
          subtask_type: "Task",
        },
      },
    });
    await expect(
      placed(t, child({ type: "feature" }), {
        parentPending: { type: "feature" },
      }),
    ).rejects.toThrow(/not a sub-task/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a pending parent whose issue type has no hierarchy level in create metadata", async () => {
    const base = config("Epic", true);
    const types = {
      ...TYPES,
      issueTypes: TYPES.issueTypes.map((t) =>
        t.name === "Epic" ? { id: t.id, name: t.name, subtask: t.subtask } : t,
      ),
    };
    const { t, calls } = jira(
      routes({ ...SITE, "GET issue/createmeta/ENG/issuetypes": types }),
      {
        ...base,
        issue_tracker: {
          ...base.issue_tracker,
          facets: {
            ...(base.issue_tracker.facets as Record<string, unknown>),
            type: { store: "native", values: { docs: "Epic" } },
          },
        },
      },
    );
    await expect(
      placed(t, child(), { parentPending: { type: "docs" } }),
    ).rejects.toThrow(/hierarchy level/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses true with an Epic fallback, and asks for the parent's type where a native store decides", async () => {
    const plain = site("Epic", false);
    await expect(
      placed(plain.t, child(), { parentPending: true }),
    ).rejects.toThrow(/Epic/);
    const native = site("Epic", true);
    await expect(
      placed(native.t, child(), { parentPending: true }),
    ).rejects.toThrow(/parentPending/);
    expect(writes(native.calls)).toEqual([]);
  });

  it("refuses a fallback that is a sub-task type", async () => {
    const { t } = site("Sub-task", false);
    await expect(placed(t, child(), { parentPending: true })).rejects.toThrow(
      /sub-task/i,
    );
  });

  it("refuses a parent type that is no type", async () => {
    const { t } = site(undefined, true);
    await expect(
      placed(t, child(), { parentPending: { type: "nonsense" } }),
    ).rejects.toThrow(/nonsense/);
  });
});
