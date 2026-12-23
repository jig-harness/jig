/**
 * Level comparison across plugin versions: a criterion Jig added after the
 * prior audit's plugin version (`since:`) must not report a module's level as
 * having moved down. Both sides of the comparison are measured over the
 * prior audit's criterion set, with the level under today's catalog carried
 * and shown separately when it differs.
 */
import { describe, expect, test } from "bun:test";
import {
  type Module,
  parseModule,
} from "../../../../packages/harness/src/skills/audit/lib/criteria.ts";
import {
  type AuditRecord,
  compare,
  parseRecord,
  renderComparison,
} from "../../../../packages/harness/src/skills/audit/lib/record.ts";
import { parseSchema } from "../../../../packages/harness/src/skills/audit/lib/schema.ts";
import { renderReportHtml } from "../../../../packages/harness/src/skills/audit/report/html.ts";
import { renderReportMarkdown } from "../../../../packages/harness/src/skills/audit/report/markdown.ts";
import {
  levelChanges,
  sinceLast,
} from "../../../../packages/harness/src/skills/audit/report/model.ts";
import { priorRecord, reportInput } from "./report-fixtures.ts";

const schema = parseSchema({
  version: 1,
  strict: [],
  refused: {},
  fields: {},
});

const moduleWithAdded: Module = parseModule(
  `module: M1
name: gates
purpose: P.
criteria:
  - { id: existing, level: lite, requires: mechanical, statement: E., observe: [e] }
  - { id: added, level: lite, requires: mechanical, statement: A., observe: [a], since: 0.14.0 }
  - { id: std, level: standard, requires: mechanical, statement: S., observe: [s] }
`,
  "M1.yaml",
);

function makeRecord(
  criteria: Record<string, string>,
  version = "0.13.0",
): AuditRecord {
  const lines = Object.entries(criteria).map(
    ([k, s]) => `  ${k}: { score: ${s}, evidence: "path/${k}" }`,
  );
  return parseRecord(
    `version: 1\nplugin_version: ${version}\ndate: 2026-01-02\ncommit: abc\ncriteria:\n${lines.join("\n")}\n`,
    "record.yaml",
  );
}

describe("level comparison with criteria added since the prior audit", () => {
  test("a newly added unmet criterion reports no level regression", () => {
    const prior = makeRecord(
      { "M1/existing": "mechanical", "M1/std": "absent" },
      "0.13.0",
    );
    const current = makeRecord(
      { "M1/existing": "mechanical", "M1/added": "absent", "M1/std": "absent" },
      "0.14.0",
    );
    const result = compare(
      prior,
      current,
      [moduleWithAdded],
      schema,
      "2026-10-12",
    );
    expect(result.criteria.find((c) => c.key === "M1/added")?.change).toBe(
      "added-by-jig",
    );
    expect(result.levels).toEqual([
      {
        module: "M1 gates",
        prior: "lite",
        current: "lite",
        currentCatalog: "none",
      },
    ]);
    expect(levelChanges(result, [moduleWithAdded])).toEqual([]);
    const md = renderComparison(result, prior, current);
    expect(md).toContain(
      "| Module | Prior | Now (prior criteria) | Now (today's criteria) |",
    );
    expect(md).toContain("| M1 gates | lite | lite | none |");
  });

  test("a genuine regression on a criterion from the prior version still reports moved down", () => {
    const prior = makeRecord(
      { "M1/existing": "mechanical", "M1/std": "absent" },
      "0.13.0",
    );
    const current = makeRecord(
      { "M1/existing": "absent", "M1/added": "absent", "M1/std": "absent" },
      "0.14.0",
    );
    const result = compare(
      prior,
      current,
      [moduleWithAdded],
      schema,
      "2026-10-12",
    );
    expect(result.levels).toEqual([
      {
        module: "M1 gates",
        prior: "lite",
        current: "none",
        currentCatalog: "none",
      },
    ]);
    expect(levelChanges(result, [moduleWithAdded])).toEqual([
      {
        id: "M1",
        module: "M1 Gates",
        prior: "Lite",
        current: "none",
        currentCatalog: "none",
        differsToday: false,
        move: "down",
      },
    ]);
    const md = renderComparison(result, prior, current);
    expect(md).toContain("| Module | Prior | Now |");
    expect(md).toContain("| M1 gates | lite | none |");
  });

  test("an improvement on prior criteria shows today's level separately when an added criterion holds it back", () => {
    const prior = makeRecord(
      { "M1/existing": "absent", "M1/std": "absent" },
      "0.13.0",
    );
    const current = makeRecord(
      { "M1/existing": "mechanical", "M1/added": "absent", "M1/std": "absent" },
      "0.14.0",
    );
    const result = compare(
      prior,
      current,
      [moduleWithAdded],
      schema,
      "2026-10-12",
    );
    expect(result.levels).toEqual([
      {
        module: "M1 gates",
        prior: "none",
        current: "lite",
        currentCatalog: "none",
      },
    ]);
    expect(levelChanges(result, [moduleWithAdded])).toEqual([
      {
        id: "M1",
        module: "M1 Gates",
        prior: "none",
        current: "Lite",
        currentCatalog: "none",
        differsToday: true,
        move: "up",
      },
    ]);
  });

  test("a module added after the prior plugin version is not listed as a level change", () => {
    const later = parseModule(
      `module: M9
name: later
purpose: P.
criteria:
  - { id: only, level: lite, requires: mechanical, statement: O., observe: [o], since: 0.14.0 }
`,
      "M9.yaml",
    );
    const result = compare(
      makeRecord({}, "0.13.0"),
      makeRecord({ "M9/only": "absent" }, "0.14.0"),
      [later],
      schema,
      "2026-10-12",
    );
    expect(result.levels).toEqual([
      {
        module: "M9 later",
        prior: null,
        current: null,
        currentCatalog: "none",
      },
    ]);
    expect(levelChanges(result, [later])).toEqual([]);
  });

  test("the HTML sheet and Markdown report show no level regression for a newly added unmet Lite criterion", () => {
    const input = reportInput({ prior: priorRecord() });
    // M2 attained Lite at 0.14.0. Add a new Lite criterion after 0.14.0 that is unmet now.
    const addedKey = "M2/new-lite-check";
    input.modules = input.modules.map((m) =>
      m.module === "M2"
        ? {
            ...m,
            criteria: [
              ...m.criteria,
              {
                key: addedKey,
                id: "new-lite-check",
                level: "lite",
                requires: "mechanical",
                statement: "New check added after 0.14.0.",
                observe: ["new check"],
                since: "0.15.0",
              },
            ],
          }
        : m,
    );
    input.record.criteria.set(addedKey, {
      score: "absent",
      evidence: "Not present yet.",
    });

    const comparison = sinceLast(input);
    expect(comparison).not.toBeNull();
    const m2Level = comparison?.levels.find((l) => l.module.startsWith("M2 "));
    expect(m2Level).toEqual({
      module: "M2 generated-artifact-freshness",
      prior: "lite",
      current: "lite",
      currentCatalog: "none",
    });
    expect(comparison ? levelChanges(comparison, input.modules) : null).toEqual(
      [],
    );

    const html = renderReportHtml(input);
    const sinceHtml = html.slice(
      html.indexOf('id="since"'),
      html.indexOf('id="recs"'),
    );
    expect(sinceHtml).not.toContain("Levels that changed");
    expect(sinceHtml).not.toContain("mv-down");
    expect(sinceHtml).toContain("new-lite-check");
    expect(sinceHtml).toContain("Added by Jig");

    const md = renderReportMarkdown(input);
    const sinceMd = md.slice(
      md.indexOf("## Since the last audit"),
      md.indexOf("## Recommendations"),
    );
    expect(sinceMd).not.toContain("### Levels that changed");
    expect(sinceMd).toContain(
      "`new-lite-check` | not scored → absent | Added by Jig",
    );
    // The Maturity map still reflects M2's level under today's full catalog.
    const mapMd = md.slice(
      md.indexOf("## Maturity map"),
      md.indexOf("## Start here"),
    );
    expect(mapMd).toMatch(/\| M2 Generated artifact freshness:[^|]+\| none \|/);
  });

  test("the HTML sheet and Markdown report show today's criteria separately when a changed module differs under them", () => {
    const input = reportInput({ prior: priorRecord() });
    // M2 improved from none to Lite on 0.14.0 criteria, while a 0.15.0 Lite criterion is unmet.
    input.prior?.criteria.set("M2/derived-inventory-exists", {
      score: "absent",
      evidence: "not yet ruled out",
    });
    const addedKey = "M2/new-lite-check";
    input.modules = input.modules.map((m) =>
      m.module === "M2"
        ? {
            ...m,
            criteria: [
              ...m.criteria,
              {
                key: addedKey,
                id: "new-lite-check",
                level: "lite",
                requires: "mechanical",
                statement: "New check added after 0.14.0.",
                observe: ["new check"],
                since: "0.15.0",
              },
            ],
          }
        : m,
    );
    input.record.criteria.set(addedKey, {
      score: "absent",
      evidence: "Not present yet.",
    });

    const html = renderReportHtml(input);
    const sinceHtml = html.slice(
      html.indexOf('id="since"'),
      html.indexOf('id="recs"'),
    );
    expect(sinceHtml).toContain("Levels that changed");
    expect(sinceHtml).not.toContain("mv-down");
    // Heads and M2's cells in order: each level stands under its own head.
    const table = /<table class="chgt lvt">.*?<\/table>/s.exec(sinceHtml)?.[0];
    const heads = [
      ...(table ?? "").matchAll(/<th scope="col">(.*?)<\/th>/g),
    ].map((h) => h[1]);
    expect(heads).toEqual([
      "Module",
      "Before",
      "Now (prior criteria)",
      "Now (today&#39;s criteria)",
    ]);
    const m2Row = (table ?? "")
      .split("<tr>")
      .find((r) => r.includes("Generated artifact freshness"));
    expect((m2Row ?? "").match(/<td.*?<\/td>/g)).toEqual([
      "<td>none</td>",
      '<td class="mv-up"><span aria-hidden="true">↑ </span><span class="vh">up to </span>Lite</td>',
      "<td>none</td>",
    ]);

    const md = renderReportMarkdown(input);
    const sinceMd = md.slice(
      md.indexOf("## Since the last audit"),
      md.indexOf("## Recommendations"),
    );
    expect(sinceMd).toContain(
      "| Module | Before | Now (prior criteria) | Now (today's criteria) |",
    );
    expect(sinceMd).toContain(
      "| M2 Generated artifact freshness | none | Lite | none |",
    );
  });
});
