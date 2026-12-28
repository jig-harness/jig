/**
 * The configuration fit reads `routing` as do-item reads it: it refuses what
 * the routing loader refuses, and checks the raise lists the file declares
 * against the label taxonomy.
 */
import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { lintTaxonomyText } from "../../../../plugin/shared/taxonomy/taxonomy.ts";
import {
  render,
  type FitReport,
} from "../../../../packages/harness/src/skills/audit/config-fit.ts";
import { runScript, scratchRepo } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const flag = (id: string) =>
  `  - id: ${id}\n    fires: a review\n    scope: shipping-item\n    apply_when: the change touches it\n`;

const TAXONOMY = `version: 1\ntypes:\n  - id: feature\n  - id: bug\nstatuses:\n  - id: todo\nflags:\n${flag("pii")}${flag("security")}`;

/** A taxonomy the label lint refuses: its flag has no trigger, scope or rule. */
const LINT_INVALID =
  "version: 1\ntypes:\n  - id: feature\nstatuses:\n  - id: todo\nflags:\n  - id: pii\n";

/** The fit's findings for a repository with this configuration and these taxonomy files. */
function findings(
  config: string,
  taxonomy = TAXONOMY,
  taxonomies: Record<string, string> = { "label-taxonomy.yaml": taxonomy },
): { id: string; message: string }[] {
  const dir = scratchRepo({ ".config/jig.yaml": config, ...taxonomies });
  dirs.push(dir);
  const run = runScript("config-fit.ts", ["--offline", "--json"], dir);
  return (
    JSON.parse(run.out) as { findings: { id: string; message: string }[] }
  ).findings;
}

const rejection = (found: { id: string; message: string }[]) =>
  found.find((f) => f.id === "rejected:do-item (routing)")?.message;

test.each([
  [
    "a tier outside the list",
    "routing:\n  types:\n    bug: {tier: judgment}\n",
    "routing.types.bug.tier",
  ],
  [
    "a raise flags value that is not a list",
    "routing:\n  raise:\n    flags: 42\n",
    "routing.raise.flags",
  ],
  [
    "a runtime model row missing a tier",
    "routing:\n  models:\n    custom: {standard: a}\n",
    "routing.models.custom",
  ],
  [
    "a tier mapped to a Scout family",
    "routing:\n  models:\n    codex: {simple: luna}\n",
    "routing.models.codex.simple: luna is a Scout family",
  ],
  [
    "an unclassified model for a subagent",
    "routing:\n  subagents:\n    review_standard: {codex: unclassified-model}\n",
    "routing.subagents.review_standard.codex",
  ],
  [
    "an unknown subagent role",
    "routing:\n  subagents:\n    reviewer_standard: {codex: sol}\n",
    "routing.subagents.reviewer_standard",
  ],
  [
    "an unclassified model for work-batch",
    "routing:\n  stages:\n    work_batch:\n      models:\n        codex: {standard: unclassified-model}\n",
    "routing.stages.work_batch.models.codex.standard",
  ],
  [
    "a tier without a model for a subagent runtime",
    "routing:\n  subagents:\n    ci_repair: {other: standard}\n",
    "routing.subagents.ci_repair.other",
  ],
])("%s is refused as do-item refuses it", (_, config, field) => {
  expect(rejection(findings(config))).toContain(field);
});

test("a valid routing section is not refused", () => {
  const found = findings(
    "routing:\n  types:\n    bug: {effort: high}\n  raise:\n    flags: [pii]\n",
  );
  expect(rejection(found)).toBeUndefined();
  expect(found.some((f) => f.id === "taxonomy:routing.raise.flags")).toBe(
    false,
  );
});

test("valid work-batch and subagent routes pass the audit", () => {
  const found = findings(
    "routing:\n  stages:\n    work_batch:\n      models:\n        codex: {standard: terra}\n  subagents:\n    scout: {codex: simple}\n    review_high_risk: {claude-code: opus}\n",
  );
  expect(rejection(found)).toBeUndefined();
  expect(found.filter((f) => f.id.endsWith(":routing.subagents"))).toEqual([]);
});

test("the taxonomy these tests share passes the label lint do-item reads", () => {
  expect(lintTaxonomyText(TAXONOMY).problems).toEqual([]);
  expect(lintTaxonomyText(LINT_INVALID).taxonomy).toBeNull();
});

test("a raise label the taxonomy does not define is reported", () => {
  const found = findings("routing:\n  raise:\n    flags: [pii, secret]\n");
  expect(
    found.find((f) => f.id === "taxonomy:routing.raise.flags")?.message,
  ).toContain("secret, which label-taxonomy.yaml");
});

test("a facet of a declared flag is reported, as do-item refuses it", () => {
  const found = findings("routing:\n  raise:\n    flags: [security:legal]\n");
  expect(
    found.find((f) => f.id === "taxonomy:routing.raise.flags")?.message,
  ).toContain("security:legal");
});

test("a taxonomy the lint refuses leaves the raise lists unchecked", () => {
  const found = findings(
    "routing:\n  raise:\n    flags: [secret]\n",
    LINT_INVALID,
  );
  expect(found.some((f) => f.id === "taxonomy:routing.raise.flags")).toBe(
    false,
  );
  expect(found.some((f) => f.id === "unchecked:routing.raise")).toBe(true);
});

test("a taxonomy that cannot be read leaves the raise lists unchecked, not the report aborted", () => {
  const found = findings(
    "issue_tracker:\n  taxonomy: docs/labels\nrouting:\n  raise:\n    flags: [secret]\n",
    "",
    { "docs/labels/readme.md": "a directory, not a taxonomy\n" },
  );
  expect(
    found.find((f) => f.id === "unchecked:routing.raise")?.message,
  ).toContain("docs/labels could not be read");
});

test("a taxonomy the pickup does not read is not checked against", () => {
  const found = findings("routing:\n  raise:\n    flags: [secret]\n", "", {
    "docs/label-taxonomy.yml": TAXONOMY,
  });
  expect(found.some((f) => f.id === "taxonomy:routing.raise.flags")).toBe(
    false,
  );
});

test("the pickup's taxonomy is checked against beside a second one found", () => {
  const found = findings("routing:\n  raise:\n    flags: [secret]\n", "", {
    "label-taxonomy.yaml": TAXONOMY,
    "docs/label-taxonomy.yml": TAXONOMY,
  });
  expect(found.some((f) => f.id === "unchecked:label-taxonomy")).toBe(true);
  expect(
    found.find((f) => f.id === "taxonomy:routing.raise.flags")?.message,
  ).toContain("secret, which label-taxonomy.yaml");
});

test("the raise lists are checked against the configured taxonomy", () => {
  const found = findings(
    "issue_tracker:\n  taxonomy: docs/labels.yaml\nrouting:\n  raise:\n    flags: [secret]\n",
    "",
    { "docs/labels.yaml": TAXONOMY },
  );
  expect(
    found.find((f) => f.id === "taxonomy:routing.raise.flags")?.message,
  ).toContain("secret, which docs/labels.yaml");
});

test("flags: catalog names no label to check", () => {
  const found = findings("routing:\n  raise:\n    flags: catalog\n");
  expect(found.some((f) => f.id.startsWith("taxonomy:routing"))).toBe(false);
  expect(rejection(found)).toBeUndefined();
});

test("a tier on a Judgment family is accepted and reported", () => {
  const found = findings(
    "routing:\n  models:\n    claude-code: {complex: fable}\n",
  );
  expect(rejection(found)).toBeUndefined();
  expect(
    found.filter((f) => f.id === "report:routing.models").map((f) => f.message),
  ).toEqual([
    "routing.models.claude-code.complex runs the complex tier on fable, a Judgment family no default names",
  ]);
});

test("routing with no Judgment mapping and no family tiers reports nothing", () => {
  const found = findings("routing: {}\n");
  expect(found.some((f) => f.id === "report:routing.models")).toBe(false);
});

test("the Markdown rendering keeps routing findings literal", () => {
  const report: FitReport = {
    file: ".config/jig.yaml",
    configured: true,
    forge: "offline",
    facts: {},
    findings: [
      {
        id: "report:routing.models",
        severity: "info",
        message:
          "routing.model_tiers.codex.model**name reads model**name as a strategic family: **not a separate result**",
      },
    ],
    declined: [],
    suggestions: [],
  };
  expect(render(report)).toContain(
    "model\\*\\*name reads model\\*\\*name as a strategic family: \\*\\*not a separate result\\*\\*",
  );
});

test("the Markdown rendering leaves configured autolink forms literal", () => {
  const report: FitReport = {
    file: ".config/jig.yaml",
    configured: true,
    forge: "offline",
    facts: {},
    findings: [
      {
        id: "report:routing.models",
        severity: "info",
        message:
          "routing.model_tiers.codex.example has reason https://example.org/model-notes and https://example.org/next, ftp://example.org/model-notes, www.example.org, team@my_host.example, mailto:team@example.org and xmpp:team@example.org",
      },
    ],
    declined: [],
    suggestions: [],
  };
  expect(render(report)).toContain(
    "reason `https://example.org/model-notes` and `https://example.org/next`, `ftp://example.org/model-notes`, `www.example.org`, `team@my_host.example`, `mailto:team@example.org` and `xmpp:team@example.org`",
  );
});

test("the Markdown rendering keeps a fact on one line and escapes controls", () => {
  const base: FitReport = {
    file: ".config/jig.yaml",
    configured: true,
    forge: "offline",
    facts: {},
    findings: [],
    declined: [],
    suggestions: [],
  };
  // The whole Facts section, so a stray extra or duplicated line fails too.
  const fact = (value: string) => {
    const lines = render({
      ...base,
      facts: { integration_branch: value },
    }).split("\n");
    const from = lines.indexOf("## Facts");
    const rest = lines.slice(from + 2);
    // Everything between the heading and the report footer.
    expect(rest.slice(1)).toEqual(["", "Nothing to fix.", ""]);
    return rest[0];
  };
  expect(fact("a\rb\u202Ec")).toBe('- integration_branch: "a\\\\rb\\\\u202ec"');
  expect(fact("main\r")).toBe('- integration_branch: "main\\\\r"');
  expect(fact("main\t")).toBe('- integration_branch: "main\\\\t"');
  expect(fact("main\u2028x")).toBe('- integration_branch: "main\\\\u2028x"');
  expect(fact("  main")).toBe('- integration_branch: "\\\\u0020\\\\u0020main"');
  expect(fact("\uFEFFmain")).not.toBe(fact("main\uFEFF"));
  expect(fact("main\uFEFF")).toBe('- integration_branch: "main\\\\ufeff"');
  expect(fact("\uFEFFmain")).toBe('- integration_branch: "\\\\ufeffmain"');
  expect(fact("main\u2800")).toBe('- integration_branch: "main\\\\u2800"');
  expect(fact("main\uD800")).toBe('- integration_branch: "main\\\\ud800"');
  expect(fact("main\uD800")).not.toBe(fact("main\uD801"));
  expect(fact("main\u200B")).toBe('- integration_branch: "main\\\\u200b"');
  expect(fact("\u200Bmain")).toBe('- integration_branch: "\\\\u200bmain"');
  expect(fact("  main")).not.toBe(fact(" \\u0020main"));
  expect(fact(" a\\qb")).toBe('- integration_branch: "\\\\u0020a\\\\\\\\qb"');
  expect(fact("main\r")).not.toBe(fact("main\\r"));
  expect(fact("main\\r")).toBe("- integration_branch: main\\\\r");
  expect(fact("main")).not.toBe(fact('"main"'));
  expect(fact("\u200Bmain\r")).toBe(
    '- integration_branch: "\\\\u200bmain\\\\r"',
  );
  expect(fact("main\u200B\r")).toBe(
    '- integration_branch: "main\\\\u200b\\\\r"',
  );
  expect(fact("\u2060main")).toBe('- integration_branch: "\\\\u2060main"');
  expect(fact("ma\u200Bin")).toBe('- integration_branch: "ma\\\\u200bin"');
  expect(fact("ma\u200Bin")).not.toBe(fact("main"));
  expect(fact("a\u{E0001}b")).toBe(
    '- integration_branch: "a\\\\udb40\\\\udc01b"',
  );
  expect(fact("ma\u034Fin")).toBe('- integration_branch: "ma\\\\u034fin"');
  expect(fact("ma\uFE0Fin")).toBe('- integration_branch: "ma\\\\ufe0fin"');
  expect(fact("main \u200B")).toBe(
    '- integration_branch: "main\\\\u0020\\\\u200b"',
  );
  expect(fact("main  \u200B")).not.toBe(fact("main \u200B"));
  expect(fact("\u200B  main")).toBe(
    '- integration_branch: "\\\\u200b\\\\u0020\\\\u0020main"',
  );
  const started = performance.now();
  expect(fact(`z${" ".repeat(200000)}\u200B`)).toBe(
    `- integration_branch: "z${"\\\\u0020".repeat(200000)}\\\\u200b"`,
  );
  expect(fact(" ".repeat(200000))).toBe(
    `- integration_branch: "${"\\\\u0020".repeat(200000)}"`,
  );
  expect(performance.now() - started).toBeLessThan(5000);
  const marker = `z${" ".repeat(200000)}z`;
  expect(fact(marker)).toBe(`- integration_branch: z${" ".repeat(200000)}z`);
});

test("a routing declaration with invisible characters reaches the JSON report escaped", () => {
  const config = [
    "routing:",
    "  models:",
    '    codex: {complex: "outside\\u2800model"}',
    "  model_tiers:",
    "    codex:",
    '      "outside\\u2800model": {tier: strategic, reason: "keep\\u2800this\\uD800"}',
    "",
  ].join("\n");
  const all = findings(config);
  const messages = all.map((f) => f.message).join("\n");
  expect(messages).not.toContain("⠀");
  expect(messages).not.toMatch(/[\uD800-\uDFFF]/);
  expect(messages).toContain("\\u2800");
  const declaration = all.filter((f) => f.id === "report:routing.models");
  expect(declaration).toHaveLength(1);
  expect(declaration[0]?.message).toBe(
    'routing.model_tiers.codex."outside\\u2800model" reads "outside\\u2800model" as a strategic family: "keep\\u2800this\\ud800"',
  );
});

test("dispatch review size needs both bounds", () => {
  const found = findings("dispatch:\n  review_size: {max_lines: 100}\n");
  expect(found).toContainEqual(
    expect.objectContaining({
      id: "type:dispatch.review_size",
      message: expect.stringContaining("max_files"),
    }),
  );
});
