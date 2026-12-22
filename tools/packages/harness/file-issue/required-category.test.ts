import { describe, expect, test } from "bun:test";
import {
  lintTaxonomyText,
  type Taxonomy,
} from "../../../../plugin/shared/taxonomy/taxonomy.ts";
import {
  missingRequired,
  validateLabels,
} from "../../../../packages/harness/src/shared/taxonomy/validate.ts";
import { placementMayChangeInvalidity } from "../../../../packages/harness/src/skills/file-issue/validate-labels.ts";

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
    const met = validateLabels(["area:web"], required, {
      ...facets,
      type: "feature",
    });
    expect(met.missing).not.toContain("area");
    expect(met.errors.join("\n")).not.toContain("required category");
    expect(met.valid).toBe(true);
  });

  test("is not asked of a type its not_required_on lists", () => {
    const result = validateLabels([], required, { ...facets, type: "epic" });
    expect(result.missing).not.toContain("area");
    expect(result.errors.join("\n")).not.toContain("required category");
    expect(result.valid).toBe(true);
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

test("a required category takes no empty slug and is not skipped as a group", () => {
  const sized = lintTaxonomyText(
    [
      "version: 1",
      "types: [{ id: feature }]",
      "statuses: [{ id: todo }]",
      "categories:",
      '  - { id: size, prefix: "size:", required: true, open: "[a-z]*" }',
    ].join("\n"),
  ).taxonomy as Taxonomy;
  expect(missingRequired(["size:"], sized, ["size"])).toEqual(["size"]);
  expect(missingRequired(["size:big"], sized, ["size"])).toEqual([]);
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
