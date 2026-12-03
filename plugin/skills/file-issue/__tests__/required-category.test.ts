import { describe, expect, test } from "bun:test";
import { lintTaxonomyText, type Taxonomy } from "../scripts/lib/taxonomy.ts";
import { validateLabels } from "../scripts/lib/validate.ts";
import { placementMayChangeInvalidity } from "../scripts/validate-labels.ts";

describe("a required category", () => {
  const lint = (...rules: string[]) =>
    lintTaxonomyText(
      [
        "version: 1",
        "types: [{ id: feature }, { id: epic }]",
        "statuses: [{ id: todo }]",
        "categories:",
        "  - id: area",
        '    prefix: "area:"',
        "    labels: [{ id: web }]",
        ...rules.map((r) => `    ${r}`),
      ].join("\n"),
    );
  const required = lint("required: true", "not_required_on: [epic]")
    .taxonomy as Taxonomy;
  const facets = { priority: 3, size: null };

  test("is an error to leave out, and counted as missing", () => {
    const result = validateLabels([], required, { ...facets, type: "feature" });
    expect(result.errors).toContain(
      "no label of required category 'area' (labels beginning 'area:')",
    );
    expect(result.missing).toContain("area");
    expect(
      validateLabels(["area:web"], required, { ...facets, type: "feature" })
        .missing,
    ).not.toContain("area");
  });

  test("is not asked of a type its not_required_on lists", () => {
    const result = validateLabels([], required, { ...facets, type: "epic" });
    expect(result.missing).not.toContain("area");
  });

  test("refuses a rule that cannot be met or lifts nothing", () => {
    expect(lint("not_required_on: [epic]").problems).toEqual([
      "category 'area' has 'not_required_on:' but is not 'required: true', so there is no requirement to lift",
    ]);
    expect(lint("required: true", "not_required_on: [spike]").problems).toEqual(
      [
        "category 'area' is not required on 'spike', which is neither a flag nor a type of this taxonomy",
      ],
    );
    expect(lint("required: true", "field_only: true").problems).toEqual([
      "category 'area' is 'field_only: true' and 'required: true' (its values are set on the tracker field after filing, so a filing never carries one)",
    ]);
  });
});

test("placement as an epic can lift a required category", () => {
  const areas = lintTaxonomyText(
    [
      "version: 1",
      "types: [{ id: feature }]",
      "statuses: [{ id: todo }]",
      "flags:",
      "  - { id: epic, scope: container, fires: roll-up, apply_when: a container }",
      "categories:",
      '  - { id: area, prefix: "area:", required: true, not_required_on: [epic], labels: [{ id: web }] }',
    ].join("\n"),
  ).taxonomy as Taxonomy;
  expect(
    placementMayChangeInvalidity(validateLabels(["feature"], areas), areas),
  ).toBe(true);
});
