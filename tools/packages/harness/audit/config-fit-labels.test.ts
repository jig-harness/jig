import { afterAll, describe, expect, test } from "bun:test";
import { cleanupRepos, fit, ids, type Report } from "./config-fit-harness.ts";

afterAll(cleanupRepos);

describe("the configuration file", () => {
  describe("labels against the label taxonomy", () => {
    const taxonomy = `version: 1
types:
  - id: feature
  - id: bug
statuses:
  - id: todo
flags:
  - id: epic
    scope: container
  - id: hitl
    scope: shipping-item
`;
    const labels = `issue_tracker:
  labels:
    epic: epic
    hitl: hitl
    manual_ops: ops-step
    bug: [bug, "type:bug", defect]
    extractable_tails: ["hitl:legal"]
review:
  taxonomy:
    types: [feature, chore]
`;
    const taxonomyIds = (r: Report) =>
      ids(r).filter((id) => /taxonomy/.test(id));

    test("no taxonomy, or one only under templates, checks nothing", () => {
      const { report } = fit({
        ".config/jig.yaml": labels,
        "templates/label-taxonomy.yaml": taxonomy,
      });
      expect(taxonomyIds(report)).toEqual([]);
    });

    test("a configured label the taxonomy lacks, and a differing type copy, warn", () => {
      const { report } = fit({
        ".config/jig.yaml": labels,
        "docs/label-taxonomy.yaml": taxonomy,
      });
      // epic, hitl, the facet hitl:legal and the group-prefixed type:bug are
      // defined; the defaulted followup label is not the repository's choice
      // and is not checked.
      expect(taxonomyIds(report).sort()).toEqual([
        "taxonomy:issue_tracker.labels.bug",
        "taxonomy:issue_tracker.labels.manual_ops",
        "taxonomy:review.taxonomy.types",
      ]);
      const message = (id: string) =>
        report.findings.find((f) => f.id === id)?.message ?? "";
      expect(message("taxonomy:issue_tracker.labels.bug")).toContain(
        "defect, which docs/label-taxonomy.yaml",
      );
      const types = message("taxonomy:review.taxonomy.types");
      expect(types).toContain("not in docs/label-taxonomy.yaml: chore");
      expect(types).toContain("missing from the configuration: bug");
    });

    test("two taxonomies, or one that cannot be parsed, leave the labels unchecked", () => {
      const two = fit({
        ".config/jig.yaml": labels,
        "label-taxonomy.yaml": taxonomy,
        "docs/label-taxonomy.yml": taxonomy,
      }).report;
      expect(two.findings.filter((f) => /taxonomy/.test(f.id))).toEqual([
        expect.objectContaining({
          id: "unchecked:label-taxonomy",
          severity: "info",
        }),
      ]);
      const broken = fit({
        ".config/jig.yaml": labels,
        "label-taxonomy.yaml": "types: [unclosed\n",
      }).report;
      expect(broken.findings.filter((f) => /taxonomy/.test(f.id))).toEqual([
        expect.objectContaining({
          id: "unchecked:label-taxonomy",
          severity: "warning",
        }),
      ]);
      for (const malformed of [
        "types: feature\nstatuses:\n  - id: todo\n",
        "types:\n  - id: [feature, bug]\n",
        "types:\n  - id: feature\nflags: false\n",
        "types:\n  - id: 1\n",
        "types:\n  - id: feature\nflags:\n  - id: true\n",
      ]) {
        const report = fit({
          ".config/jig.yaml": labels,
          "label-taxonomy.yaml": malformed,
        }).report;
        expect(report.findings.filter((f) => /taxonomy/.test(f.id))).toEqual([
          expect.objectContaining({ id: "unchecked:label-taxonomy" }),
        ]);
      }
    });

    test("an id is trimmed, as the taxonomy lint reads it", () => {
      const { report } = fit({
        ".config/jig.yaml":
          "issue_tracker:\n  labels:\n    bug: bug\nreview:\n  taxonomy:\n    types: [feature, bug]\n",
        "label-taxonomy.yaml": 'types:\n  - id: feature\n  - id: " bug "\n',
      });
      expect(taxonomyIds(report)).toEqual([]);
    });

    test("issue_tracker.taxonomy names the file checked, and group and category labels count as defined", () => {
      const grouped = `${taxonomy}groups:
  - id: size
    labels: [{id: small}, {id: medium}]
categories:
  - id: stakeholder
    prefix: "hitl:"
    labels: [{id: legal}]
  - id: pattern
    prefix: "pattern:"
    open: "^[a-z-]+$"
`;
      const config = `issue_tracker:
  taxonomy: docs/labels.yaml
  labels:
    epic: epic
    hitl: hitl
    bug: [bug]
    batch_sizes: [small, tiny]
    extractable_tails: ["hitl:legal", "pattern:flaky"]
`;
      const { report } = fit({
        ".config/jig.yaml": config,
        "docs/labels.yaml": grouped,
        "label-taxonomy.yaml": "types: [unclosed\n",
      });
      expect(taxonomyIds(report)).toEqual([
        "taxonomy:issue_tracker.labels.batch_sizes",
      ]);
      expect(
        report.findings.find(
          (f) => f.id === "taxonomy:issue_tracker.labels.batch_sizes",
        )?.message,
      ).toContain("names tiny, which docs/labels.yaml does not define");
    });

    test("batch_sizes must name group labels: a type or a category label is not a size", () => {
      const grouped = `${taxonomy}groups:
  - id: size
    labels: [{id: small}]
categories:
  - id: stakeholder
    prefix: "hitl:"
    labels: [{id: legal}]
`;
      const { report } = fit({
        ".config/jig.yaml": `issue_tracker:
  labels:
    batch_sizes: [small, bug, "hitl:legal"]
`,
        "label-taxonomy.yaml": grouped,
      });
      const finding = report.findings.find(
        (f) => f.id === "taxonomy:issue_tracker.labels.batch_sizes",
      );
      expect(finding?.message).toContain(
        "names bug, hitl:legal, which label-taxonomy.yaml does not define as a group label",
      );
    });

    test("a category-prefixed label counts only as a closed category's exact label or an open category's matching slug", () => {
      const categorised = `${taxonomy}categories:
  - id: stakeholder
    prefix: "hitl:"
    labels: [{id: legal}]
  - id: pattern
    prefix: "pattern:"
    open: "[a-z]+"
`;
      const tails = (list: string) =>
        `issue_tracker:\n  labels:\n    extractable_tails: ${list}\n`;
      const unknownTails = (list: string) => {
        const { report } = fit({
          ".config/jig.yaml": tails(list),
          "label-taxonomy.yaml": categorised,
        });
        return (
          report.findings.find(
            (f) => f.id === "taxonomy:issue_tracker.labels.extractable_tails",
          )?.message ?? ""
        );
      };
      expect(unknownTails('["hitl:legal", "pattern:flaky"]')).toBe("");
      // A closed category takes its own labels only, even where the slug is
      // a label elsewhere; an open pattern matches the whole slug.
      const message = unknownTails(
        '["hitl:finance", "hitl:bug", "pattern:Foo bar", "pattern:flaky2"]',
      );
      expect(message).toContain(
        "names hitl:finance, hitl:bug, pattern:Foo bar, pattern:flaky2, which",
      );
    });

    test("an open category's bare prefix is not a label, even where its pattern matches an empty slug", () => {
      const { report } = fit({
        ".config/jig.yaml":
          'issue_tracker:\n  labels:\n    extractable_tails: ["pattern:"]\n',
        "label-taxonomy.yaml": `${taxonomy}categories:
  - id: pattern
    prefix: "pattern:"
    open: ".*"
`,
      });
      expect(
        report.findings.find(
          (f) => f.id === "taxonomy:issue_tracker.labels.extractable_tails",
        )?.message,
      ).toContain("names pattern:, which");
    });

    test("a configured taxonomy that does not exist is the schema's path finding alone", () => {
      const { report } = fit({
        ".config/jig.yaml": "issue_tracker:\n  taxonomy: docs/absent.yaml\n",
        "label-taxonomy.yaml": taxonomy,
      });
      expect(taxonomyIds(report)).toEqual([
        "derivation:issue_tracker.taxonomy",
      ]);
    });

    test("the older review.taxonomy label fields are checked too", () => {
      const { report } = fit({
        ".config/jig.yaml":
          "review:\n  taxonomy:\n    epic_label: initiative\n    provenance_label: epic\n",
        "label-taxonomy.yaml": taxonomy,
      });
      expect(ids(report).filter((id) => id.startsWith("taxonomy:"))).toEqual([
        "taxonomy:review.taxonomy.epic_label",
      ]);
    });

    test("undeclared prefixes and empty flag facets warn in role labels", () => {
      const { code, report } = fit({
        ".config/jig.yaml":
          'issue_tracker:\n  labels:\n    bug: ["bogus:bug", "hitl:", "unknown"]\n',
        "label-taxonomy.yaml": taxonomy,
      });
      expect(code).toBe(0);
      expect(report.findings.filter((f) => /taxonomy/.test(f.id))).toEqual([
        {
          id: "taxonomy:issue_tracker.labels.bug",
          severity: "warning",
          message:
            "issue_tracker.labels.bug names bogus:bug, hitl:, unknown, which label-taxonomy.yaml does not define as a label",
        },
      ]);
    });

    test("qualified role labels reject undeclared prefixes, double colons, spaces, case mismatches, and cross-family pairs", () => {
      const grouped = `${taxonomy}groups:
  - id: size
    labels: [{id: small}, {id: medium}]
categories:
  - id: area
    prefix: "area:"
    labels: [{id: audit}]
`;
      // 1. Valid qualified forms in a taxonomy without categories stay accepted.
      const validNoCategories = fit({
        ".config/jig.yaml": `issue_tracker:
  labels:
    epic: epic
    hitl: hitl
    bug: [bug, "type:bug"]
    extractable_tails: [hitl, "hitl:legal"]
`,
        "label-taxonomy.yaml": taxonomy,
      });
      expect(validNoCategories.code).toBe(0);
      expect(taxonomyIds(validNoCategories.report)).toEqual([]);

      // 2. Two colons in qualified role labels warn.
      const twoColons = fit({
        ".config/jig.yaml": `issue_tracker:
  labels:
    bug: ["type:type:bug", "bogus:type:bug", "size:size:small", "hitl:legal:eu", "hitl::", "bogus:area:audit"]
`,
        "label-taxonomy.yaml": grouped,
      });
      expect(twoColons.code).toBe(0);
      expect(
        twoColons.report.findings.find(
          (f) => f.id === "taxonomy:issue_tracker.labels.bug",
        )?.message,
      ).toBe(
        "issue_tracker.labels.bug names type:type:bug, bogus:type:bug, size:size:small, hitl:legal:eu, hitl::, bogus:area:audit, which label-taxonomy.yaml does not define as a label",
      );

      // 3. Spaces in prefix or around facet warn.
      const spaces = fit({
        ".config/jig.yaml": `issue_tracker:
  labels:
    bug: ["hitl: ", "hitl: legal", "hitl:legal ", "type: bug", " type:bug", "bogus :bug"]
`,
        "label-taxonomy.yaml": taxonomy,
      });
      expect(spaces.code).toBe(0);
      expect(
        spaces.report.findings.find(
          (f) => f.id === "taxonomy:issue_tracker.labels.bug",
        )?.message,
      ).toBe(
        "issue_tracker.labels.bug names hitl: , hitl: legal, hitl:legal , type: bug,  type:bug, bogus :bug, which label-taxonomy.yaml does not define as a label",
      );

      // 4. Different case in prefix or value warns.
      const wrongCase = fit({
        ".config/jig.yaml": `issue_tracker:
  labels:
    bug: ["Type:bug", "HITL:legal", "Size:small", "size:Medium"]
    extractable_tails: ["type:Bug"]
`,
        "label-taxonomy.yaml": grouped,
      });
      expect(wrongCase.code).toBe(0);
      expect(
        wrongCase.report.findings
          .filter((f) => f.id.startsWith("taxonomy:"))
          .map((f) => [f.id, f.message]),
      ).toEqual([
        [
          "taxonomy:issue_tracker.labels.bug",
          "issue_tracker.labels.bug names Type:bug, HITL:legal, Size:small, size:Medium, which label-taxonomy.yaml does not define as a label",
        ],
        [
          "taxonomy:issue_tracker.labels.extractable_tails",
          "issue_tracker.labels.extractable_tails names type:Bug, which label-taxonomy.yaml does not define as a label",
        ],
      ]);

      // 5. Cross-family pairs warn while valid group-prefixed labels pass; issue_tracker.types and legacy fields share the same rule.
      const crossFamily = fit({
        ".config/jig.yaml": `issue_tracker:
  labels:
    bug: ["type:bug", "size:small", "type:epic", "type:small", "size:bug", "bogus:small"]
  types:
    feature: ["type:feature", "bogus:feature", "hitl:"]
review:
  taxonomy:
    epic_label: "bogus:epic"
`,
        "label-taxonomy.yaml": grouped,
      });
      expect(crossFamily.code).toBe(0);
      expect(
        crossFamily.report.findings
          .filter((f) => f.id.startsWith("taxonomy:"))
          .map((f) => [f.id, f.message]),
      ).toEqual([
        [
          "taxonomy:review.taxonomy.epic_label",
          "review.taxonomy.epic_label names bogus:epic, which label-taxonomy.yaml does not define as a label",
        ],
        [
          "taxonomy:issue_tracker.labels.bug",
          "issue_tracker.labels.bug names type:epic, type:small, size:bug, bogus:small, which label-taxonomy.yaml does not define as a label",
        ],
        [
          "taxonomy:issue_tracker.types.feature",
          "issue_tracker.types.feature names bogus:feature, hitl:, which label-taxonomy.yaml does not define as a label",
        ],
      ]);
    });
  });
});

describe("agent routing labels against the label taxonomy", () => {
  const base = `version: 1
types:
  - id: feature
statuses:
  - id: todo
`;
  const agentFamily = `  - id: agent
    prefix: "agent:"
    labels:
      - id: backend
      - id: frontend
      - id: devops
`;
  const areaFamily = `  - id: area
    prefix: "area:"
    labels:
      - id: web
`;
  const taxonomy = `${base}categories:\n${agentFamily}${areaFamily}`;
  const agents = (fields: Record<string, Record<string, string>>) =>
    JSON.stringify({ do_item: { agents: fields } });
  /** The message of each finding about `do_item`, by id. */
  const findings = (config: string, labels = taxonomy) =>
    Object.fromEntries(
      fit({ ".config/jig.yaml": config, "label-taxonomy.yaml": labels })
        .report.findings.filter((f) => f.id.startsWith("taxonomy:do_item"))
        .map((f) => [f.id, f.message]),
    );
  const differs = (sides: string) => ({
    "taxonomy:do_item.agents.labels": `do_item.agents.labels differs from the labels in label-taxonomy.yaml (${sides})`,
  });
  const allRouted = {
    "agent:backend": "backend-dev",
    "agent:frontend": "frontend-dev",
    "agent:devops": "ops",
  };

  test("routing every agent label reports nothing", () => {
    expect(findings(agents({ labels: allRouted }))).toEqual({});
  });

  test("labels compare as routing does, ignoring case and surrounding space", () => {
    const labels = {
      "Agent:Backend": "backend-dev",
      " agent:frontend ": "frontend-dev",
      "AGENT:DEVOPS": "ops",
      "Area:Web": "frontend-dev",
      Feature: "backend-dev",
    };
    expect(findings(agents({ labels }))).toEqual({});
  });

  test("any label the taxonomy defines may route, with or without an agent family", () => {
    const labels = { feature: "backend-dev", "area:web": "frontend-dev" };
    expect(findings(agents({ labels }))).toEqual({});
    expect(
      findings(agents({ labels }), `${base}categories:\n${areaFamily}`),
    ).toEqual({});
  });

  test("a routing label the taxonomy lacks is reported, with or without an agent family", () => {
    const labels = { ...allRouted, "agent:docs": "writer", frontend: "web" };
    expect(findings(agents({ labels }))).toEqual(
      differs("not in label-taxonomy.yaml: agent:docs, frontend"),
    );
    expect(findings(agents({ labels: { frontend: "web" } }), base)).toEqual(
      differs("not in label-taxonomy.yaml: frontend"),
    );
  });

  test("an undeclared prefix before a known label is reported, with or without an agent family", () => {
    expect(
      findings(agents({ labels: { "agent:feature": "backend-dev" } }), base),
    ).toEqual(differs("not in label-taxonomy.yaml: agent:feature"));
    expect(
      findings(
        agents({ labels: { ...allRouted, "bogus:feature": "backend-dev" } }),
      ),
    ).toEqual(differs("not in label-taxonomy.yaml: bogus:feature"));
    const withFlag = `${base}flags:
  - id: hitl
    scope: shipping-item
`;
    expect(
      findings(
        agents({ labels: { hitl: "triage", "hitl:bogus": "legal" } }),
        withFlag,
      ),
    ).toEqual(differs("not in label-taxonomy.yaml: hitl:bogus"));
  });

  test("an unrouted agent label is reported where others of its family are routed", () => {
    const labels = { "agent:backend": "backend-dev", "agent:docs": "writer" };
    expect(findings(agents({ labels }))).toEqual(
      differs(
        "not in label-taxonomy.yaml: agent:docs; agent labels missing from do_item.agents.labels: agent:frontend, agent:devops",
      ),
    );
  });

  test("an agent label mapped to a change area is routed", () => {
    const labels = {
      "agent:backend": "backend-dev",
      "agent:frontend": "frontend-dev",
    };
    expect(
      findings(
        agents({ labels, codearea_areas: { "Agent:DevOps": "platform" } }),
      ),
    ).toEqual({});
  });

  test("a repository that routes by no agent label reports nothing", () => {
    expect(findings("do_item: {}\n")).toEqual({});
    expect(findings(agents({ codearea_areas: { "area:web": "web" } }))).toEqual(
      {},
    );
  });

  test("catalog keys are change-area agent names, not labels", () => {
    const catalog = { api: "backend-dev", "agent:api": "backend-dev" };
    expect(findings(agents({ catalog }))).toEqual({});
  });

  test("an open agent category accepts only a label its pattern matches", () => {
    const open = `${base}categories:
  - id: agent
    prefix: "agent:"
    open: "[a-z]+"
`;
    const labels = { "agent:custom": "custom", "agent:v2": "custom" };
    expect(findings(agents({ labels }), open)).toEqual(
      differs("not in label-taxonomy.yaml: agent:v2"),
    );
  });

  test("an exact declaration passes even when folding the prefix differs from folding the label", () => {
    const sigma = `version: 1
types:
  - id: chore
  - id: feature
statuses:
  - id: todo
categories:
  - id: route
    prefix: "xΣ"
    open: "[a-z]+:[a-z]+"
`;
    expect(
      findings(agents({ labels: { "xΣa:feature": "reviewer" } }), sigma),
    ).toEqual({});
    expect(
      findings(agents({ labels: { "xΣa:123": "reviewer" } }), sigma),
    ).toEqual(differs("not in label-taxonomy.yaml: xΣa:123"));
  });
});
