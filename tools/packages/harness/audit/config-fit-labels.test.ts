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
  });
});

describe("agent routing labels against the label taxonomy", () => {
  const taxonomy = `version: 1
types:
  - id: feature
statuses:
  - id: todo
categories:
  - id: agent
    prefix: "agent:"
    labels:
      - id: backend
      - id: frontend
      - id: devops
`;
  const matchingConfig = `do_item:
  agents:
    catalog:
      backend: Backend Agent
      frontend: Frontend Agent
    labels:
      agent:backend: Backend Agent
      agent:frontend: Frontend Agent
`;
  const agentIds = (files: Record<string, string>) =>
    ids(fit(files).report).filter((id) => id.startsWith("taxonomy:do_item"));

  test("a configuration matching the taxonomy reports nothing", () => {
    expect(
      agentIds({
        ".config/jig.yaml": `${matchingConfig}      agent:devops: DevOps Agent\n`,
        "label-taxonomy.yaml": taxonomy,
      }),
    ).toEqual([]);
  });

  test("a taxonomy agent label with no routing entry is reported, naming the missing side", () => {
    const report = fit({
      ".config/jig.yaml": matchingConfig,
      "label-taxonomy.yaml": taxonomy,
    }).report;
    const message =
      report.findings.find((f) => f.id === "taxonomy:do_item.agents.labels")
        ?.message ?? "";
    expect(message).toContain(
      "missing from do_item.agents.labels: agent:devops",
    );
    expect(message).toContain("label-taxonomy.yaml");
  });

  test("a routing entry naming a label the taxonomy lacks is reported, naming both sides", () => {
    const report = fit({
      ".config/jig.yaml": `${matchingConfig}      agent:docs: Documentation Agent\n`,
      "label-taxonomy.yaml": taxonomy,
    }).report;
    const message =
      report.findings.find((f) => f.id === "taxonomy:do_item.agents.labels")
        ?.message ?? "";
    expect(message).toContain("not in label-taxonomy.yaml: agent:docs");
    expect(message).toContain(
      "missing from do_item.agents.labels: agent:devops",
    );
  });

  test("a catalog agent whose label the taxonomy lacks is reported", () => {
    const report = fit({
      ".config/jig.yaml": `do_item:
  agents:
    catalog:
      docs: Documentation Agent
    labels:
      agent:backend: Backend Agent
      agent:frontend: Frontend Agent
      agent:devops: DevOps Agent
`,
      "label-taxonomy.yaml": taxonomy,
    }).report;
    const message =
      report.findings.find((f) => f.id === "taxonomy:do_item.agents.catalog")
        ?.message ?? "";
    expect(message).toContain("docs");
    expect(message).toContain("agent:docs");
    expect(message).toContain("label-taxonomy.yaml");
  });

  test("an open agent category accepts a matching configured label", () => {
    const openTaxonomy = `version: 1
types:
  - id: feature
statuses:
  - id: todo
categories:
  - id: agent
    prefix: "agent:"
    open: "[a-z]+"
    labels:
      - id: backend
`;
    const report = fit({
      ".config/jig.yaml": `do_item:
  agents:
    labels:
      agent:backend: Backend Agent
      agent:custom: Custom Agent
`,
      "label-taxonomy.yaml": openTaxonomy,
    }).report;
    expect(
      report.findings.filter((f) => f.id.startsWith("taxonomy:do_item")),
    ).toEqual([]);
  });
});
