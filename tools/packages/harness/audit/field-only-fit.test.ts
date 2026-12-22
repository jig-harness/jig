import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { jiraClient } from "../../../../packages/harness/src/shared/tracker/jira/client.ts";
import { jiraModel } from "../../../../packages/harness/src/shared/tracker/jira/model.ts";
import { jiraTracker } from "../../../../packages/harness/src/shared/tracker/jira/tracker.ts";
import type { JiraTransport } from "../../../../packages/harness/src/shared/tracker/jira/transport.ts";
import { configFit } from "../../../../packages/harness/src/skills/audit/config-fit.ts";
import {
  facetsOf,
  requireTeamKey,
  type TrackerConfig,
} from "../../../../plugin/shared/tracker/config.ts";
import { requireSite } from "../../../../plugin/shared/tracker/jira/settings.ts";
import {
  type Answer,
  routes,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";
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

const fakeTransport = (answer: Answer): JiraTransport => {
  let n = 0;
  return async (request, signal) => {
    const out = answer(
      {
        route: `${request.method} ${request.path}`,
        method: request.method,
        path: request.path,
        query: request.query ?? {},
        body: (request.body ?? {}) as Record<string, unknown>,
        ...(signal === undefined ? {} : { signal }),
      },
      n++,
    );
    if (out instanceof Error) throw out;
    return out ?? null;
  };
};

const COMMON_JIRA_ROUTES: Record<string, unknown> = {
  "GET project/ENG": { key: "ENG" },
  "GET issue/createmeta/ENG/issuetypes": {
    issueTypes: [{ id: "t1", name: "Task", subtask: false, hierarchyLevel: 0 }],
    startAt: 0,
    maxResults: 100,
    total: 1,
  },
  "GET issue/createmeta/ENG/issuetypes/t1": {
    fields: [
      { fieldId: "customfield_10016" },
      { fieldId: "customfield_10050" },
    ],
    startAt: 0,
    maxResults: 100,
    total: 2,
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
  "POST search/approximate-count": { count: 0 },
};

/** Run online `configFit` against a real `jiraTracker` wired to fake Jira routes. */
const runOnlineJira = async (
  files: Record<string, string>,
  jiraRoutes: Record<string, unknown>,
  env?: NodeJS.ProcessEnv,
) => {
  const dir = scratchRepo(files);
  dirs.push(dir);
  const transport = fakeTransport(
    routes({ ...COMMON_JIRA_ROUTES, ...jiraRoutes }),
  );
  return await configFit({
    root: dir,
    file: join(dir, ".config/jig.yaml"),
    offline: false,
    recordPath: join(dir, ".config/audit-record.yaml"),
    env: { JIG_USER_LAYER: "off", ...env },
    openTracker: (config: TrackerConfig, root = dir) =>
      jiraTracker(
        jiraClient({
          project: requireTeamKey(config),
          site: requireSite(config.jira),
          model: jiraModel(config.states, config.jira),
          settings: config.jira,
          transport,
          facets: facetsOf(config, root),
        }),
      ),
  });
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

  test("reports a field-only category on Jira whose mapped field provably keeps a facet", () => {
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
    expect(sizeFinding?.message).toContain("keeps the size facet");

    // Exact native Jira field id `priority`
    const prioReport = runOffline({
      ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      priority: "fixversion:"
`,
      "label-taxonomy.yaml": TAXONOMY,
    });
    const prioFinding = prioReport.findings.find(
      (f) => f.id === "taxonomy:field_only:fixversion",
    );
    expect(prioFinding).toBeDefined();
    expect(prioFinding?.message).toContain("keeps the priority facet");

    // Exact native Jira field id `issuetype` when type store is native
    const nativeTypeReport = runOffline({
      ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      issuetype: "fixversion:"
  facets:
    type:
      store: native
`,
      "label-taxonomy.yaml": TAXONOMY,
    });
    const nativeTypeFinding = nativeTypeReport.findings.find(
      (f) => f.id === "taxonomy:field_only:fixversion",
    );
    expect(nativeTypeFinding).toBeDefined();
    expect(nativeTypeFinding?.message).toContain("keeps the type facet");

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
    expect(promotedFinding?.message).toContain("keeps the type facet");
  });

  test("leaves case-only and display-name facet matches for live verification offline", () => {
    const caseDiff = runOffline({
      ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      CUSTOMFIELD_10050: "fixversion:"
  facets:
    size:
      store: field
      field: customfield_10050
`,
      "label-taxonomy.yaml": TAXONOMY,
    });
    expect(
      caseDiff.findings.filter((f) => f.id.startsWith("taxonomy:field_only:")),
    ).toEqual([]);

    const displayNamePrio = runOffline({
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
    expect(
      displayNamePrio.findings.filter((f) =>
        f.id.startsWith("taxonomy:field_only:"),
      ),
    ).toEqual([]);
  });

  test("uses the filing taxonomy path (not discovered nested taxonomies)", () => {
    // Nested taxonomy without issue_tracker.taxonomy is NOT read by filing.
    const nestedOnly = runOffline({
      ".config/jig.yaml": "issue_tracker:\n  adapter: github\n",
      "docs/label-taxonomy.yaml": TAXONOMY,
    });
    expect(
      nestedOnly.findings.filter((f) =>
        f.id.startsWith("taxonomy:field_only:"),
      ),
    ).toEqual([]);

    // Broken root taxonomy IS still reported even when a second tracked taxonomy exists.
    const rootPlusNested = runOffline({
      ".config/jig.yaml": "issue_tracker:\n  adapter: github\n",
      "label-taxonomy.yaml": TAXONOMY,
      "docs/label-taxonomy.yaml": TAXONOMY,
    });
    const finding = rootPlusNested.findings.find(
      (f) => f.id === "taxonomy:field_only:fixversion",
    );
    expect(finding).toBeDefined();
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

describe("audit online config-fit check of field-only taxonomy categories", () => {
  test("reports a Jira field-only category whose field aliases a facet field by id", async () => {
    const report = await runOnlineJira(
      {
        ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      "Story Points": "fixversion:"
  facets:
    size:
      store: field
      field: customfield_10016
      values: { small: 2, large: 5 }
`,
        "label-taxonomy.yaml": TAXONOMY,
      },
      {
        "GET field": [
          {
            id: "customfield_10016",
            name: "Story Points",
            schema: { type: "number" },
          },
        ],
      },
    );
    const finding = report.findings.find(
      (f) => f.id === "derivation:taxonomy.field_only:fixversion",
    );
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("error");
    expect(finding?.message).toContain(
      "keeps the size facet and is written by the adapter itself",
    );
  });

  test("preserves the reach error while still reporting category-specific findings when field metadata fails validation", async () => {
    const multiTaxonomy = `${TAXONOMY}  - id: driver
    prefix: "driver:"
    field_only: true
    open: "[a-z]+"
`;
    const report = await runOnlineJira(
      {
        ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      "Story Points": "fixversion:"
      Driver: "driver:"
  facets:
    size:
      store: field
      field: customfield_10016
      values: { small: 2, large: 5 }
`,
        "label-taxonomy.yaml": multiTaxonomy,
      },
      {
        "GET field": [
          {
            id: "customfield_10016",
            name: "Story Points",
            schema: { type: "number" },
          },
          {
            id: "customfield_10080",
            name: "Driver",
            schema: { type: "user" },
          },
        ],
      },
    );
    const reach = report.findings.find(
      (f) => f.id === "derivation:issue_tracker",
    );
    expect(reach).toBeDefined();
    expect(reach?.message).toContain("Driver");
    const driver = report.findings.find(
      (f) => f.id === "derivation:taxonomy.field_only:driver",
    );
    expect(driver).toBeDefined();
    expect(driver?.severity).toBe("error");
    expect(driver?.message).toContain('of type "user"');
    const alias = report.findings.find(
      (f) => f.id === "derivation:taxonomy.field_only:fixversion",
    );
    expect(alias).toBeDefined();
    expect(alias?.severity).toBe("error");
    expect(alias?.message).toContain("keeps the size facet");
  });

  test("reports a failed metadata read through online config-fit", async () => {
    const report = await runOnlineJira(
      {
        ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      "Fix versions": "fixversion:"
`,
        "label-taxonomy.yaml": TAXONOMY,
      },
      {
        "GET field": new Error("site unreachable"),
      },
    );
    const reach = report.findings.find(
      (f) => f.id === "derivation:issue_tracker",
    );
    expect(reach).toBeDefined();
    expect(reach?.severity).toBe("error");
    expect(reach?.message).toContain("site unreachable");
  });

  test("does not suppress a live category when a local layer breaks a mapping committed config kept valid", async () => {
    const report = await runOnlineJira(
      {
        ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      "Fix versions": "fixversion:"
`,
        "label-taxonomy.yaml": TAXONOMY,
      },
      {
        "GET field": [
          {
            id: "fixVersions",
            name: "Fix versions",
            schema: { type: "array", items: "version", system: "fixVersions" },
          },
        ],
      },
      {
        JIG__ISSUE_TRACKER__JIRA__FIELD_LABELS: '{"Fix versions":"ver:"}',
      },
    );
    expect(
      report.findings.find((f) => f.id === "taxonomy:field_only:fixversion"),
    ).toBeUndefined();
    const live = report.findings.find(
      (f) => f.id === "derivation:taxonomy.field_only:fixversion",
    );
    expect(live).toBeDefined();
    expect(live?.severity).toBe("error");
    expect(live?.message).toContain("fixversion:");
  });

  test("allows a case-only offline non-match when live Jira fields prove two distinct fields", async () => {
    const report = await runOnlineJira(
      {
        ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      CUSTOMFIELD_10050: "fixversion:"
  facets:
    size:
      store: field
      field: customfield_10050
      values: { small: S, large: L }
`,
        "label-taxonomy.yaml": TAXONOMY,
      },
      {
        "GET field": [
          {
            id: "customfield_10050",
            name: "Size",
            schema: { type: "option" },
          },
          {
            id: "customfield_99999",
            name: "CUSTOMFIELD_10050",
            schema: { type: "string" },
          },
        ],
      },
    );
    expect(report.findings.filter((f) => f.id.includes("field_only"))).toEqual(
      [],
    );
  });

  test("stays silent online for a valid non-facet field and reports unresolved facet ownership as unchecked", async () => {
    const ok = await runOnlineJira(
      {
        ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      "Fix versions": "fixversion:"
`,
        "label-taxonomy.yaml": TAXONOMY,
      },
      {
        "GET field": [
          {
            id: "fixVersions",
            name: "Fix versions",
            schema: { type: "array", items: "version", system: "fixVersions" },
          },
        ],
      },
    );
    expect(ok.findings.filter((f) => f.id.includes("field_only"))).toEqual([]);

    const ambiguousFacet = await runOnlineJira(
      {
        ".config/jig.yaml": `issue_tracker:
  adapter: jira
  team: ENG
  jira:
    site: https://example.atlassian.net
    field_labels:
      customfield_10070: "fixversion:"
  facets:
    size:
      store: field
      field: Team
`,
        "label-taxonomy.yaml": TAXONOMY,
      },
      {
        "GET field": [
          { id: "customfield_10070", name: "Team", schema: { type: "option" } },
          { id: "customfield_10071", name: "Team", schema: { type: "option" } },
        ],
      },
    );
    const unchecked = ambiguousFacet.findings.find(
      (f) => f.id === "unchecked:taxonomy.field_only",
    );
    expect(unchecked).toBeDefined();
    expect(unchecked?.severity).toBe("warning");
    expect(unchecked?.message).toContain("issue_tracker.facets.size.field");
  });
});
