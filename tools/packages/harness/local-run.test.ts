// What `jig run` takes from its command line: one of the plugin's workflows
// with what it is to work on, and nothing a terminal or a tool could misread.
import { describe, expect, test } from "bun:test";
import { localRun } from "../../../packages/harness/src/local/run.ts";

describe("the arguments of a local run", () => {
  test.each<[string[], Record<string, unknown>]>([
    [["do-item", "#12"], { workflow: "do-item", args: ["#12"] }],
    [
      ["--tool", "codex", "followup", "7"],
      { workflow: "followup", args: ["7"], tool: "codex" },
    ],
    // A skill that works on the checkout may be told nothing.
    ...[
      "resolve-review-comments",
      "resolve-conflicts",
      "review",
      "fix-ci",
      "change-areas",
      "changelog",
      "reflect",
      "review-reflections",
      "file-issue",
      "jig",
      "audit",
      "priorities",
      "adr",
      "docs",
      "code-stats",
      "descar",
      "design-brief-builder",
    ].map((workflow): [string[], Record<string, unknown>] => [
      [workflow],
      { workflow, args: [] },
    ]),
    // After the workflow, everything is the workflow's own.
    [
      ["drive-pr", "7", "--tool", "other"],
      { workflow: "drive-pr", args: ["7", "--tool", "other"] },
    ],
  ])("%p name a run", (args, run) => {
    expect(localRun(args)).toEqual({ ok: true, value: run } as never);
  });

  test.each<[string[]]>([
    [[]],
    [["do-item"]],
    [["drive-pr"]],
    [["no-such-workflow", "7"]],
    [["plan-epic"]],
    [["accept-epic"]],
    [["work-batch"]],
    [["decide"]],
    [["explain"]],
    [["red-team"]],
    [["orchestrate"]],
    [["constructor", "7"]],
    [["--tool"]],
    [["--tool", "other", "do-item", "7"]],
    [["--tool", "codex"]],
    [["--request", "do-item", "7"]],
    [["do-item", "a\nb"]],
    [["do-item", "\u001b[2J"]],
    [["do-item", "x".repeat(4097)]],
  ])("%p are malformed", (args) => {
    const run = localRun(args);
    expect(run).toMatchObject({ ok: false, code: "invalid-request" });
    expect(run.ok ? "" : run.reason).toContain("usage: jig run ");
  });
});
