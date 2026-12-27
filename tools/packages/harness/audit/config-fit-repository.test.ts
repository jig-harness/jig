import { afterAll, describe, expect, test } from "bun:test";
import { cleanupRepos, fit, fitIn, ids, repo } from "./config-fit-harness.ts";
import { commit, git, withOrigin } from "./helpers.ts";

afterAll(cleanupRepos);

describe("the repository around the configuration", () => {
  test("HEAD behind the integration branch is reported, as of the last fetch", () => {
    const dir = repo({ ".gitignore": ".context/\n" });
    const first = git(dir, "rev-parse", "HEAD");
    commit(dir, "second");
    commit(dir, "third");
    withOrigin(dir, { main: null }, "main");
    git(dir, "checkout", "-q", first);
    const behind = fitIn(dir, ["--offline"]);
    expect(behind.facts.integration_branch_source).toBe("origin/HEAD");
    expect(behind.facts.behind_integration_branch).toStartWith(
      "2 commit(s) of origin/main not in HEAD",
    );
    expect(
      behind.findings.find((f) => f.id === "fact:behind-integration-branch"),
    ).toMatchObject({
      severity: "warning",
      message: expect.stringContaining("HEAD lacks 2 commit(s) of origin/main"),
    });
    git(dir, "checkout", "-q", "main");
    const current = fitIn(dir, ["--offline"]);
    expect(current.facts.behind_integration_branch).toStartWith("0 commit(s)");
    expect(ids(current)).not.toContain("fact:behind-integration-branch");
  });

  test("a leftover groundwork overlay is an error alone and a warning beside jig.yaml", () => {
    const files = {
      ".config/groundwork-overlay.yaml": "gates:\n  command: make check\n",
      "AGENTS.md": "# Agents\n\nRun /groundwork:do-item to pick up work.\n",
      ".claude/settings.json":
        '{\n  "enabledPlugins": {\n    "groundwork@groundwork": true\n  }\n}\n',
      "mise.toml": "[env]\nGROUNDWORK_HOME = '~/.groundwork/'\n",
      "docs/history.md": "We used /groundwork:do-item.\n",
    };
    const alone = fit(files);
    expect(alone.code).toBe(1);
    expect(
      alone.report.findings.find((f) => f.id === "legacy-overlay"),
    ).toMatchObject({
      severity: "error",
      message: expect.stringContaining(
        "git mv .config/groundwork-overlay.yaml .config/jig.yaml",
      ),
    });
    const references = alone.report.findings.filter((f) =>
      f.id.startsWith("legacy-reference:"),
    );
    expect(references.map((f) => f.id)).toEqual([
      "legacy-reference:.claude/settings.json",
      "legacy-reference:AGENTS.md",
      "legacy-reference:mise.toml",
    ]);
    expect(references[0]?.message).toStartWith(".claude/settings.json:3 names");
    expect(references[0]?.message).toContain("`jig@jig`");
    expect(references[1]?.message).toContain(
      "change `/groundwork:` to `/jig:`",
    );
    expect(references[2]?.message).toContain("(`.groundwork/`, `GROUNDWORK_`)");

    const both = fit({
      ...files,
      ".config/jig.yaml": 'gates:\n  command: "true"\n',
    }).report;
    expect(both.findings.find((f) => f.id === "legacy-overlay")?.severity).toBe(
      "warning",
    );
    expect(ids(fit({ "README.md": "# x\n" }).report)).not.toContain(
      "legacy-overlay",
    );
  });

  test("every agent instruction surface is scanned for the old names", () => {
    const { report } = fit({
      ".agents/skills/pickup/SKILL.md": "Run /groundwork:do-item.\n",
      ".cursor/rules/work.mdc": "Run /groundwork:do-item.\n",
      ".cursorrules": "Run /groundwork:do-item.\n",
      ".github/copilot-instructions.md": "Run /groundwork:do-item.\n",
      "docs/history.md": "We used /groundwork:do-item.\n",
    });
    expect(
      report.findings
        .filter((f) => f.id.startsWith("legacy-reference:"))
        .map((f) => f.id),
    ).toEqual([
      "legacy-reference:.agents/skills/pickup/SKILL.md",
      "legacy-reference:.cursor/rules/work.mdc",
      "legacy-reference:.cursorrules",
      "legacy-reference:.github/copilot-instructions.md",
    ]);
  });

  test("a field the groundwork overlay used says what replaces it", () => {
    const { report } = fit({
      ".config/jig.yaml":
        "schema_version: 2\nrepo_label: web\nreview:\n  dormant_check_pattern: x\nissue_tracker:\n  system: linear\n",
    });
    const message = (id: string) =>
      report.findings.find((f) => f.id === id)?.message ?? "";
    for (const id of [
      "unknown:schema_version",
      "unknown:repo_label",
      "unknown:review.dormant_check_pattern",
      "unknown:issue_tracker.system",
    ])
      expect(message(id)).toContain("left from the former groundwork overlay");
    expect(message("unknown:schema_version")).toContain("dropping it is safe");
    expect(message("unknown:repo_label")).toContain("review.repo_label");
    expect(message("unknown:issue_tracker.system")).toContain(
      "issue_tracker.adapter",
    );
  });

  test(".context/ not ignored by git is a warning", () => {
    expect(ids(fit({ "README.md": "# x\n" }).report)).toContain(
      "context-dir-not-ignored",
    );
    expect(ids(fit({ ".gitignore": ".context/\n" }).report)).not.toContain(
      "context-dir-not-ignored",
    );
  });

  test("a slash command in issue_tracker.file_command must resolve", () => {
    const fileCommand = (value: string, files: Record<string, string> = {}) =>
      fit({
        ".config/jig.yaml": `issue_tracker:\n  file_command: "${value}"\n`,
        ...files,
      }).report.findings.filter((f) =>
        f.id.endsWith("issue_tracker.file_command"),
      );
    expect(fileCommand("/open-ticket")).toMatchObject([
      {
        id: "derivation:issue_tracker.file_command",
        severity: "warning",
        message: expect.stringContaining(".claude/commands/open-ticket.md"),
      },
    ]);
    for (const resolved of [
      ".claude/commands/open-ticket.md",
      ".claude/commands/tracker/open-ticket.md",
      ".claude/skills/open-ticket/SKILL.md",
    ])
      expect(fileCommand("/open-ticket", { [resolved]: "x\n" })).toEqual([]);
    expect(fileCommand("/jig:do-item")).toEqual([]);
    expect(fileCommand("/jig:file-issue")).toEqual([]);
    // A bare name runs this plugin's skill when nothing else has it.
    expect(fileCommand("/do-item")).toEqual([]);
    expect(fileCommand("/jig:no-such-skill")[0]?.id).toBe(
      "derivation:issue_tracker.file_command",
    );
    expect(fileCommand("/tracker:file")).toMatchObject([
      { id: "unchecked:issue_tracker.file_command", severity: "info" },
    ]);
    expect(fileCommand("linear issue create")).toEqual([]);
  });

  test("a gate program the Claude Code settings do not allow is suggested", () => {
    const permission = (command: string, allow: string[] | null) =>
      fit({
        ".config/jig.yaml": `gates:\n  command: "${command}"\n`,
        "package.json": '{"scripts":{"gates":"true"}}',
        ...(allow === null
          ? {}
          : {
              ".claude/settings.json": JSON.stringify({
                permissions: { allow },
              }),
            }),
      }).report.findings.find((f) => f.id === "suggestion:permissions.gates");
    expect(permission("pnpm run gates", ["Bash(git *)"])?.message).toContain(
      'add "Bash(pnpm *)" to permissions.allow',
    );
    for (const allow of [["Bash(pnpm *)"], ["Bash(pnpm:*)"], ["Bash"]])
      expect(permission("pnpm run gates", allow)).toBeUndefined();
    expect(permission("bun run gates", [])).toBeUndefined();
    expect(permission("pnpm run gates", null)).toBeUndefined();
    expect(
      permission("bun run gates && make check", ["Bash(git *)"])?.message,
    ).toContain('"Bash(make *)"');
  });

  test("the tracker team is suggested offline from commit subjects", () => {
    const dir = repo({ ".gitignore": ".context/\n" });
    for (const n of [1, 2, 3]) commit(dir, `feat: change ${n} (OPS-${n})`);
    const report = fitIn(dir, ["--offline"]);
    expect(
      report.suggestions.find((s) => s.field === "issue_tracker.team"),
    ).toMatchObject({
      value: "OPS",
      evidence: "OPS-<n> issue keys in 3 of the last 4 commit subjects on HEAD",
    });
  });
});
