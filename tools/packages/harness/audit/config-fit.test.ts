import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NOTHING_TO_SUGGEST } from "../../../../packages/harness/src/skills/audit/config-fit.ts";
import {
  cleanupRepos,
  fit,
  ids,
  type Report,
  repo,
} from "./config-fit-harness.ts";
import { cleanEnv, runScript } from "./helpers.ts";

afterAll(cleanupRepos);

describe("the configuration file", () => {
  test("unknown, refused, mistyped and deprecated fields", () => {
    const { code, report } = fit({
      ".config/jig.yaml": `gates:
  comand: bun run gates
pull_requests:
  stacking: sideways
  colour: blue
review:
  bots: reviewer
  taxonomy:
    provenance_label: pr-followup
do_issue:
  agents: {}
issue_tracker:
  states: { doing: Doing }
other_tool:
  anything: true
`,
    });
    expect(code).toBe(1);
    const all = ids(report);
    expect(all).toContain("unknown:gates.comand");
    expect(
      report.findings.find((f) => f.id === "unknown:gates.comand")?.message,
    ).toContain("Did you mean command?");
    expect(
      report.findings.find((f) => f.id === "unknown:pull_requests.colour")
        ?.severity,
    ).toBe("error");
    expect(
      report.findings.find((f) => f.id === "unknown:other_tool")?.severity,
    ).toBe("warning");
    expect(all).toContain("type:pull_requests.stacking");
    expect(all).toContain("type:review.bots");
    expect(all).toContain("type:issue_tracker.states");
    expect(all).toContain("refused:do_issue");
    expect(all).toContain("deprecated:review.taxonomy.provenance_label");
    // The skills' own validation refuses the same file.
    expect(all).toContain("rejected:do-item (pull-request policy)");
    expect(all).toContain("rejected:do-item (tracker)");
  });

  test("rules across fields, and paths and commands that do not exist", () => {
    const { report } = fit({
      ".config/jig.yaml": `gates:
  command: bun run gates
ci:
  hold_label: ci:hold
review:
  repo_label: web
  taxonomy: { repos: [api], ownership_prefixes: ["team:"] }
adr:
  directory: docs/decisions
drive:
  change_areas_catalog: docs/areas.yaml
fix_ci:
  regenerate_commands: ["<your generate command>"]
`,
      "package.json": "{}",
    });
    const errors = ids(report, "error");
    expect(errors).toContain("rule:ci.hold_label");
    expect(errors).toContain("rule:review.repo_label");
    expect(errors).toContain("derivation:gates.command");
    expect(errors).toContain("derivation:adr.directory");
    expect(errors).toContain("derivation:fix_ci.regenerate_commands[0]");
    expect(ids(report, "warning")).toContain(
      "derivation:drive.change_areas_catalog",
    );
  });

  test("a reviewer whose evidence the drive cannot read is an error", () => {
    const errors = (review: string) =>
      ids(fit({ ".config/jig.yaml": `review:\n${review}` }).report, "error");
    expect(
      errors("  reviewer_app: coderabbitai\n  reviewer_evidence: sticky\n"),
    ).toContain("rule:review.reviewer_evidence");
    expect(
      errors(
        '  reviewer_check_pattern: "^Bot$"\n  reviewer_evidence: review_object\n',
      ),
    ).toContain("rule:review.reviewer_evidence");
    expect(errors("  reviewer_app: coderabbitai\n")).not.toContain(
      "rule:review.reviewer_evidence",
    );
    expect(errors("  reviewer_evidence: review_object\n")).not.toContain(
      "rule:review.reviewer_evidence",
    );
  });

  test("work_batch.size_points prices exactly the batchable sizes", () => {
    const findings = (yaml: string) =>
      fit({ ".config/jig.yaml": yaml }).report.findings.filter(
        (f) =>
          f.id === "rule:work_batch.size_points" ||
          f.id === "rejected:work-batch",
      );
    const sizes = `issue_tracker:
  labels:
    batch_sizes: [s, m]
`;
    // The defaults price xs, small and medium, the default batchable sizes.
    expect(findings("gates:\n  command: bun run gates\n")).toEqual([]);
    // Other sizes need their own points; a warning until the skill is set up.
    expect(findings(sizes)).toEqual([
      {
        id: "rule:work_batch.size_points",
        severity: "warning",
        message: expect.stringContaining("work_batch.size_points must be set"),
      },
    ]);
    expect(
      findings(`${sizes}work_batch:\n  size_points: { s: 1, m: 3, l: 9 }\n`),
    ).toEqual([
      {
        id: "rule:work_batch.size_points",
        severity: "error",
        message: expect.stringContaining("must price exactly"),
      },
    ]);
    expect(
      findings(`${sizes}work_batch:\n  size_points: { m: 3, s: 1 }\n`),
    ).toEqual([]);
    // The rest of the section is checked as the skill checks it.
    expect(
      findings(
        `${sizes}work_batch:\n  size_points: { m: 3, s: 1 }\n  sizes: [s, l]\n`,
      ).map((f) => f.id),
    ).toEqual(["rejected:work-batch"]);
  });

  test("a work_batch section without sizes is warned about", () => {
    const sizes = (yaml: string) =>
      fit({ ".config/jig.yaml": yaml }).report.findings.filter(
        (f) => f.id === "rule:work_batch.sizes",
      );
    expect(sizes("gates:\n  command: bun run gates\n")).toEqual([]);
    expect(sizes("work_batch:\n  max_items: 4\n")).toEqual([
      {
        id: "rule:work_batch.sizes",
        severity: "warning",
        message: expect.stringContaining("without work_batch.sizes"),
      },
    ]);
    expect(sizes("work_batch:\n  sizes:\n")).toEqual([
      expect.objectContaining({ id: "rule:work_batch.sizes" }),
    ]);
    expect(sizes("work_batch:\n  sizes: [xs, small, medium, large]\n")).toEqual(
      [],
    );
  });

  test("a clean file passes, and the integration branch must be known", () => {
    const { code, report } = fit({
      ".config/jig.yaml":
        "gates:\n  command: bun run gates\nrepository:\n  base_branch: main\n",
      "package.json": '{"scripts":{"gates":"true"}}',
    });
    expect(ids(report, "error")).toEqual([]);
    expect(code).toBe(0);
    expect(report.facts.integration_branch).toBe("main");

    const unknown = fit({ ".config/jig.yaml": 'gates:\n  command: "true"\n' });
    expect(ids(unknown.report, "error")).toEqual([]);
    expect(ids(unknown.report)).toContain("unchecked:integration-branch");
    const mistyped = fit({ ".config/jig.yaml": "gates:\n  command: true\n" });
    expect(ids(mistyped.report, "error")).toEqual(["type:gates.command"]);
  });

  test("a finding the record declines is listed as declined until its date", () => {
    const record = (after: string) => `version: 1
plugin_version: 0.13.0
date: 2026-01-02
commit: abc
criteria: {}
declined:
  - refs: [config/suggestion:gates.command]
    reason: Checks run in CI only.
    revisit_when: The team adds local hooks.
    revisit_after: "${after}"
`;
    const held = fit({ ".config/jig-audit.yaml": record("2999-01-01") }).report;
    expect(ids(held)).not.toContain("suggestion:gates.command");
    expect(held.declined.map((d) => d.finding.id)).toEqual([
      "suggestion:gates.command",
    ]);
    const due = fit({ ".config/jig-audit.yaml": record("2000-01-01") }).report;
    expect(ids(due)).toContain("suggestion:gates.command");
  });

  test("an error stays reported whatever the record declines", () => {
    const { code, report } = fit({
      ".config/jig.yaml": "gates:\n  command: true\n",
      ".config/jig-audit.yaml": `version: 1
plugin_version: 0.13.0
date: 2026-01-02
commit: abc
criteria: {}
declined:
  - refs: [config/type:gates.command]
    reason: Not now.
    revisit_when: Later.
`,
    });
    expect(code).toBe(1);
    expect(ids(report, "error")).toEqual(["type:gates.command"]);
    expect(report.declined).toEqual([]);
  });

  test("a catalog the configuration does not name is suggested", () => {
    const { report } = fit({ "docs/change-areas.yaml": "areas: {}\n" });
    expect(ids(report)).toContain("suggestion:drive.change_areas_catalog");
    // Offline the forge names no repository, so none is suggested.
    expect(ids(report)).not.toContain("suggestion:review.repo_slug");
  });

  test("offline, the starter still holds the gate command, and a declined suggestion leaves it", () => {
    const files = {
      "package.json": '{"scripts":{"test":"true"}}',
      "bun.lock": "",
      ".gitignore": ".context/\n",
    };
    const dir = repo(files);
    const run = runScript("config-fit.ts", ["--offline", "--draft"], dir);
    expect(run.code).toBe(0);
    expect(run.out).toEndWith(`gates:
  # package.json defines a "test" script, and bun.lock makes bun its package manager
  command: "bun run test"
`);
    // Written as the repository's file, the draft passes and leaves nothing to suggest.
    mkdirSync(join(dir, ".config"));
    writeFileSync(join(dir, ".config", "jig.yaml"), run.out);
    const again = runScript(
      "config-fit.ts",
      ["--offline", "--json"],
      dir,
      cleanEnv({ JIG_USER_LAYER: "off" }),
    );
    const report = JSON.parse(again.out) as Report;
    expect(ids(report, "error")).toEqual([]);
    expect(ids(report, "warning")).toEqual([]);
    expect(report.draft).toBeUndefined();
    expect(runScript("config-fit.ts", ["--offline", "--draft"], dir).out).toBe(
      `${NOTHING_TO_SUGGEST}\n`,
    );

    const declined = fit({
      ...files,
      ".config/jig-audit.yaml": `version: 1
plugin_version: 0.13.0
date: 2026-01-02
commit: abc
criteria: {}
declined:
  - refs: [config/suggestion:gates.command]
    reason: Checks run in CI only.
    revisit_when: The team adds local hooks.
`,
    }).report;
    expect(declined.suggestions).toEqual([]);
    expect(declined.draft).toBeUndefined();
  });

  test("--draft exits 0 whatever the findings, and does not combine with --json", () => {
    const dir = repo({
      ".config/jig.yaml": "gates:\n  command: true\n",
      Makefile: "check:\n\ttrue\n",
    });
    const run = runScript("config-fit.ts", ["--offline", "--draft"], dir);
    expect(run.code).toBe(0);
    expect(run.out).toBe(`${NOTHING_TO_SUGGEST}\n`);
    expect(runScript("config-fit.ts", ["--draft", "--json"], dir).code).toBe(2);
  });
});
