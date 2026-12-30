// Which values a repository's configuration lists.
import { expect, test } from "bun:test";
import { labelledValue, listedValuesOf } from "../listed-values.ts";

const listed = (config: unknown) => {
  const { type, size, area, priority } = listedValuesOf(config);
  return {
    type: [...type.values()],
    size: [...size.values()],
    area: [...area.values()],
    priority: [...priority.values()],
  };
};
const NOTHING = { type: [], size: [], area: [], priority: [] };

test("each place that names a value lists it, without its prefix", () => {
  expect(
    listed({
      issue_tracker: {
        types: { bug: ["bug", "type:bug"], task: ["chore"] },
        labels: { bug: ["defect"], epic_types: ["Epic"], batch_sizes: ["xs"] },
        facets: {
          type: { store: "native", values: { feature: ["Story", "Idea"] } },
          size: { store: "field", field: "Points", values: { m: 3 } },
          priority: { store: "label", labels: { urgent: "priority: P0" } },
        },
        jira: { priorities: { high: ["Blocker"] } },
      },
      review: { taxonomy: { types: ["docs"], sizes: ["size:s"] } },
      work_batch: { sizes: ["xl"] },
      do_item: {
        agents: { codearea_areas: { "area:hub": "hub", backend: "api" } },
      },
    }),
  ).toEqual({
    type: ["bug", "task", "chore", "docs", "feature", "Story", "Idea"].concat(
      "defect",
      "Epic",
    ),
    size: ["xl", "s", "m", "3", "xs"],
    area: ["hub"],
    priority: ["urgent", "high", "medium", "low", "P0", "Blocker"],
  });
});

test("a priority kept in the source's own field has its four names", () => {
  const priority = ["urgent", "high", "medium", "low"];
  const facets = { priority: { store: "native" } };
  expect(listed({ issue_tracker: { facets } })).toEqual({
    ...NOTHING,
    priority,
  });
});

test("a part that says something else lists nothing", () => {
  for (const config of [
    null,
    {},
    [],
    "text",
    {
      issue_tracker: [],
      review: 1,
      work_batch: "x",
      do_item: { agents: null },
    },
    { issue_tracker: { types: ["bug"], facets: { type: 1, priority: [] } } },
  ])
    expect(listed(config)).toEqual(NOTHING);
});

test("a label states a field by its prefix alone", () => {
  expect(labelledValue("Area::Hub ")).toEqual({ field: "area", value: "Hub" });
  expect(labelledValue("size/m")).toEqual({ field: "size", value: "m" });
  for (const label of ["area:", "area", "codearea:web", "subtype:x"])
    expect(labelledValue(label)).toBeUndefined();
});
