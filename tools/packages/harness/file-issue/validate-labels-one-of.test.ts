/**
 * The one-of prerequisite rules of `validateLabels`: a choice met by a
 * label, the type facet, a native epic type or the size facet, the separate
 * all-of requirement, and epic placement kept available for a label whose
 * one-of the epic label meets.
 */
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  lintTaxonomyFile,
  type Taxonomy,
} from "../../../../plugin/shared/taxonomy/taxonomy.ts";
import { validateLabels } from "../../../../packages/harness/src/shared/taxonomy/validate.ts";
import { placementMayChangeInvalidity } from "../../../../packages/harness/src/skills/file-issue/validate-labels.ts";

const fixture = join(
  import.meta.dir,
  "fixtures",
  "validator",
  "label-taxonomy.yaml",
);
const taxonomy = lintTaxonomyFile(fixture).taxonomy as Taxonomy;

describe("one-of prerequisites", () => {
  const constrained: Taxonomy = {
    ...taxonomy,
    categories: taxonomy.categories.map((category) =>
      category.id === "pattern"
        ? { ...category, requires: ["app"], requiresOneOf: ["bug", "epic"] }
        : category,
    ),
    flags: taxonomy.flags.map((flag) =>
      flag.id === "roadmap"
        ? { ...flag, requires: [], requiresOneOf: ["bug", "epic"] }
        : flag,
    ),
  };
  const labels = ["app", "area:api", "pattern:flaky", "roadmap"];
  const facets = { type: "feature", priority: 3, size: "small" };

  test("accepts a matching label, type facet, or native epic type", () => {
    expect(validateLabels([...labels, "small", "bug"], constrained).valid).toBe(
      true,
    );
    expect(
      validateLabels(labels, constrained, { ...facets, type: "bug" }).valid,
    ).toBe(true);
    expect(
      validateLabels(labels, constrained, facets, {
        nativeType: "Epic",
        epics: { epic: "epic", epicTypes: ["Epic"] },
      }).valid,
    ).toBe(true);
  });

  test("reports each unmet choice and keeps the separate all-of requirement", () => {
    const invalid = validateLabels(labels.slice(1), constrained, facets);
    expect(invalid.errors).toContain(
      "'pattern:flaky' requires one of 'bug', 'epic' beside it (category 'pattern')",
    );
    expect(invalid.errors).toContain(
      "'roadmap' requires one of 'bug', 'epic' beside it",
    );
    expect(invalid.errors).toContain(
      "pattern:flaky requires 'app' beside it (category 'pattern')",
    );
    expect(
      validateLabels(labels.slice(1), constrained, { ...facets, type: "bug" })
        .errors,
    ).toContain("pattern:flaky requires 'app' beside it (category 'pattern')");
  });

  test.each(["pattern:flaky", "roadmap"])(
    "keeps epic placement available for %s",
    (label) => {
      const invalid = validateLabels(
        ["app", "area:api", label],
        constrained,
        facets,
      );
      expect(invalid.valid).toBe(false);
      expect(placementMayChangeInvalidity(invalid, constrained)).toBe(true);
    },
  );

  test("a size or type facet satisfies a prerequisite naming its label", () => {
    const sized: Taxonomy = {
      ...taxonomy,
      flags: taxonomy.flags.map((flag) =>
        flag.id === "roadmap"
          ? {
              ...flag,
              requires: [],
              requiresOneOf: ["small", "bug"],
            }
          : flag,
      ),
    };
    const requiring: Taxonomy = {
      ...taxonomy,
      flags: taxonomy.flags.map((flag) =>
        flag.id === "roadmap" ? { ...flag, requires: ["small"] } : flag,
      ),
    };
    const carried = ["app", "area:api", "roadmap"];
    // A one-of naming size labels is met by the issue's own size facet, and
    // so is an all-of `requires`, though a size label may not be an input.
    expect(validateLabels(carried, sized, facets).valid).toBe(true);
    expect(validateLabels(carried, requiring, facets).valid).toBe(true);
    expect(
      validateLabels([...carried, "small"], sized, facets).errors.join("\n"),
    ).toContain("'small' is a size");
    expect(
      validateLabels(carried, sized, { ...facets, size: "large" }).errors,
    ).toContain("'roadmap' requires one of 'small', 'bug' beside it");
  });
});
