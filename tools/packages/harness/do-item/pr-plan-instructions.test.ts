/**
 * Base-commit pull-request templates and `pull_requests.instructions` in
 * `do-item pr-plan open`: read strictly from the base commit, never from the
 * pull request's own branch, refusing symlinks, outside paths, and oversized
 * files.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { requireUnshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { PR_GUIDANCE_MAX_BYTES } from "../../../../plugin/shared/drive/pr-templates.ts";
import { scriptArgs } from "../skill-script.ts";

const SCRIPT = scriptArgs("do-item/pr-plan");

let dir: string;
let repo: string;
let bin: string;

function gitRun(cwd: string, args: string[]): void {
  const r = Bun.spawnSync([requireUnshimmedGit(), ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0, `git ${args.join(" ")}`);
}

function writeFiles(
  root: string,
  files: Record<string, string | Buffer>,
): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
}

function runOpen(extra: string[] = []) {
  const r = Bun.spawnSync([process.execPath, ...SCRIPT, "open", ...extra], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      JIG_USER_LAYER: "off",
      JIG_OVERLAY: "",
    },
  });
  return {
    exitCode: r.exitCode,
    stdout: r.stdout.toString("utf8"),
    stderr: r.stderr.toString("utf8"),
  };
}

function commitToMain(files: Record<string, string>, msg = "base"): void {
  writeFiles(repo, files);
  gitRun(repo, ["add", "-A"]);
  gitRun(repo, ["commit", "-q", "-m", msg]);
  gitRun(repo, ["push", "-q", "origin", "main"]);
}

function setupFakeGh(): void {
  const script = [
    "#!/bin/sh",
    `case "$1 $2" in`,
    `  "api repos/{owner}/{repo}") echo '{"allow_squash_merge":true,"delete_branch_on_merge":true}' ;;`,
    `  "pr list") echo '[]' ;;`,
    `  *) echo "unexpected gh $*" >&2; exit 3 ;;`,
    "esac",
  ].join("\n");
  writeFakeProgram(join(bin, "gh"), `${script}\n`);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pr-plan-instructions-"));
  const bare = join(dir, "remote.git");
  repo = join(dir, "repo");
  bin = join(dir, "bin");
  mkdirSync(bare, { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });
  setupFakeGh();

  gitRun(bare, ["init", "-q", "--bare", "-b", "main"]);
  gitRun(repo, ["init", "-q", "-b", "main"]);
  gitRun(repo, ["config", "user.email", "test@example.com"]);
  gitRun(repo, ["config", "user.name", "Test"]);
  gitRun(repo, ["remote", "add", "origin", bare]);
  commitToMain({ "README.md": "start\n" }, "init");
  gitRun(repo, ["remote", "set-head", "origin", "main"]);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("do-item pr-plan base-commit templates and pull_requests.instructions", () => {
  it("reads template and pull_requests.instructions from the base commit, not the PR branch", () => {
    commitToMain({
      ".config/jig.yaml":
        "repository:\n  base_branch: main\nissue_tracker:\n  adapter: linear\npull_requests:\n  instructions: docs/base-instructions.md\n",
      ".github/PULL_REQUEST_TEMPLATE/base-only.md": "## Base Template\n",
      "docs/base-instructions.md": "Mention migration impact and rollback.\n",
    });

    gitRun(repo, ["checkout", "-q", "-b", "eng-1-change"]);
    rmSync(join(repo, ".github/PULL_REQUEST_TEMPLATE/base-only.md"));
    writeFiles(repo, {
      ".config/jig.yaml":
        "repository:\n  base_branch: main\nissue_tracker:\n  adapter: linear\npull_requests:\n  instructions: docs/branch-instructions.md\n",
      ".github/pull_request_template.md": "## Branch Template\n",
      "docs/branch-instructions.md": "Branch override instructions.\n",
      "src/app.ts": "export const x = 1;\n",
    });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-q", "-m", "feat: change"]);

    const jsonRes = runOpen(["--issue", "ENG-1", "--json"]);
    expectSpawnExit(jsonRes, 0, "pr-plan open --json");
    const plan = JSON.parse(jsonRes.stdout);
    expect(plan.body.templates).toEqual([
      ".github/PULL_REQUEST_TEMPLATE/base-only.md",
    ]);
    expect(plan.body.baseCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(plan.body.templateContents).toEqual([
      {
        path: ".github/PULL_REQUEST_TEMPLATE/base-only.md",
        content: "## Base Template\n",
      },
    ]);
    expect(plan.body.instructions).toEqual({
      path: "docs/base-instructions.md",
      content: "Mention migration impact and rollback.\n",
    });
    expect(plan.warnings).toEqual([]);

    const textRes = runOpen(["--issue", "ENG-1"]);
    expectSpawnExit(textRes, 0, "pr-plan open");
    expect(textRes.stdout).toContain("base commit:");
    expect(textRes.stdout).toContain("instructions: docs/base-instructions.md");
    expect(textRes.stdout).toContain("Mention migration impact and rollback.");
    expect(textRes.stdout).not.toContain("Branch override instructions.");
  });

  it("leaves output unchanged when both template and pull_requests.instructions are absent", () => {
    gitRun(repo, ["checkout", "-q", "-b", "eng-2-plain"]);
    writeFiles(repo, { "src/a.ts": "export const a = 1;\n" });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-q", "-m", "feat: plain"]);

    const res = runOpen(["--issue", "#2", "--json"]);
    expectSpawnExit(res, 0);
    const plan = JSON.parse(res.stdout);
    expect(plan.body).toEqual({ templates: [], issueLink: "Refs #2" });
    expect(plan.warnings).toEqual([]);
  });

  it.each([
    { labels: ["manual-ops"], description: "", link: "Refs #12" },
    {
      labels: [],
      description: "## Operator checklist\n\n- [ ] Verify rollout",
      link: "Refs #12",
    },
    {
      labels: [],
      description: "## Operator checklist\n\n- [x] Verify rollout",
      link: "Closes #12",
    },
    { labels: [], description: "", link: "Closes #12" },
    { labels: [], description: undefined, link: "Refs #12" },
    { labels: [], description: null, link: "Refs #12" },
    { labels: [], description: ["- [ ] Verify"], link: "Refs #12" },
  ])(
    "applies the operator-step close rule to the issue snapshot ($link)",
    ({ labels, description, link }) => {
      const file = join(repo, "issue.json");
      writeFileSync(
        file,
        JSON.stringify({ identifier: "#12", labels, description }),
      );
      const r = runOpen(["--issue", "#12", "--issue-json", file, "--json"]);
      expectSpawnExit(r, 0, "pr-plan open");
      expect(JSON.parse(r.stdout).body.issueLink).toBe(link);
    },
  );

  it("refuses symlinked templates and symlinked or oversized instructions and templates", () => {
    writeFiles(repo, {
      ".config/jig.yaml":
        "repository:\n  base_branch: main\nissue_tracker:\n  adapter: linear\npull_requests:\n  instructions: docs/link.md\n",
      "secret.md": "SECRET\n",
      ".github/PULL_REQUEST_TEMPLATE/bug.md": "## Bug\n",
      ".github/PULL_REQUEST_TEMPLATE/feat.md": "## Feature\n",
      ".github/PULL_REQUEST_TEMPLATE/latin.md": Buffer.from([0x52, 0xe9]),
      ".github/PULL_REQUEST_TEMPLATE/huge.md": `${"h".repeat(PR_GUIDANCE_MAX_BYTES + 10)}\n`,
    });
    mkdirSync(join(repo, "docs"), { recursive: true });
    symlinkSync("../secret.md", join(repo, ".github/pull_request_template.md"));
    symlinkSync(
      "../../secret.md",
      join(repo, ".github/PULL_REQUEST_TEMPLATE/evil.md"),
    );
    symlinkSync("../secret.md", join(repo, "docs/link.md"));
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-q", "-m", "base with symlinks"]);
    gitRun(repo, ["push", "-q", "origin", "main"]);

    gitRun(repo, ["checkout", "-q", "-b", "eng-3-links"]);
    writeFiles(repo, { "src/b.ts": "export const b = 1;\n" });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-q", "-m", "feat: b"]);

    const res = runOpen(["--issue", "ENG-3", "--json"]);
    expectSpawnExit(res, 0);
    const plan = JSON.parse(res.stdout);
    expect(plan.body.templates).toEqual([
      ".github/PULL_REQUEST_TEMPLATE/bug.md",
      ".github/PULL_REQUEST_TEMPLATE/feat.md",
    ]);
    expect(plan.body.instructions).toBeUndefined();
    expect(plan.warnings.join("\n")).toContain("refused");
    expect(plan.warnings.join("\n")).toContain("huge.md");
    expect(plan.warnings.join("\n")).toContain("latin.md was refused");
    expect(plan.warnings).toContain(
      "pull-request template .github/pull_request_template.md: a symbolic link or submodule is not read",
    );

    // Oversized instructions file at base commit
    gitRun(repo, ["checkout", "-q", "main"]);
    rmSync(join(repo, "docs/link.md"));
    commitToMain(
      {
        ".config/jig.yaml":
          "repository:\n  base_branch: main\nissue_tracker:\n  adapter: linear\npull_requests:\n  instructions: docs/big.md\n",
        "docs/big.md": `${"z".repeat(PR_GUIDANCE_MAX_BYTES + 10)}\n`,
      },
      "oversized instructions",
    );
    gitRun(repo, ["checkout", "-q", "-b", "eng-4-big"]);
    writeFiles(repo, { "src/c.ts": "export const c = 1;\n" });
    gitRun(repo, ["add", "-A"]);
    gitRun(repo, ["commit", "-q", "-m", "feat: c"]);

    const bigRes = runOpen(["--issue", "ENG-4", "--json"]);
    expectSpawnExit(bigRes, 0);
    const bigPlan = JSON.parse(bigRes.stdout);
    expect(bigPlan.body.instructions).toBeUndefined();
    expect(bigPlan.warnings.join("\n")).toContain("exceeds");
  });

  it("warns when the remote-tracking base ref cannot be resolved", async () => {
    const { readBasePrBodyGuidance } = await import(
      "../../../../packages/harness/src/skills/do-item/lib/pr-instructions.ts"
    );
    const warnings: string[] = [];
    const body = await readBasePrBodyGuidance(
      repo,
      "origin",
      "no-such-base",
      warnings,
    );
    expect(body.templates).toEqual([]);
    expect(body.baseCommit).toBeUndefined();
    expect(warnings.join("\n")).toContain(
      "could not resolve origin/no-such-base",
    );
  });
});
