import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  jira,
  routes,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";
import { trackerFindings } from "../../../../packages/harness/src/skills/audit/lib/tracker-fit.ts";
import { runScript, scratchRepo } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const TAXONOMY = `version: 1
types:
  - id: feature
  - id: bug
statuses:
  - id: todo
groups:
  - id: size
    labels:
      - id: small
      - id: large
categories:
  - id: area
    prefix: "area:"
    labels:
      - id: api
  - id: fixversion
    prefix: "fixversion:"
    field_only: true
    open: "[0-9][0-9.]*"
`;

const runOffline = (files: Record<string, string>) => {
  const dir = scratchRepo(files);
  dirs.push(dir);
  const run = runScript("config-fit.ts", ["--offline", "--json"], dir);
  return JSON.parse(run.out) as {
    findings: { id: string; severity: string; message: string }[];
  };
};

describe("audit offline check of field-only taxonomy categories", () => {
  test("reports a field-only category when the adapter has no field-label mapping", () => {
    const report = runOffline({
      ".config/jig.yaml": "issue_tracker:\n  adapter: github\n",
      "label-taxonomy.yaml": TAXONOMY,
    });
    const finding = report.findings.find(
      (f) => f.id === "taxonomy:field_only:fixversion",
    );
    expect(finding).toBeDefined();
    expect(finding?.message).toContain("fixversion:");
    expect(finding?.message).toContain("github");
  });

  test("reports a field-only category on Jira when field_labels maps no field to its prefix", () => {
    const report = runOffline({
      ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
`,
      "label-taxonomy.yaml": TAXONOMY,
    });
    const finding = report.findings.find(
      (f) => f.id === "taxonomy:field_only:fixversion",
    );
    expect(finding).toBeDefined();
    expect(finding?.message).toContain("issue_tracker.jira.field_labels");
    expect(finding?.message).toContain("fixversion:");
  });

  test("reports a field-only category on Jira whose mapped field keeps a facet", () => {
    const sizeReport = runOffline({
      ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      Size: "fixversion:"
  facets:
    size:
      store: field
      field: Size
`,
      "label-taxonomy.yaml": TAXONOMY,
    });
    const sizeFinding = sizeReport.findings.find(
      (f) => f.id === "taxonomy:field_only:fixversion",
    );
    expect(sizeFinding).toBeDefined();
    expect(sizeFinding?.message).toContain("size");

    const prioReport = runOffline({
      ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      Priority: "fixversion:"
`,
      "label-taxonomy.yaml": TAXONOMY,
    });
    const prioFinding = prioReport.findings.find(
      (f) => f.id === "taxonomy:field_only:fixversion",
    );
    expect(prioFinding).toBeDefined();
    expect(prioFinding?.message).toContain("priority");

    // Implicitly promoted facet via issue_tracker.types + field_labels
    const promotedReport = runOffline({
      ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  types:
    feature: ["kind:feature"]
    bug: ["kind:bug"]
  jira:
    site: https://example.atlassian.net
    field_labels:
      Kind: "kind:"
`,
      "label-taxonomy.yaml": `version: 1
types:
  - id: feature
  - id: bug
statuses:
  - id: todo
categories:
  - id: kind
    prefix: "kind:"
    field_only: true
    open: "[a-z]+"
`,
    });
    const promotedFinding = promotedReport.findings.find(
      (f) => f.id === "taxonomy:field_only:kind",
    );
    expect(promotedFinding).toBeDefined();
    expect(promotedFinding?.message).toContain("type");
  });

  test("stays silent when Jira maps the field-only prefix to a non-facet field", () => {
    const report = runOffline({
      ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      "Fix versions": "fixversion:"
`,
      "label-taxonomy.yaml": TAXONOMY,
    });
    expect(
      report.findings.filter((f) => f.id.startsWith("taxonomy:field_only:")),
    ).toEqual([]);
  });
});

describe("audit online check of field-only taxonomy categories", () => {
  test("reports a Jira field-only category whose field aliases a facet field by id", async () => {
    const dir = scratchRepo({
      "label-taxonomy.yaml": TAXONOMY,
    });
    dirs.push(dir);
    const config = {
      issue_tracker: {
        adapter: "jira",
        team: "ENG",
        jira: {
          site: "https://example.atlassian.net",
          field_labels: { "Story Points": "fixversion:" },
        },
        facets: {
          size: {
            store: "field",
            field: "customfield_10016",
            values: { small: 2, large: 5 },
          },
        },
      },
    };
    const { t } = jira(
      routes({
        "GET field": [
          {
            id: "customfield_10016",
            name: "Story Points",
            schema: { type: "number" },
          },
        ],
        "GET issue/createmeta/ENG/issuetypes": {
          issueTypes: [
            { id: "t1", name: "Task", subtask: false, hierarchyLevel: 0 },
          ],
          startAt: 0,
          maxResults: 100,
          total: 1,
        },
        "GET issue/createmeta/ENG/issuetypes/t1": {
          fields: [{ fieldId: "customfield_10016" }],
          startAt: 0,
          maxResults: 100,
          total: 1,
        },
        "GET priority/search": {
          values: [
            { id: "1", name: "Highest" },
            { id: "2", name: "High" },
            { id: "3", name: "Medium" },
            { id: "4", name: "Low" },
          ],
          startAt: 0,
          maxResults: 50,
          total: 4,
          isLast: true,
        },
      }),
      {
        issue_tracker: {
          jira: { field_labels: { "Story Points": "fixversion:" } },
          facets: {
            size: {
              store: "field",
              field: "customfield_10016",
              values: { small: 2, large: 5 },
            },
          },
        },
        taxonomy: { types: ["feature", "bug"], sizes: ["small", "large"] },
      },
    );
    const findings = await trackerFindings(t, {
      config,
      root: dir,
      tracked: ["label-taxonomy.yaml"],
    });
    const finding = findings.find(
      (f) => f.id === "derivation:taxonomy.field_only:fixversion",
    );
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("error");
    expect(finding?.message).toContain("size");
  });

  test("stays silent online for a valid non-facet field and reports a field read failure as unchecked", async () => {
    const dir = scratchRepo({ "label-taxonomy.yaml": TAXONOMY });
    dirs.push(dir);
    const config = {
      issue_tracker: {
        adapter: "jira",
        team: "ENG",
        jira: {
          site: "https://example.atlassian.net",
          field_labels: { "Fix versions": "fixversion:" },
        },
      },
    };
    const commonRoutes = {
      "GET issue/createmeta/ENG/issuetypes": {
        issueTypes: [
          { id: "t1", name: "Task", subtask: false, hierarchyLevel: 0 },
        ],
        startAt: 0,
        maxResults: 100,
        total: 1,
      },
      "GET priority/search": {
        values: [
          { id: "1", name: "Highest" },
          { id: "2", name: "High" },
          { id: "3", name: "Medium" },
          { id: "4", name: "Low" },
        ],
        startAt: 0,
        maxResults: 50,
        total: 4,
        isLast: true,
      },
    };
    const overlay = {
      issue_tracker: {
        jira: { field_labels: { "Fix versions": "fixversion:" } },
      },
      taxonomy: { types: ["feature", "bug"], sizes: ["small", "large"] },
    };
    const ok = jira(
      routes({
        ...commonRoutes,
        "GET field": [
          {
            id: "fixVersions",
            name: "Fix versions",
            schema: { type: "array", items: "version", system: "fixVersions" },
          },
        ],
      }),
      overlay,
    );
    const okFindings = await trackerFindings(ok.t, {
      config,
      root: dir,
      tracked: ["label-taxonomy.yaml"],
    });
    expect(
      okFindings.filter((f) => f.id.includes("taxonomy.field_only")),
    ).toEqual([]);

    const broken = jira(
      routes({
        ...commonRoutes,
        "GET field": new Error("site unreachable"),
      }),
      overlay,
    );
    const brokenFindings = await trackerFindings(broken.t, {
      config,
      root: dir,
      tracked: ["label-taxonomy.yaml"],
    });
    const unchecked = brokenFindings.find(
      (f) => f.id === "unchecked:taxonomy.field_only",
    );
    expect(unchecked?.severity).toBe("warning");
    expect(unchecked?.message).toContain("site unreachable");
  });
});
