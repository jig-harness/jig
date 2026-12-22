/**
 * A deferred finding filed into a repository whose label taxonomy requires a
 * group beyond the facets: `file-deferred.ts` derives that group's label from
 * the change-area catalog's areas covering the file the review thread is on,
 * and the filing check inside `createIssue` accepts it; one it cannot derive
 * stays in the `## Deferred` section for a person, naming the group.
 */
import { persistedTracker } from "./persisted-tracker.ts";
import { describe, expect, test } from "bun:test";
import {
  conn,
  gitHub,
  issueNode,
  JIG_TAXONOMY,
  oneIssue,
  repoLabels,
} from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import {
  facetInputs,
  parseTrackerConfig,
} from "../../../../plugin/shared/tracker/config.ts";
import { checkedTracker } from "../../../../packages/harness/src/shared/tracker/facets/complete.ts";
import { resolveFacets } from "../../../../plugin/shared/tracker/facets/config.ts";
import type { NewIssue } from "../../../../plugin/shared/tracker/port.ts";
import { parseCatalog } from "../../../../plugin/shared/change-areas/change-areas-catalog.ts";
import type {
  LabelFlag,
  Taxonomy,
} from "../../../../plugin/shared/taxonomy/taxonomy.ts";
import { fileDeferred } from "../../../../packages/harness/src/skills/resolve-review-comments/file-deferred.ts";
import {
  type CatalogSource,
  entryLabels,
} from "../../../../packages/harness/src/skills/resolve-review-comments/lib/deferred-labels.ts";
import {
  deferredEntries,
  withDeferredEntry,
} from "../../../../packages/harness/src/shared/review-threads/deferred-section.ts";
import type {
  PrBody,
  PrBodyForge,
} from "../../../../packages/harness/src/skills/resolve-review-comments/lib/pr-body.ts";

const PR_URL = "https://github.com/example/project/pull/42";
const thread = (n: number) => `${PR_URL}#discussion_r${n}`;
const REC = { type: "bug", severity: "high", category: "correctness" };

const FACETS = resolveFacets(
  facetInputs(parseTrackerConfig({ issue_tracker: { adapter: "github" } })),
  { path: "label-taxonomy.yaml", ...JIG_TAXONOMY },
);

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

const CATALOG: CatalogSource = {
  catalog: parseCatalog({
    areas: {
      web: { paths: ["web/**"], tracker: { labels: ["repo:web", "area:ui"] } },
      api: { paths: ["api/**"], tracker: { labels: ["repo:api"] } },
      shared: { paths: ["api/shared/**"], tracker: { labels: ["repo:web"] } },
      docs: { paths: ["docs/**"] },
    },
  }),
};

/** A pull request body in memory, its threads each on a file. */
function fakeForge(
  body: string,
  paths: Record<string, string>,
): PrBodyForge & { state: PrBody; pathReads: number } {
  const state: PrBody = {
    body,
    updatedAt: "2026-11-12T00:00:00Z",
    url: PR_URL,
  };
  let clock = 0;
  const forge = {
    state,
    pathReads: 0,
    async read() {
      return { ...state };
    },
    async write(_pr: string, next: string) {
      state.body = next;
      state.updatedAt = `2026-11-12T00:00:0${++clock}Z`;
    },
    async answers() {
      return [];
    },
    async threadPaths() {
      forge.pathReads += 1;
      return new Map(Object.entries(paths));
    },
  };
  return forge;
}

/** The GitHub adapter over a fake transport, every filing checked against `tax`. */
function checkedGitHub(tax: Taxonomy, ...extraLabels: string[]) {
  let next = 40;
  const { t } = gitHub(
    (c) => {
      if (c.op === "TrackerSearch")
        return {
          search: {
            issueCount: 0,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        };
      if (c.op === "TrackerIssue")
        return oneIssue(
          issueNode({ number: 1, extra: { subIssues: conn([]) } }),
        );
      if (c.op === "TrackerRepository") return { repository: { id: "R_1" } };
      if (c.op === "TrackerLabels")
        return repoLabels(
          "pr-followup",
          "repo:web",
          "repo:api",
          ...extraLabels,
          ...JIG_TAXONOMY.types,
          ...JIG_TAXONOMY.sizes,
          ...["urgent", "high", "medium", "low"].map((p) => `priority: ${p}`),
        );
      if (c.op === "TrackerCreate") {
        next += 1;
        return {
          createIssue: {
            issue: {
              number: next,
              url: `https://github.com/acme/app/issues/${next}`,
            },
          },
        };
      }
      throw new Error(`unexpected ${c.op}`);
    },
    { taxonomy: JIG_TAXONOMY },
  );
  const asked: NewIssue[] = [];
  const checked = checkedTracker(persistedTracker(t), FACETS, tax);
  return {
    tracker: {
      ...checked,
      createIssue: (issue: NewIssue) => {
        asked.push(issue);
        return checked.createIssue(issue);
      },
    },
    asked,
  };
}

function bodyWith(...sources: string[]): string {
  let body = "## Summary\n\nWhat changed.";
  for (const source of sources)
    body = withDeferredEntry(body, {
      ...REC,
      source,
      finding: `The finding on ${source}.`,
      reason: "r",
    }).body;
  return body;
}

describe("file-deferred.ts fills a required group from the catalog", () => {
  test("files a finding on a covered file with its area's label of the group", async () => {
    const forge = fakeForge(bodyWith(thread(1)), { [thread(1)]: "web/app.ts" });
    const { tracker, asked } = checkedGitHub(taxonomy());
    const r = await fileDeferred(forge, tracker, "42", {
      label: "pr-followup",
      facets: FACETS,
      taxonomy: taxonomy(),
      catalog: () => CATALOG,
    });
    expect(r.why).toBeNull();
    expect(r.forPerson).toEqual([]);
    expect(r.filed.map((f) => f.key)).toEqual(["#41"]);
    expect(asked.map((i) => i.labels)).toEqual([["pr-followup", "repo:web"]]);
    expect(deferredEntries(forge.state.body)[0]?.filed?.key).toBe("#41");
  });

  test("leaves a finding on a file no area covers for a person, naming the group, and files the rest", async () => {
    const forge = fakeForge(bodyWith(thread(1), thread(2)), {
      [thread(1)]: "scripts/build.ts",
      [thread(2)]: "api/server.ts",
    });
    const { tracker, asked } = checkedGitHub(taxonomy());
    const r = await fileDeferred(forge, tracker, "42", {
      label: "pr-followup",
      facets: FACETS,
      taxonomy: taxonomy(),
      catalog: () => CATALOG,
    });
    expect(r.why).toBeNull();
    expect(r.forPerson.map((p) => [p.entry.source, p.why])).toEqual([
      [
        thread(1),
        "it lacks a repo label: no area of the change-area catalog covers scripts/build.ts",
      ],
    ]);
    expect(asked.map((i) => i.labels)).toEqual([["pr-followup", "repo:api"]]);
    const [left, filed] = deferredEntries(forge.state.body);
    expect(left?.filed).toBeUndefined();
    expect(filed?.filed?.key).toBe("#41");
    expect(forge.pathReads).toBe(1);
  });

  test("a thread the pull request does not list is named as such, not as a finding on no file", async () => {
    const forge = fakeForge(bodyWith(thread(9)), {});
    const { tracker, asked } = checkedGitHub(taxonomy());
    const r = await fileDeferred(forge, tracker, "42", {
      label: "pr-followup",
      facets: FACETS,
      taxonomy: taxonomy(),
      catalog: () => CATALOG,
    });
    expect(asked).toEqual([]);
    expect(r.forPerson.map((p) => p.why)).toEqual([
      `it lacks a repo label, which is derived only from the file a review thread is on: no review thread of this pull request starts at ${thread(9)}`,
    ]);
  });

  test("files exactly as before where the taxonomy requires no other group", async () => {
    const forge = fakeForge(bodyWith(thread(1)), {});
    const { tracker, asked } = checkedGitHub(taxonomy(false));
    let catalogReads = 0;
    const r = await fileDeferred(forge, tracker, "42", {
      label: "pr-followup",
      facets: FACETS,
      taxonomy: taxonomy(false),
      catalog: () => {
        catalogReads += 1;
        return CATALOG;
      },
    });
    expect(r.why).toBeNull();
    expect(asked.map((i) => i.labels)).toEqual([["pr-followup"]]);
    expect(forge.pathReads).toBe(0);
    expect(catalogReads).toBe(0);
  });

  test("fills an unmet choice of the followup label from the thread's file", async () => {
    const forge = fakeForge(bodyWith(thread(1)), { [thread(1)]: "web/app.ts" });
    const choosing: Taxonomy = {
      ...taxonomy(false),
      flags: [
        {
          id: "pr-followup",
          requires: [],
          requiresOneOf: ["frontend", "backend"],
          requiresCategory: [],
        },
        {
          id: "frontend",
          requires: [],
          requiresOneOf: [],
          requiresCategory: [],
        },
      ],
    };
    const catalog: CatalogSource = {
      catalog: parseCatalog({
        areas: {
          web: { paths: ["web/**"], tracker: { flags: ["Frontend"] } },
        },
      }),
    };
    const { tracker, asked } = checkedGitHub(choosing, "frontend");
    const r = await fileDeferred(forge, tracker, "42", {
      label: "pr-followup",
      facets: FACETS,
      taxonomy: choosing,
      catalog: () => catalog,
    });
    expect(r.why).toBeNull();
    expect(r.forPerson).toEqual([]);
    expect(asked.map((i) => i.labels)).toEqual([["pr-followup", "frontend"]]);
    expect(forge.pathReads).toBe(1);
  });

  test("without the derived label the filing check refuses the finding", async () => {
    const { tracker } = checkedGitHub(taxonomy());
    await expect(
      tracker.createIssue({
        title: "t",
        description: "d",
        labels: ["pr-followup"],
        type: "bug",
        priority: 2,
        size: "small",
      }),
    ).rejects.toThrow("no repo label");
  });
});

describe("the labels a deferred finding is filed with", () => {
  const derive = (path: string, catalog: CatalogSource = CATALOG) =>
    entryLabels("pr-followup", { path }, taxonomy(), () => catalog);

  test("a finding on no file names why, and the group is not derived", () => {
    expect(
      entryLabels(
        "pr-followup",
        { none: "it is a summary finding" },
        taxonomy(),
        () => CATALOG,
      ),
    ).toEqual({
      why: "it lacks a repo label, which is derived only from the file a review thread is on: it is a summary finding",
    });
  });

  test("labels match ignoring case, and the taxonomy's spelling is filed", () => {
    const shouting: CatalogSource = {
      catalog: parseCatalog({
        areas: {
          web: { paths: ["web/**"], tracker: { labels: ["Repo:Web"] } },
        },
      }),
    };
    expect(derive("web/app.ts", shouting)).toEqual({
      labels: ["pr-followup", "repo:web"],
    });
  });

  test("areas that carry two labels of the group are no certainty", () => {
    expect(derive("api/shared/types.ts")).toEqual({
      why: "it lacks a repo label: the areas covering api/shared/types.ts carry more than one (repo:web and repo:api)",
    });
  });

  test("an area that carries no label of the group derives none", () => {
    expect(derive("docs/guide.md")).toEqual({
      why: "it lacks a repo label: no area covering docs/guide.md (docs) carries one",
    });
  });

  test("without a catalog the group is not derived, and why is named", () => {
    expect(
      derive("web/app.ts", { catalog: null, why: "no catalog here" }),
    ).toEqual({ why: "it lacks a repo label: no catalog here" });
  });

  test("only the group's labels are added, not the area's other tracker labels", () => {
    expect(derive("web/app.ts")).toEqual({
      labels: ["pr-followup", "repo:web"],
    });
  });

  test("with no taxonomy the follow-up label alone is filed", () => {
    expect(
      entryLabels("pr-followup", { path: "web/app.ts" }, null, () => {
        throw new Error("the catalog is not read");
      }),
    ).toEqual({ labels: ["pr-followup"] });
  });
});

describe("a required category", () => {
  const areas: Taxonomy = {
    ...taxonomy(false),
    categories: [
      {
        id: "area",
        prefix: "area:",
        labels: ["area:ui", "area:server"],
        open: null,
        max: null,
        recommended: false,
        required: true,
        notRequiredOn: ["epic"],
        requires: [],
        requiresOneOf: [],
        fieldOnly: false,
      },
    ],
  };
  const catalog: CatalogSource = {
    catalog: parseCatalog({
      areas: {
        web: {
          paths: ["web/**"],
          tracker: { labels: ["Area:UI", "repo:web"] },
        },
        served: {
          paths: ["web/served/**"],
          tracker: { labels: ["area:server"] },
        },
        docs: { paths: ["docs/**"] },
      },
    }),
  };
  const labelsFor = (path: string, present: string[] = []) =>
    entryLabels("pr-followup", { path }, areas, () => catalog, present);

  test("takes every label of it the file's areas carry, as the taxonomy spells them", () => {
    expect(labelsFor("web/served/a.ts")).toEqual({
      labels: ["pr-followup", "area:ui", "area:server"],
    });
  });

  test("is met by a label the entry already has", () => {
    expect(labelsFor("docs/a.md", ["area:ui"])).toEqual({
      labels: ["pr-followup", "area:ui"],
    });
  });

  test("is not asked of a type its not_required_on lists", () => {
    expect(
      entryLabels(
        "pr-followup",
        { path: "docs/a.md" },
        areas,
        () => catalog,
        [],
        "epic",
      ),
    ).toEqual({ labels: ["pr-followup"] });
  });

  test("spells an open category's prefix as the taxonomy does", () => {
    const open: Taxonomy = {
      ...areas,
      categories: areas.categories.map((c) => ({
        ...c,
        labels: [],
        open: /^[A-Za-z]+$/,
      })),
    };
    expect(
      entryLabels("pr-followup", { path: "web/a.ts" }, open, () => catalog),
    ).toEqual({ labels: ["pr-followup", "area:UI"] });
  });

  test("leaves the entry to a person where what a label requires is not carried", () => {
    const requiring: Taxonomy = {
      ...areas,
      categories: areas.categories.map((c) => ({
        ...c,
        requires: ["frontend"],
      })),
    };
    expect(
      entryLabels(
        "pr-followup",
        { path: "web/a.ts" },
        requiring,
        () => catalog,
      ),
    ).toEqual({
      why: "it lacks an area label: it requires 'frontend' beside it, which no area covering web/a.ts (web) carries",
    });
  });

  const withFlag: Taxonomy = {
    ...areas,
    categories: areas.categories.map((c) => ({ ...c, requires: ["frontend"] })),
    flags: [
      {
        id: "pr-followup",
        requires: [],
        requiresOneOf: [],
        requiresCategory: [],
      },
      { id: "frontend", requires: [], requiresOneOf: [], requiresCategory: [] },
    ],
  };
  const flaggedCatalog: CatalogSource = {
    catalog: parseCatalog({
      areas: {
        web: {
          paths: ["web/**"],
          tracker: { labels: ["Area:UI"], flags: ["Frontend"] },
        },
      },
    }),
  };
  const flaggedLabels = (tax: Taxonomy) =>
    entryLabels("pr-followup", { path: "web/a.ts" }, tax, () => flaggedCatalog);

  test("satisfies a category prerequisite from the area's tracker flags", () => {
    expect(flaggedLabels(withFlag)).toEqual({
      labels: ["pr-followup", "area:ui", "frontend"],
    });
  });

  test("reconsiders a required group after adding a flag that exempts it", () => {
    const exempted: Taxonomy = {
      ...withFlag,
      groups: withFlag.groups.map((g) =>
        g.id === "repo"
          ? { ...g, required: true, notRequiredOn: ["frontend"] }
          : g,
      ),
    };
    expect(flaggedLabels(exempted)).toEqual({
      labels: ["pr-followup", "area:ui", "frontend"],
    });
  });

  test("explains an added flag's unmet category prerequisite", () => {
    const constrained: Taxonomy = {
      ...withFlag,
      categories: [
        ...withFlag.categories,
        {
          id: "team",
          prefix: "team:",
          labels: ["team:ui"],
          open: null,
          max: null,
          recommended: false,
          required: false,
          notRequiredOn: [],
          fieldOnly: false,
          requires: [],
          requiresOneOf: [],
        },
      ],
      flags: withFlag.flags.map((f) =>
        f.id === "frontend" ? { ...f, requiresCategory: ["team"] } : f,
      ),
    };
    expect(flaggedLabels(constrained)).toEqual({
      why: "'frontend' requires at least one label of category 'team' (team:…) beside it",
    });
  });

  test("leaves the entry to a person where no area carries one, naming it", () => {
    expect(labelsFor("docs/a.md")).toEqual({
      why: "it lacks an area label: no area covering docs/a.md (docs) carries one",
    });
  });
});

describe("a projected flag that lifts or requires", () => {
  const lifted = (tax: Taxonomy, catalog: CatalogSource) =>
    entryLabels("pr-followup", { path: "web/a.ts" }, tax, () => catalog);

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

  test("files a projected flag for a family the areas carry no label of, whose requirement the flag lifts", () => {
    const exempted: Taxonomy = {
      ...taxonomy(),
      groups: taxonomy().groups.map((g) =>
        g.id === "repo"
          ? { ...g, required: true, notRequiredOn: ["frontend"] }
          : g,
      ),
      flags: [
        {
          id: "frontend",
          requires: [],
          requiresOneOf: [],
          requiresCategory: [],
        },
      ],
    };
    const catalog: CatalogSource = {
      catalog: parseCatalog({
        areas: {
          web: { paths: ["web/**"], tracker: { flags: ["Frontend"] } },
        },
      }),
    };
    expect(lifted(exempted, catalog)).toEqual({
      labels: ["pr-followup", "frontend"],
    });
  });

  test("derives, with a required flag, the other flag its own requires names and the areas carry", () => {
    const chained: Taxonomy = {
      ...taxonomy(false),
      categories: [{ ...areaCategory, requires: ["frontend"] }],
      flags: [
        {
          id: "pr-followup",
          requires: [],
          requiresOneOf: [],
          requiresCategory: [],
        },
        {
          id: "frontend",
          requires: ["design"],
          requiresOneOf: [],
          requiresCategory: [],
        },
        { id: "design", requires: [], requiresOneOf: [], requiresCategory: [] },
      ],
    };
    const catalog: CatalogSource = {
      catalog: parseCatalog({
        areas: {
          web: {
            paths: ["web/**"],
            tracker: { labels: ["Area:UI"], flags: ["Frontend", "Design"] },
          },
        },
      }),
    };
    expect(lifted(chained, catalog)).toEqual({
      labels: ["pr-followup", "area:ui", "frontend", "design"],
    });
  });

  test("derives, with a required flag, a label of the category its requires_category names", () => {
    const flagged: Taxonomy = {
      ...taxonomy(false),
      categories: [
        { ...areaCategory, requires: ["frontend"] },
        {
          id: "team",
          prefix: "team:",
          labels: ["team:ui"],
          open: null,
          max: null,
          recommended: false,
          required: false,
          notRequiredOn: [],
          requires: [],
          requiresOneOf: [],
          fieldOnly: false,
        },
      ],
      flags: [
        {
          id: "pr-followup",
          requires: [],
          requiresOneOf: [],
          requiresCategory: [],
        },
        {
          id: "frontend",
          requires: [],
          requiresOneOf: [],
          requiresCategory: ["team"],
        },
      ],
    };
    const catalog: CatalogSource = {
      catalog: parseCatalog({
        areas: {
          web: {
            paths: ["web/**"],
            tracker: { labels: ["Area:UI", "team:ui"], flags: ["Frontend"] },
          },
        },
      }),
    };
    expect(lifted(flagged, catalog)).toEqual({
      labels: ["pr-followup", "area:ui", "frontend", "team:ui"],
    });
  });

  test("reports a prerequisite the entry's own labels leave unmet, with no family missing", () => {
    const constraining: Taxonomy = {
      ...taxonomy(false),
      flags: [
        {
          id: "pr-followup",
          requires: ["frontend"],
          requiresOneOf: [],
          requiresCategory: [],
        },
        {
          id: "frontend",
          requires: [],
          requiresOneOf: [],
          requiresCategory: [],
        },
      ],
    };
    expect(
      entryLabels("pr-followup", { path: "web/a.ts" }, constraining, () => {
        throw new Error("the catalog is not read");
      }),
    ).toEqual({ why: "'pr-followup' requires 'frontend' beside it" });
  });

  test("returns the entry's own labels when no family is missing and each prerequisite is met", () => {
    const constraining: Taxonomy = {
      ...taxonomy(false),
      flags: [
        {
          id: "pr-followup",
          requires: ["frontend"],
          requiresOneOf: [],
          requiresCategory: [],
        },
        {
          id: "frontend",
          requires: [],
          requiresOneOf: [],
          requiresCategory: [],
        },
      ],
    };
    expect(
      entryLabels(
        "pr-followup",
        { path: "web/a.ts" },
        constraining,
        () => {
          throw new Error("the catalog is not read");
        },
        ["frontend"],
      ),
    ).toEqual({ labels: ["pr-followup", "frontend"] });
  });
  test("derives projected alternatives and reuses a type facet or labels already present", () => {
    const base = taxonomy(false);
    const constrained: Taxonomy = {
      ...base,
      types: ["bug", "chore"],
      categories: [
        {
          ...areaCategory,
          requiresOneOf: ["bug", "repo:web", "frontend", "fallback"],
        },
      ],
      flags: [
        {
          id: "fallback",
          requires: [],
          requiresOneOf: [],
          requiresCategory: [],
        },
        {
          id: "frontend",
          requires: [],
          requiresOneOf: ["chore", "design"],
          requiresCategory: [],
        },
        { id: "design", requires: [], requiresOneOf: [], requiresCategory: [] },
      ],
    };
    const lookup = (flags: string[], type: string, present: string[] = []) =>
      entryLabels(
        "pr-followup",
        { path: "web/a.ts" },
        constrained,
        () => ({
          catalog: parseCatalog({
            areas: {
              web: {
                paths: ["web/**"],
                tracker: { labels: ["Area:UI"], flags },
              },
            },
          }),
        }),
        present,
        type,
      );

    expect(lookup([], "bug")).toEqual({ labels: ["pr-followup", "area:ui"] });
    expect(lookup(["Frontend"], "chore")).toEqual({
      labels: ["pr-followup", "area:ui", "frontend"],
    });
    expect(lookup(["Frontend", "Design"], "feature")).toEqual({
      labels: ["pr-followup", "area:ui", "frontend", "design"],
    });
    expect(lookup(["Frontend"], "feature", ["design"])).toEqual({
      labels: ["pr-followup", "design", "area:ui", "frontend"],
    });
    expect(lookup(["Frontend", "Fallback"], "feature")).toEqual({
      labels: ["pr-followup", "area:ui", "fallback"],
    });
    expect(lookup(["repo:web", "Fallback"], "feature", ["repo:api"])).toEqual({
      labels: ["pr-followup", "repo:api", "area:ui", "fallback"],
    });
    expect(lookup([], "chore")).toHaveProperty(
      "why",
      expect.stringContaining("requires one of"),
    );
    expect(lookup(["Frontend"], "feature")).toEqual({
      why: "'frontend' requires one of 'chore', 'design' beside it",
    });
  });

  test("fills an unmet choice of the entry's own labels, whatever families are missing", () => {
    const choosing = (flags: LabelFlag[], required: boolean): Taxonomy => ({
      ...taxonomy(required),
      flags: [
        {
          id: "pr-followup",
          requires: [],
          requiresOneOf: ["frontend", "backend"],
          requiresCategory: [],
        },
        ...flags,
      ],
    });
    const catalog = (flags: string[]): CatalogSource => ({
      catalog: parseCatalog({
        areas: {
          web: { paths: ["web/**"], tracker: { labels: ["repo:web"], flags } },
        },
      }),
    });
    const blank: LabelFlag = {
      id: "frontend",
      requires: [],
      requiresOneOf: [],
      requiresCategory: [],
    };
    // No family missing: the choice is filled straight from the areas.
    expect(
      entryLabels(
        "pr-followup",
        { path: "web/a.ts" },
        choosing([blank], false),
        () => catalog(["Frontend"]),
      ),
    ).toEqual({ labels: ["pr-followup", "frontend"] });
    // A family missing beside it: filling it carries the choice too.
    expect(
      entryLabels(
        "pr-followup",
        { path: "web/a.ts" },
        choosing([blank], true),
        () => catalog(["Frontend"]),
      ),
    ).toEqual({ labels: ["pr-followup", "repo:web", "frontend"] });
    // An area carrying no alternative leaves the choice to a person, and
    // the labels that settle as they stand still read no catalog.
    expect(
      entryLabels(
        "pr-followup",
        { path: "web/a.ts" },
        choosing([blank], false),
        () => catalog([]),
      ),
    ).toEqual({
      why: "'pr-followup' requires one of 'frontend', 'backend' beside it",
    });
    expect(
      entryLabels(
        "pr-followup",
        { path: "web/a.ts" },
        choosing([blank], false),
        () => {
          throw new Error("the catalog is not read");
        },
        ["backend"],
      ),
    ).toEqual({ labels: ["pr-followup", "backend"] });
  });

  test("bounds the search for a label combination and says so when it stops", () => {
    const depth = 18;
    const step = (id: string, i: number): LabelFlag => ({
      id,
      requires: [],
      requiresOneOf: i === depth ? ["nowhere"] : [`f${i + 1}`, `b${i + 1}`],
      requiresCategory: [],
    });
    const bounded: Taxonomy = {
      ...taxonomy(false),
      categories: [{ ...areaCategory, requiresOneOf: ["nowhere"] }],
      flags: [
        step("pr-followup", 0),
        ...Array.from({ length: depth }, (_, i) => step(`f${i + 1}`, i + 1)),
        ...Array.from({ length: depth }, (_, i) => step(`b${i + 1}`, i + 1)),
      ],
    };
    const catalog: CatalogSource = {
      catalog: parseCatalog({
        areas: {
          web: {
            paths: ["web/**"],
            tracker: {
              labels: ["area:ui"],
              flags: [
                ...Array.from({ length: depth }, (_, i) => `F${i + 1}`),
                ...Array.from({ length: depth }, (_, i) => `B${i + 1}`),
              ],
            },
          },
        },
      }),
    };
    // Every combination the areas can file leaves the area label's choice
    // unmet, so a full search would try them all before reporting it.
    const result = entryLabels(
      "pr-followup",
      { path: "web/a.ts" },
      bounded,
      () => catalog,
    );
    expect(result).toHaveProperty(
      "why",
      expect.stringContaining("requires one of"),
    );
    expect(result).toHaveProperty(
      "why",
      expect.stringContaining("stopped at its bound"),
    );
  });
});
