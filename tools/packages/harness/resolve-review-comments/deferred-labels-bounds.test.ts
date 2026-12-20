/**
 * The bounds of a deferred finding's label derivation: the search over
 * projected alternatives stops at its shared budget instead of looping over
 * missing families, and a set it derives keeps every group single-valued —
 * a conflict is reported, never returned for a caller to file or create a
 * batch with.
 */
import { describe, expect, test } from "bun:test";
import { JIG_TAXONOMY } from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import { parseCatalog } from "../../../../plugin/shared/change-areas/change-areas-catalog.ts";
import type {
  LabelFlag,
  Taxonomy,
} from "../../../../plugin/shared/taxonomy/taxonomy.ts";
import {
  type CatalogSource,
  entryLabels,
} from "../../../../packages/harness/src/skills/resolve-review-comments/lib/deferred-labels.ts";

/** A taxonomy whose `repo` group is required, beside the size group. */
function taxonomy(required = true): Taxonomy {
  return {
    types: JIG_TAXONOMY.types,
    statuses: [],
    flags: [],
    categories: [],
    groups: [
      {
        id: "size",
        required: true,
        notRequiredOn: [],
        labels: JIG_TAXONOMY.sizes,
      },
      {
        id: "repo",
        required,
        notRequiredOn: [],
        labels: ["repo:web", "repo:api"],
      },
    ],
  };
}

/** A required `area` category, as the sibling fixture spells it. */
const areaCategory = {
  id: "area",
  prefix: "area:",
  labels: ["area:ui", "area:server"],
  open: null,
  max: null,
  recommended: false,
  required: true,
  notRequiredOn: [],
  requires: [],
  requiresOneOf: [],
  fieldOnly: false,
};

/** A flag whose unmet choice chains `depth` levels deep, two ways. */
const chainFlags = (depth: number): LabelFlag[] => {
  const step = (id: string, i: number): LabelFlag => ({
    id,
    requires: [],
    requiresOneOf: i === depth ? ["nowhere"] : [`f${i + 1}`, `b${i + 1}`],
    requiresCategory: [],
  });
  return [
    ...Array.from({ length: depth }, (_, i) => step(`f${i + 1}`, i + 1)),
    ...Array.from({ length: depth }, (_, i) => step(`b${i + 1}`, i + 1)),
  ];
};

/** The area flags a catalog carries for the chain, in either spelling. */
const chainAreaFlags = (depth: number): string[] => [
  ...Array.from({ length: depth }, (_, i) => `F${i + 1}`),
  ...Array.from({ length: depth }, (_, i) => `B${i + 1}`),
];

describe("the bounds of a label derivation", () => {
  test("stops filling families when the shared search budget is spent, and says so", () => {
    const depth = 18;
    const spent: Taxonomy = {
      ...taxonomy(true),
      categories: [{ ...areaCategory, requiresOneOf: ["f1", "b1"] }],
      flags: chainFlags(depth),
    };
    const catalog: CatalogSource = {
      catalog: parseCatalog({
        areas: {
          web: {
            paths: ["web/**"],
            tracker: {
              labels: ["repo:web", "area:ui"],
              flags: chainAreaFlags(depth),
            },
          },
        },
      }),
    };
    // The choice the area label opens spends the whole shared budget in the
    // first pass, so the next family's derivation starts with none left and
    // the loop over families must stop and report the bound, not repeat.
    const result = entryLabels(
      "pr-followup",
      { path: "web/a.ts" },
      spent,
      () => catalog,
    );
    expect(result).toHaveProperty(
      "why",
      expect.stringContaining("it lacks an area label"),
    );
    expect(result).toHaveProperty(
      "why",
      expect.stringContaining("stopped at its bound"),
    );
  });

  test("keeps a group single-valued when a sole alternative's closure conflicts, reporting the choice instead", () => {
    const conflicting: Taxonomy = {
      ...taxonomy(false),
      groups: [
        ...taxonomy(false).groups.filter((g) => g.id !== "repo"),
        {
          id: "repo",
          required: false,
          notRequiredOn: [],
          labels: ["repo:a", "repo:b"],
        },
      ],
      flags: [
        {
          id: "pr-followup",
          requires: [],
          requiresOneOf: ["frontend", "backend"],
          requiresCategory: [],
        },
        {
          id: "frontend",
          requires: ["repo:b"],
          requiresOneOf: [],
          requiresCategory: [],
        },
      ],
    };
    const catalog: CatalogSource = {
      catalog: parseCatalog({
        areas: {
          web: {
            paths: ["web/**"],
            tracker: { flags: ["frontend", "repo:b"] },
          },
        },
      }),
    };
    // The areas carry the sole alternative, and its closure would file
    // repo:b beside the repo:a the entry already carries: the set is not
    // returned — the choice stays with a person, as one the areas carry
    // none of does.
    expect(
      entryLabels(
        "pr-followup",
        { path: "web/a.ts" },
        conflicting,
        () => catalog,
        ["repo:a"],
      ),
    ).toEqual({
      why: "'pr-followup' requires one of 'frontend', 'backend' beside it",
    });
  });

  test("reports a derived set that overfills a group instead of returning it", () => {
    const conflicting: Taxonomy = {
      ...taxonomy(true),
      groups: [
        ...taxonomy(true).groups.filter((g) => g.id !== "repo"),
        {
          id: "repo",
          required: true,
          notRequiredOn: [],
          labels: ["repo:a", "repo:b"],
        },
        { id: "team", required: true, notRequiredOn: [], labels: ["frontend"] },
      ],
      flags: [
        {
          id: "frontend",
          requires: ["repo:b"],
          requiresOneOf: [],
          requiresCategory: [],
        },
      ],
    };
    const catalog: CatalogSource = {
      catalog: parseCatalog({
        areas: {
          web: {
            paths: ["web/**"],
            tracker: { labels: ["frontend"], flags: ["repo:b"] },
          },
        },
      }),
    };
    // The team label the areas carry requires repo:b beside the repo:a the
    // entry already carries: the conflict is reported, not filed, so no
    // caller creates a batch it would then fail on.
    const result = entryLabels(
      "pr-followup",
      { path: "web/a.ts" },
      conflicting,
      () => catalog,
      ["repo:a"],
    );
    expect(result).toHaveProperty(
      "why",
      expect.stringContaining(
        "more than one label of group 'repo': repo:a, repo:b",
      ),
    );
  });
});
