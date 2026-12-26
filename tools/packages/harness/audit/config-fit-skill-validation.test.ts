import { afterAll, describe, expect, test } from "bun:test";
import { cleanupRepos, fit, ids } from "./config-fit-harness.ts";

afterAll(cleanupRepos);

describe("the configuration file", () => {
  test("resolve-conflicts validates obligation text, optional commands and unknown keys", () => {
    const refused = (obligations: string) =>
      ids(
        fit({
          ".config/jig.yaml": `resolve_conflicts:\n  obligations: ${obligations}\n`,
        }).report,
      ).includes("rejected:resolve-conflicts");
    for (const value of [
      "null",
      "{}",
      "[{}]",
      '[{check: ""}]',
      "[{check: Inspect, command: 5}]",
      "[{check: Inspect, extra: unknown}]",
    ])
      expect(refused(value)).toBe(true);
    expect(refused("[{check: Inspect}]")).toBe(false);
    expect(refused("[{check: Inspect, command: bun run gates}]")).toBe(false);
  });

  test("the reflect skill's own validation refuses what it would refuse", () => {
    const refused = (reflection: string) =>
      ids(
        fit({ ".config/jig.yaml": `reflection:\n${reflection}` }).report,
      ).includes("rejected:reflect");
    expect(refused("  store: command\n")).toBe(true);
    expect(refused("  store: command\n  command: 5\n")).toBe(true);
    expect(refused("  store: command\n  command: [run, 5]\n")).toBe(true);
    expect(refused("  timeout_sec: 1000000\n")).toBe(true);
    // A journal git would track.
    expect(refused("  journal: notes/journal.jsonl\n")).toBe(true);
    expect(refused("  store: command\n  command: my-store --flag\n")).toBe(
      false,
    );
  });

  test("decide's sheet-repository validation refuses what it would refuse", () => {
    const refused = (repositories: string) =>
      ids(
        fit({
          ".config/jig.yaml": `sheets:\n  repositories: ${repositories}\n`,
        }).report,
      ).includes("rejected:decide, explain (sheets)");
    expect(refused("{ Beta: ../beta }")).toBe(true);
    expect(refused("{ 2beta: ../beta }")).toBe(true);
    expect(refused('{ beta: "" }')).toBe(true);
    expect(refused("{ beta: ../beta, gamma-2: /src/gamma }")).toBe(false);
  });

  test("drive-pr's severity-format validation refuses what it would refuse", () => {
    const refused = (formats: string) =>
      ids(
        fit({
          ".config/jig.yaml": `review:\n  severity_formats:\n${formats}`,
        }).report,
      ).includes("rejected:drive-pr (severity formats)");
    const entry = (shape: string, severities: string) =>
      `    - login: example-reviewer\n      shape: ${shape}\n      severities: ${severities}\n`;
    expect(refused(entry("regex", "{ Sev1: high }"))).toBe(true);
    expect(refused(entry("badge", "{ Sev1: critical }"))).toBe(true);
    expect(refused(entry("badge", "{}"))).toBe(true);
    expect(refused(entry("badge", "{ Sev1: high, SEV1: low }"))).toBe(true);
    expect(refused(entry("badge", '{ "Sev-1": high }'))).toBe(true);
    expect(refused(entry("badge", "{ Sev1: high, Sev2: medium }"))).toBe(false);
  });

  test("code-scanning severity validation refuses what the runtime parser refuses", () => {
    const refused = (map: string) =>
      ids(
        fit({
          ".config/jig.yaml": `review:\n  code_scanning_severities: ${map}\n`,
        }).report,
      ).includes("rejected:resolve-review-comments (code-scanning severities)");
    expect(refused("{ high: unknown }")).toBe(true);
    expect(refused("{ typo: low }")).toBe(true);
    expect(refused("{ error: blocker, note: low }")).toBe(false);
  });

  test("the handback landing check's own validation refuses what it would refuse", () => {
    const refused = (handback: string) =>
      ids(
        fit({
          ".config/jig.yaml": `design_brief:\n  handback:\n${handback}`,
        }).report,
      ).includes("rejected:design-brief-builder (handback)");
    const rest =
      "    rubric: rubric.md\n    scorecard: scorecard.md\n    browser_executable: /usr/bin/chromium\n";
    expect(refused(`    widths: [0]\n${rest}`)).toBe(true);
    expect(refused(`    widths: [-1]\n${rest}`)).toBe(true);
    expect(refused(`    widths: [390, 390]\n${rest}`)).toBe(true);
    expect(refused("    widths: [390]\n")).toBe(true);
    expect(refused(`    widths: [390, 1280]\n${rest}`)).toBe(false);
  });

  test("the code-stats skill's own validation refuses what it would refuse", () => {
    const refused = (codeStats: string) =>
      ids(
        fit({ ".config/jig.yaml": `code_stats:\n${codeStats}` }).report,
      ).includes("rejected:code-stats");
    expect(refused("  areas: [{}]\n")).toBe(true);
    expect(
      refused(
        "  areas:\n    - { name: web, paths: [a/**] }\n    - { name: web, paths: [b/**] }\n",
      ),
    ).toBe(true);
    expect(refused('  areas:\n    - { name: web, paths: ["a/[**"] }\n')).toBe(
      true,
    );
    expect(refused("  kinds: { test: [] }\n")).toBe(true);
    expect(refused("  areas:\n    - { name: web, paths: [web/**] }\n")).toBe(
      false,
    );
  });

  test("the changelog skill's own validation refuses what it would refuse", () => {
    const refused = (changelog: string, files: Record<string, string> = {}) =>
      ids(
        fit({
          ".config/jig.yaml": `changelog:\n  file: CHANGELOG.md\n${changelog}`,
          "CHANGELOG.md": "# Changelog\n\n## [Unreleased]\n",
          ...files,
        }).report,
      ).includes("rejected:changelog");
    expect(refused("  version: { tags: false }\n")).toBe(true);
    expect(refused("  version: { files: [] }\n")).toBe(true);
    expect(
      refused("  unreleased: write\n  release: { push: pull-request }\n"),
    ).toBe(true);
    expect(refused("  version: { tags: true }\n")).toBe(false);
  });

  test("the changelog section is resolved against the repository, as the skill's commands resolve it", () => {
    const refused = (changelog: string, files: Record<string, string>) =>
      ids(
        fit({
          ".config/jig.yaml": `changelog:\n  file: CHANGELOG.md\n${changelog}`,
          ...files,
        }).report,
      ).includes("rejected:changelog");
    const changelog = { "CHANGELOG.md": "# Changelog\n\n## [Unreleased]\n" };
    const files = (...paths: string[]) =>
      `  version:\n    files:\n${paths.map((p) => `      - { path: ${p}, key: version }\n`).join("")}`;
    // The changelog itself, and a format it says.
    expect(refused("  version: { tags: true }\n", {})).toBe(true);
    expect(
      refused("  version: { tags: true }\n", { "CHANGELOG.md": "# Notes\n" }),
    ).toBe(true);
    // A version file that is missing, lacks the key, or disagrees.
    expect(refused(files("missing.json"), changelog)).toBe(true);
    expect(
      refused(files("a.json"), { ...changelog, "a.json": '{"name":"a"}\n' }),
    ).toBe(true);
    expect(
      refused(files("a.json", "b.json"), {
        ...changelog,
        "a.json": '{"version":"1.0.0"}\n',
        "b.json": '{"version":"1.1.0"}\n',
      }),
    ).toBe(true);
    // A version the release cannot move: not major.minor.patch, written
    // twice, or in a form it does not edit in place.
    expect(
      refused(files("a.json"), {
        ...changelog,
        "a.json": '{"version":"banana"}\n',
      }),
    ).toBe(true);
    expect(
      refused(files("a.json"), {
        ...changelog,
        "a.json": '{"version":"1.0.0","version":"1.0.0"}\n',
      }),
    ).toBe(true);
    expect(
      refused(
        "  version:\n    files:\n      - { path: a.toml, key: package.version }\n",
        { ...changelog, "a.toml": 'package = { version = "1.0.0" }\n' },
      ),
    ).toBe(true);
    // No version source set, and no manifest to derive one from.
    expect(refused("", changelog)).toBe(true);
    expect(
      refused(files("a.json", "b.json"), {
        ...changelog,
        "a.json": '{"version":"1.0.0"}\n',
        "b.json": '{"version":"1.0.0"}\n',
      }),
    ).toBe(false);
    expect(
      refused("", { ...changelog, "package.json": '{"version":"1.0.0"}\n' }),
    ).toBe(false);
  });

  test("change-areas field-extension validation refuses built-in redeclarations, timestamps, and invalid shapes", () => {
    const reportFor = (fields: string) =>
      fit({
        ".config/jig.yaml": `drive:\n  change_areas_fields:\n${fields}`,
      }).report;
    const refused = (fields: string) =>
      ids(reportFor(fields)).includes("rejected:change-areas (fields)");
    expect(refused("    area:\n      paths: string\n")).toBe(true);
    expect(refused("    validation:\n      profile: string\n")).toBe(true);
    expect(refused("    area:\n      reviewRisk: []\n")).toBe(true);
    expect(refused("    area: 2026-12-26\n")).toBe(true);
    const validIds = ids(
      reportFor(
        "    area:\n      reviewRisk: [high]\n    validation:\n      separateSuite: boolean\n",
      ),
    );
    expect(validIds).not.toContain("rejected:change-areas (fields)");
    expect(validIds.filter((id) => id.includes("change_areas_fields"))).toEqual(
      [],
    );
  });
});
