import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  lintTaxonomyText,
  type Taxonomy,
} from "../../../../plugin/shared/taxonomy/taxonomy.ts";
import {
  declaresLabel,
  validateLabels,
} from "../../../../packages/harness/src/shared/taxonomy/validate.ts";
import {
  type Deps,
  main,
} from "../../../../packages/harness/src/skills/file-issue/validate-labels.ts";
import {
  type Call,
  jira,
  routes,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const lintScript = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/file-issue",
  "check-label-taxonomy.ts",
);

/** A taxonomy with one field-only category beside the given YAML lines. */
const taxonomyText = (category: string, extra = "") => `version: 1
types: [{ id: feature }, { id: bug }]
statuses: [{ id: todo }]
flags:
  - id: hitl
    fires: [human-review]
    scope: shipping-item
    apply_when: a person decides
${extra}
categories:
  - id: area
    prefix: "area:"
    labels: [{ id: api }]
  - id: fixversion
    prefix: "fixversion:"
${category}
`;

const FIELD_ONLY = `    field_only: true
    open: "[0-9][0-9.]*"
    labels: [{ id: "2.4" }]`;

const problemsOf = (text: string) => lintTaxonomyText(text).problems;
const taxonomy = lintTaxonomyText(taxonomyText(FIELD_ONLY))
  .taxonomy as Taxonomy;

describe("the taxonomy lint and a field-only category", () => {
  test("accepts a category that declares itself field-only", () => {
    const lint = lintTaxonomyText(taxonomyText(FIELD_ONLY));
    expect(lint.problems).toEqual([]);
    const categories = lint.taxonomy?.categories ?? [];
    expect(categories.map((c) => [c.id, c.fieldOnly])).toEqual([
      ["area", false],
      ["fixversion", true],
    ]);
  });

  test("refuses a field_only that is not true or false", () => {
    for (const value of ["yes", "1", "null", "[true]"])
      expect(
        problemsOf(
          taxonomyText(`    field_only: ${value}\n    open: "[0-9.]+"`),
        ),
      ).toEqual([
        "category 'fixversion' has a 'field_only:' that is not true or false",
      ]);
  });

  test("refuses field_only beside recommended, and on any entry but a category", () => {
    expect(
      problemsOf(taxonomyText(`${FIELD_ONLY}\n    recommended: true`)),
    ).toEqual([
      "category 'fixversion' is 'field_only: true' and 'recommended: true' (its values are set on the tracker field after filing, so a filing never carries one)",
    ]);
    const onFlag = problemsOf(
      taxonomyText(
        FIELD_ONLY,
        "  - id: ops\n    fires: [x]\n    scope: container\n    apply_when: y\n    field_only: true",
      ),
    );
    expect(onFlag).toHaveLength(1);
    expect(onFlag[0]).toContain(
      "'flags' entry 'ops' has an unknown key 'field_only:'",
    );
  });

  test("refuses a requires or requires_category no filing could meet", () => {
    const flagRequires = problemsOf(
      taxonomyText(
        FIELD_ONLY,
        '  - id: release\n    fires: [x]\n    scope: shipping-item\n    apply_when: y\n    requires: ["fixversion:2.4"]\n    requires_category: [fixversion]',
      ),
    );
    expect(flagRequires).toEqual([
      "flag 'release' requires 'fixversion:2.4', a label of field-only category 'fixversion' whose values are set on the tracker field after filing, so a filing never carries one",
      "flag 'release' has requires_category 'fixversion', a field-only category whose values are set on the tracker field after filing, so a filing never carries one",
    ]);
    const categoryRequires = problemsOf(
      taxonomyText(FIELD_ONLY).replace(
        "labels: [{ id: api }]",
        'labels: [{ id: api }]\n    requires: ["fixversion:2.4"]',
      ),
    );
    expect(categoryRequires).toEqual([
      "category 'area' requires 'fixversion:2.4', a label of field-only category 'fixversion' whose values are set on the tracker field after filing, so a filing never carries one",
    ]);
  });

  test("a field-only category requiring its own label is reported once", () => {
    expect(
      problemsOf(
        taxonomyText(`${FIELD_ONLY}\n    requires: ["fixversion:2.4"]`),
      ),
    ).toEqual([
      "category 'fixversion' requires 'fixversion:2.4', one of its own labels",
    ]);
  });

  test("the lint command passes a field-only category and fails a malformed one", () => {
    const dir = makeTempDir("field-only-lint-");
    const good = join(dir, "good.yaml");
    const bad = join(dir, "bad.yaml");
    writeFileSync(good, taxonomyText(FIELD_ONLY));
    writeFileSync(
      bad,
      taxonomyText('    field_only: "true"\n    open: "[0-9.]+"'),
    );
    const lint = (path: string) =>
      Bun.spawnSync([process.execPath, lintScript, path]);
    expectSpawnExit(lint(good), 0);
    const failed = lint(bad);
    expectSpawnExit(failed, 1);
    expect(failed.stdout.toString()).toContain(
      "category 'fixversion' has a 'field_only:' that is not true or false",
    );
  });
});

describe("the label validator and a field-only category", () => {
  test("knows its labels, warns where they go, and leaves them out of the labels to write", () => {
    const result = validateLabels(
      ["feature", "area:api", "fixversion:2.4", "fixversion:3.0.1"],
      taxonomy,
    );
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.labels).toEqual(["feature", "area:api"]);
    expect(result.fieldOnly).toEqual(["fixversion:2.4", "fixversion:3.0.1"]);
    expect(result.parsed.unknown).toEqual([]);
    expect(result.warnings).toEqual([
      "'fixversion:2.4', 'fixversion:3.0.1' are values of field-only category 'fixversion': set them on the tracker field after filing, not as labels (left out of the labels to write)",
    ]);
    expect(declaresLabel(taxonomy, "fixversion:2.4")).toBe(true);
  });

  test("still refuses a value its pattern does not match, and names no field-only label when none is given", () => {
    const bad = validateLabels(["feature", "fixversion:next"], taxonomy);
    expect(bad.valid).toBe(false);
    expect(bad.errors).toEqual([
      "'fixversion:next' is not a valid 'fixversion:' label: its slug must match ^(?:[0-9][0-9.]*)$",
    ]);
    const plain = validateLabels(["feature", "area:api"], taxonomy);
    expect(plain.fieldOnly).toEqual([]);
    expect(plain.warnings).toEqual([]);
  });

  test("without the declaration the label is an ordinary one, and without the category it is unknown", () => {
    const plain = lintTaxonomyText(taxonomyText('    open: "[0-9][0-9.]*"'))
      .taxonomy as Taxonomy;
    const ordinary = validateLabels(["feature", "fixversion:2.4"], plain);
    expect(ordinary.fieldOnly).toEqual([]);
    expect(ordinary.labels).toEqual(["feature", "fixversion:2.4"]);
    const absent = lintTaxonomyText(
      taxonomyText('    open: "[0-9][0-9.]*"').replace(
        / {2}- id: fixversion[\s\S]*$/,
        "",
      ),
    ).taxonomy as Taxonomy;
    const unknown = validateLabels(["feature", "fixversion:2.4"], absent);
    expect(unknown.valid).toBe(false);
    expect(unknown.errors).toEqual([
      "unknown label: fixversion:2.4 (not in the taxonomy)",
    ]);
  });
});

describe("validate-labels.ts with a field-only category", () => {
  const dir = makeTempDir("field-only-validate-");
  const path = join(dir, "label-taxonomy.yaml");
  writeFileSync(path, taxonomyText(FIELD_ONLY));
  const labels = ["feature", "area:api", "fixversion:2.4"];

  const capture = async (argv: string[], deps: Deps) => {
    const lines: string[] = [];
    const { log, error } = console;
    console.log = (line: string) => lines.push(line);
    console.error = (line: string) => lines.push(line);
    try {
      return { code: await main(argv, deps), out: lines.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  };
  /** A tracker whose labels are `names`, backing only `prefixes` as read-only fields. */
  const tracker = (names: string[], prefixes = ["fixversion:"]) => {
    let opened = 0;
    const deps: Deps = {
      openTracker: () => {
        opened++;
        return {
          listLabels: async () => names.map((name) => ({ name, group: null })),
          fieldLabelProblems: async (asked) =>
            new Map(
              asked
                .filter((p) => !prefixes.includes(p))
                .map((p) => [
                  p,
                  `the configured tracker has no field read as labels with the prefix '${p}' (issue_tracker.jira.field_labels)`,
                ]),
            ),
        };
      },
      readStdin: async () => "",
    };
    return { deps, opened: () => opened };
  };

  test("without --check-tracker: valid, with the post-filing note", async () => {
    const { deps, opened } = tracker([]);
    const { code, out } = await capture(["--taxonomy", path, ...labels], deps);
    expect(code).toBe(0);
    expect(out).toContain("VALID (2 labels)");
    expect(out).toContain(
      "WARNING: 'fixversion:2.4' is a value of field-only category 'fixversion': set it on the tracker field after filing, not as a label",
    );
    expect(opened()).toBe(0);
  });

  test("with --check-tracker: no tracker label is looked up for a field-only value", async () => {
    const { deps, opened } = tracker(["feature", "area:api"]);
    const { code, out } = await capture(
      ["--check-tracker", "--json", "--taxonomy", path, ...labels],
      deps,
    );
    expect(code).toBe(0);
    expect(opened()).toBe(1);
    const result = JSON.parse(out);
    expect(result.valid).toBe(true);
    expect(result.labels).toEqual(["feature", "area:api"]);
    expect(result.fieldOnly).toEqual(["fixversion:2.4"]);
    expect(result.errors).toEqual([]);
  });

  test("with --check-tracker and a filing draft: placement is read, and the field-only value is still left out", async () => {
    const file = join(dir, "draft.json");
    writeFileSync(
      file,
      JSON.stringify({
        title: "Ship it",
        description: "Body",
        labels: ["area:api", "fixversion:2.4"],
        type: "feature",
        priority: 3,
      }),
    );
    const drafts: string[][] = [];
    const deps: Deps = {
      openTracker: () => ({
        listLabels: async () =>
          ["feature", "area:api"].map((name) => ({ name, group: null })),
        fieldLabelProblems: async () => new Map(),
        filedAs: async (draft) => {
          drafts.push(draft.labels);
          return { nativeType: null, labels: draft.labels };
        },
        unavailableFacets: async () => [],
      }),
      readStdin: async () => "",
    };
    const { code, out } = await capture(
      ["--check-tracker", "--json", "--taxonomy", path, "--input", file],
      deps,
    );
    expect(code).toBe(0);
    expect(drafts).toHaveLength(1);
    const result = JSON.parse(out);
    expect(result.labels).toEqual(["area:api"]);
    expect(result.fieldOnly).toEqual(["fixversion:2.4"]);
  });

  test("with --check-tracker: a real label still missing from the tracker fails", async () => {
    const { deps } = tracker(["feature"]);
    const { code, out } = await capture(
      ["--check-tracker", "--taxonomy", path, ...labels],
      deps,
    );
    expect(code).toBe(3);
    expect(out).toContain("not in the tracker: area:api");
    expect(out).not.toContain("not in the tracker: area:api, fixversion");
  });

  test("with --check-tracker: a field-only category with no tracker field behind its prefix is invalid", async () => {
    const { deps } = tracker(["feature", "area:api"], []);
    const { code, out } = await capture(
      ["--check-tracker", "--taxonomy", path, ...labels],
      deps,
    );
    expect(code).toBe(3);
    expect(out).toContain(
      "category 'fixversion' is 'field_only: true', but the configured tracker has no field read as labels with the prefix 'fixversion:'",
    );
  });

  test("with --check-tracker: an unused unmapped field-only category is also invalid", async () => {
    const { deps } = tracker(["feature", "area:api"], []);
    const { code, out } = await capture(
      ["--check-tracker", "--taxonomy", path, "feature", "area:api"],
      deps,
    );
    expect(code).toBe(3);
    expect(out).toContain(
      "category 'fixversion' is 'field_only: true', but the configured tracker has no field read as labels with the prefix 'fixversion:'",
    );
  });

  test("with --check-tracker: a tracker without field-label support rejects field-only categories", async () => {
    const deps: Deps = {
      openTracker: () => ({
        listLabels: async () =>
          ["feature", "area:api"].map((name) => ({ name, group: null })),
      }),
      readStdin: async () => "",
    };
    const { code, out } = await capture(
      ["--check-tracker", "--taxonomy", path, "feature", "area:api"],
      deps,
    );
    expect(code).toBe(3);
    expect(out).toContain(
      "category 'fixversion' is 'field_only: true', but the configured tracker has no field read as labels with the prefix 'fixversion:'",
    );
  });
});

describe("validate-labels.ts --check-tracker against Jira field backing", () => {
  const dir = makeTempDir("field-only-jira-");
  const writeTaxonomy = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, body);
    return file;
  };
  const taxPath = writeTaxonomy("fixversion.yaml", taxonomyText(FIELD_ONLY));
  const SITE_FIELDS = [
    {
      id: "fixVersions",
      name: "Fix versions",
      schema: { type: "array", items: "version", system: "fixVersions" },
      clauseNames: ["fixVersion"],
    },
    {
      id: "customfield_10050",
      name: "Size",
      schema: { type: "option" },
    },
    {
      id: "customfield_10060",
      name: "Work Type",
      schema: { type: "option" },
    },
    {
      id: "priority",
      name: "Priority",
      schema: { type: "priority", system: "priority" },
    },
    {
      id: "issuetype",
      name: "Issue Type",
      schema: { type: "issuetype", system: "issuetype" },
    },
    {
      id: "customfield_10070",
      name: "Team",
      schema: { type: "option" },
    },
    {
      id: "customfield_10071",
      name: "Team",
      schema: { type: "option" },
    },
    {
      id: "customfield_10080",
      name: "Driver",
      schema: { type: "user" },
    },
    {
      id: "customfield_10090",
      name: "Notes",
      schema: {
        type: "string",
        custom: "com.atlassian.jira.plugin.system.customfieldtypes:textarea",
      },
    },
  ];
  const siteLabels = {
    values: ["feature", "bug", "small", "area:api"],
    startAt: 0,
    maxResults: 1000,
    total: 4,
    isLast: true,
  };
  const capture = async (argv: string[], deps: Deps) => {
    const lines: string[] = [];
    const { log, error } = console;
    console.log = (line: string) => lines.push(line);
    console.error = (line: string) => lines.push(line);
    try {
      return { code: await main(argv, deps), out: lines.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  };
  const jiraDeps = (
    overlay: Parameters<typeof jira>[1],
    fieldResponse: unknown = SITE_FIELDS,
  ): Deps => ({
    openTracker: () =>
      jira(
        routes({
          "GET field": fieldResponse,
          "GET label": siteLabels,
        }),
        overlay,
      ).t,
    readStdin: async () => "",
  });

  test("passes when every field-only category maps to one non-facet field of a supported type", async () => {
    const deps = jiraDeps({
      issue_tracker: {
        jira: { field_labels: { "Fix versions": "fixversion:" } },
      },
    });
    const used = await capture(
      [
        "--check-tracker",
        "--json",
        "--taxonomy",
        taxPath,
        "feature",
        "area:api",
        "fixversion:2.4",
      ],
      deps,
    );
    expect(used.code).toBe(0);
    expect(JSON.parse(used.out).fieldOnly).toEqual(["fixversion:2.4"]);
    const unused = await capture(
      [
        "--check-tracker",
        "--json",
        "--taxonomy",
        taxPath,
        "feature",
        "area:api",
      ],
      deps,
    );
    expect(unused.code).toBe(0);
  });

  test("refuses an unused field-only category mapped to no field", async () => {
    const deps = jiraDeps({ issue_tracker: { jira: { field_labels: {} } } });
    const { code, out } = await capture(
      [
        "--check-tracker",
        "--json",
        "--taxonomy",
        taxPath,
        "feature",
        "area:api",
      ],
      deps,
    );
    expect(code).toBe(3);
    expect(JSON.parse(out).errors[0]).toContain("fixversion:");
  });

  test("refuses a field-only category mapped to a field that keeps size, type or priority", async () => {
    const sizeTax = writeTaxonomy(
      "size-field-only.yaml",
      `version: 1
types: [{ id: feature }, { id: bug }]
statuses: [{ id: todo }]
groups:
  - id: size
    labels: [{ id: small }, { id: large }]
categories:
  - id: area
    prefix: "area:"
    labels: [{ id: api }]
  - id: sizing
    prefix: "sizing:"
    field_only: true
    labels: [{ id: small }]
`,
    );
    // By field name, and by id alias (facets uses id, field_labels uses name)
    for (const facetField of ["Size", "customfield_10050"]) {
      const deps = jiraDeps({
        issue_tracker: {
          jira: { field_labels: { Size: "sizing:" } },
          facets: { size: { store: "field", field: facetField } },
        },
        taxonomy: { types: ["feature", "bug"], sizes: ["small", "large"] },
      });
      const { code, out } = await capture(
        [
          "--check-tracker",
          "--json",
          "--taxonomy",
          sizeTax,
          "feature",
          "small",
          "area:api",
        ],
        deps,
      );
      expect(code).toBe(3);
      expect(JSON.parse(out).errors[0]).toContain(
        "keeps the size facet and is written by the adapter itself",
      );
    }

    // Type facet field
    const typeDeps = jiraDeps({
      issue_tracker: {
        jira: { field_labels: { "Work Type": "fixversion:" } },
        facets: { type: { store: "field", field: "customfield_10060" } },
      },
      taxonomy: { types: ["feature", "bug"], sizes: null },
    });
    const typeRes = await capture(
      [
        "--check-tracker",
        "--json",
        "--taxonomy",
        taxPath,
        "feature",
        "area:api",
      ],
      typeDeps,
    );
    expect(typeRes.code).toBe(3);
    expect(JSON.parse(typeRes.out).errors[0]).toContain(
      "keeps the type facet and is written by the adapter itself",
    );

    // Native issuetype field
    const nativeTypeDeps = jiraDeps({
      issue_tracker: {
        jira: { field_labels: { "Issue Type": "fixversion:" } },
        facets: { type: { store: "native" } },
      },
      taxonomy: { types: ["feature", "bug"], sizes: null },
    });
    const nativeTypeRes = await capture(
      [
        "--check-tracker",
        "--json",
        "--taxonomy",
        taxPath,
        "feature",
        "area:api",
      ],
      nativeTypeDeps,
    );
    expect(nativeTypeRes.code).toBe(3);
    expect(JSON.parse(nativeTypeRes.out).errors[0]).toContain(
      "keeps the type facet and is written by the adapter itself",
    );

    // Native priority field
    const prioDeps = jiraDeps({
      issue_tracker: {
        jira: { field_labels: { Priority: "fixversion:" } },
      },
      taxonomy: { types: ["feature", "bug"], sizes: null },
    });
    const prioRes = await capture(
      [
        "--check-tracker",
        "--json",
        "--taxonomy",
        taxPath,
        "feature",
        "area:api",
      ],
      prioDeps,
    );
    expect(prioRes.code).toBe(3);
    expect(JSON.parse(prioRes.out).errors[0]).toContain(
      "keeps the priority facet and is written by the adapter itself",
    );
  });

  test("refuses when a configured facet field is missing or ambiguous instead of treating the field as free", async () => {
    for (const [facetField, expected] of [
      ["Team", "is the name of 2 fields of the site"],
      ["Missing", "names no field of the site"],
    ] as const) {
      const deps = jiraDeps({
        issue_tracker: {
          jira: { field_labels: { customfield_10070: "fixversion:" } },
          facets: { size: { store: "field", field: facetField } },
        },
        taxonomy: { types: ["feature", "bug"], sizes: ["small", "large"] },
      });
      const { code, out } = await capture(
        [
          "--check-tracker",
          "--json",
          "--taxonomy",
          taxPath,
          "feature",
          "area:api",
        ],
        deps,
      );
      expect(code).toBe(1);
      expect(out).toContain("issue_tracker.facets.size.field");
      expect(out).toContain(expected);
    }
  });

  test("keeps the local exit 3 verdict without reading site fields when missing facets have no filing payload", async () => {
    let fieldReads = 0;
    const deps: Deps = {
      openTracker: () => ({
        listLabels: async () => {
          throw new Error("outage");
        },
        fieldLabelProblems: async () => {
          fieldReads++;
          throw new Error("outage");
        },
      }),
      readStdin: async () => "",
    };
    const { code, out } = await capture(
      [
        "--check-tracker",
        "--json",
        "--taxonomy",
        taxPath,
        "--type",
        "feature",
        "area:api",
      ],
      deps,
    );
    expect(code).toBe(3);
    expect(fieldReads).toBe(0);
    expect(JSON.parse(out).missing).toContain("priority");
  });

  test("bounds fieldLabelProblems with an abort signal and cancels shared Jira discovery when the last waiter leaves", async () => {
    let fieldSignal: AbortSignal | undefined;
    let myselfSignal: AbortSignal | undefined;
    const { t } = jira(
      routes({
        "GET myself": (call: Call) => {
          myselfSignal = call.signal;
          return new Promise((_resolve, reject) => {
            call.signal?.addEventListener("abort", () =>
              reject(new Error("aborted myself")),
            );
          });
        },
        "GET field": (call: Call) => {
          fieldSignal = call.signal;
          return new Promise((_resolve, reject) => {
            call.signal?.addEventListener("abort", () =>
              reject(new Error("aborted field")),
            );
          });
        },
      }),
      {
        issue_tracker: {
          jira: { field_labels: { "Fix versions": "fixversion:" } },
        },
      },
    );
    const deps: Deps = {
      openTracker: () => t,
      readStdin: async () => "",
      fieldCheckTimeoutMs: 40,
    };
    const { code, out } = await capture(
      ["--check-tracker", "--taxonomy", taxPath, "feature", "area:api"],
      deps,
    );
    expect(code).toBe(1);
    expect(out).toContain("the tracker's fields could not be read");
    expect(myselfSignal).toBeDefined();
    expect(myselfSignal?.aborted).toBe(true);
    expect(fieldSignal).toBeUndefined();

    // When auth succeeds and GET field stalls, aborting the last waiter cancels GET field,
    // while a second waiter keeps it alive until that waiter also leaves.
    let slowFieldSignal: AbortSignal | undefined;
    const slow = jira(
      routes({
        "GET field": (call: Call) => {
          slowFieldSignal = call.signal;
          return new Promise((_resolve, reject) => {
            call.signal?.addEventListener("abort", () =>
              reject(new Error("aborted field")),
            );
          });
        },
      }),
      {
        issue_tracker: {
          jira: { field_labels: { "Fix versions": "fixversion:" } },
        },
      },
    );
    const first = new AbortController();
    const second = new AbortController();
    const p1 = slow.t.fieldLabelProblems?.(["fixversion:"], first.signal);
    const p2 = slow.t.fieldLabelProblems?.(["fixversion:"], second.signal);
    // Let GET myself resolve and GET field start.
    const deadline = Date.now() + 2000;
    while (slowFieldSignal === undefined && Date.now() < deadline)
      await Bun.sleep(5);
    expect(slowFieldSignal).toBeDefined();
    first.abort(new Error("first left"));
    await expect(p1).rejects.toThrow();
    expect(slowFieldSignal?.aborted).toBe(false);
    second.abort(new Error("second left"));
    await expect(p2).rejects.toThrow();
    expect(slowFieldSignal?.aborted).toBe(true);
  });

  test("refuses a field-only category whose field is missing, ambiguous or of an unsupported type", async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ Missing: "fixversion:" }, "matches 0 fields"],
      [{ Team: "fixversion:" }, "matches 2 fields"],
      [{ Driver: "fixversion:" }, 'of type "user"'],
      [{ Notes: "fixversion:" }, "rich text"],
    ];
    for (const [fieldLabels, expected] of cases) {
      const deps = jiraDeps({
        issue_tracker: { jira: { field_labels: fieldLabels } },
      });
      const { code, out } = await capture(
        [
          "--check-tracker",
          "--json",
          "--taxonomy",
          taxPath,
          "feature",
          "area:api",
        ],
        deps,
      );
      expect(code).toBe(3);
      expect(JSON.parse(out).errors[0]).toContain(expected);
    }
  });

  test("reports an error for every broken field-only category in one run", async () => {
    const multiTax = writeTaxonomy(
      "multi.yaml",
      `${taxonomyText(FIELD_ONLY)}  - id: driver
    prefix: "driver:"
    field_only: true
    open: "[a-z]+"
  - id: orphan
    prefix: "orphan:"
    field_only: true
    open: "[a-z]+"
`,
    );
    const deps = jiraDeps({
      issue_tracker: {
        jira: {
          field_labels: { "Fix versions": "fixversion:", Driver: "driver:" },
        },
      },
    });
    const { code, out } = await capture(
      [
        "--check-tracker",
        "--json",
        "--taxonomy",
        multiTax,
        "feature",
        "area:api",
      ],
      deps,
    );
    expect(code).toBe(3);
    const errors = JSON.parse(out).errors as string[];
    expect(errors).toHaveLength(2);
    expect(
      errors.some((e) => e.includes("driver") && e.includes('"user"')),
    ).toBe(true);
    expect(
      errors.some((e) => e.includes("orphan") && e.includes("orphan:")),
    ).toBe(true);
  });

  test("exits 1 when reading the tracker's fields fails", async () => {
    const deps = jiraDeps(
      {
        issue_tracker: {
          jira: { field_labels: { "Fix versions": "fixversion:" } },
        },
      },
      new Error("connection refused"),
    );
    const { code, out } = await capture(
      ["--check-tracker", "--taxonomy", taxPath, "feature", "area:api"],
      deps,
    );
    expect(code).toBe(1);
    expect(out).toContain("connection refused");
  });
});
