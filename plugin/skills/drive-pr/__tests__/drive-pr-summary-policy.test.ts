/**
 * drive-pr suite: the summary reader in a standalone call. A person's status
 * gate and standalone summary enumeration have no driver-exported
 * `$DRIVE_PR_POLICY_BASE`, so the reader resolves the pull request's
 * base-branch policy commit itself and reads `review.draft_skipping_reviewers`
 * from the base branch rather than failing closed; and the
 * `--configured-reviewer-only` CLI fast path reads a named draft-skipping
 * reviewer's review-body summary-only findings before reporting nothing.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { scriptArgv } from "../../../../lib/test-helpers/script-argv.ts";
import {
  binDir,
  type Fixture,
  gitCleanEnv,
  makeScratchRepo,
  SCRIPTS,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { realGitForShell } from "./round-plan-fixtures.ts";

useDrivePrSuite();

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: gitCleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0);
  return r.stdout.toString().trim();
}

function commitFile(cwd: string, name: string, text: string): string {
  mkdirSync(dirname(join(cwd, name)), { recursive: true });
  writeFileSync(join(cwd, name), text);
  git(cwd, "add", name);
  git(cwd, "commit", "-qm", `edit ${name}`, "--no-verify");
  return git(cwd, "rev-parse", "HEAD");
}

/**
 * A scratch repository whose base branch `develop` holds `baseConfig` and
 * whose `origin` is the fixture pull request's repository
 * (`example-org/example-repo`), with a fake `git` answering its fetch URL.
 * `develop` is both remote's `HEAD` and the clone's remote-tracking default.
 */
function policyRepo(
  name: string,
  baseConfig: string,
): { dir: string; base: string; gitBinDir: string } {
  const repo = makeScratchRepo(name);
  const base = commitFile(repo.dir, ".config/jig.yaml", baseConfig);
  const remote = `${repo.dir}-remote.git`;
  git(repo.dir, "init", "-q", "--bare", remote);
  git(repo.dir, "push", "-q", remote, `${base}:refs/heads/develop`);
  git(remote, "symbolic-ref", "HEAD", "refs/heads/develop");
  git(repo.dir, "remote", "add", "origin", remote);
  git(repo.dir, "update-ref", "refs/remotes/origin/develop", base);
  git(
    repo.dir,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/develop",
  );
  const gitBinDir = `${repo.dir}-gitbin`;
  mkdirSync(gitBinDir, { recursive: true });
  writeFakeProgram(
    join(gitBinDir, "git"),
    `#!/usr/bin/env sh
if [ "\${*#*remote get-url }" = "origin" ]; then
  echo https://github.com/example-org/example-repo.git
  exit 0
fi
exec "${realGitForShell()}" "$@"
`,
  );
  return { dir: repo.dir, base, gitBinDir };
}

/**
 * The environment of a standalone call: no `$DRIVE_PR_TARGET`, no
 * `$DRIVE_PR_POLICY_BASE`, and no `JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS`
 * fallback or overlay naming an AI reviewer — only the base branch's policy
 * can answer `review.draft_skipping_reviewers`.
 */
function standaloneEnv(
  gitBinDir: string,
  fixtures: string,
  stateDir: string,
): Record<string, string> {
  return {
    ...gitCleanEnv(),
    PATH: `${gitBinDir}${delimiter}${binDir}${delimiter}${process.env.PATH}`,
    DRIVE_PR_FIXTURES: fixtures,
    DRIVE_PR_STATE_DIR: stateDir,
    JIG_OVERLAY: "",
    JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS: "",
  };
}

function summaryFindings(
  repo: { dir: string; gitBinDir: string },
  fixture: Fixture,
  flags: string[],
) {
  const { dir, stateDir } = writeFixture(fixture, repo.dir);
  const r = Bun.spawnSync(
    scriptArgv(join(SCRIPTS, "summary-findings.ts"), "999", "--json", ...flags),
    {
      cwd: repo.dir,
      env: standaloneEnv(repo.gitBinDir, dir, stateDir),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    exitCode: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
  };
}

function summaryFindingsGate(
  repo: { dir: string; gitBinDir: string },
  fixture: Fixture,
) {
  const { dir, stateDir } = writeFixture(fixture, repo.dir);
  const r = Bun.spawnSync(
    scriptArgv(join(SCRIPTS, "drive-status.ts"), "999", "--json", "--once"),
    {
      cwd: repo.dir,
      env: standaloneEnv(repo.gitBinDir, dir, stateDir),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const report =
    r.stdout.toString().trim() === ""
      ? {}
      : (JSON.parse(r.stdout.toString()) as Record<string, unknown>);
  return {
    exitCode: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
    state: String(report.state ?? ""),
    reason: String(report.reason ?? ""),
  };
}

describe("the summary reader in a standalone call", () => {
  it("status gate resolves the base-branch policy before requiring the reviewer list", () => {
    const repo = policyRepo(
      "standalone-status-policy",
      "review:\n  draft_skipping_reviewers: []\n",
    );
    const fixture: Fixture = {
      threads: [],
      head: repo.base,
      base: repo.base,
      reviewedSha: repo.base,
    };
    const r = summaryFindingsGate(repo, fixture);
    expectSpawnExit(r, 3, "the base policy resolves for a standalone gate");
    expect(r.state).toBe("CONVERGED");
    expect(r.stderr).not.toContain(
      "review.draft_skipping_reviewers cannot be read",
    );
  }, 30_000);

  it("standalone summary enumeration resolves the base-branch policy before requiring the reviewer list", () => {
    const repo = policyRepo(
      "standalone-summary-policy",
      "review:\n  draft_skipping_reviewers: []\n",
    );
    const r = summaryFindings(repo, { threads: [], reviewedSha: null }, []);
    expectSpawnExit(
      r,
      0,
      "the base policy resolves for a standalone enumeration",
    );
    expect(JSON.parse(r.stdout).total).toBe(0);
    expect(r.stderr).not.toContain(
      "review.draft_skipping_reviewers cannot be read",
    );
  }, 30_000);

  it("reads a named draft-skipping reviewer's review-body findings before the drive's fast path reports none", () => {
    const body = readFileSync(
      join(
        import.meta.dir,
        "fixtures",
        "coderabbit",
        "current-outside-diff.md",
      ),
      "utf8",
    );
    const repo = policyRepo(
      "standalone-named-reviewer",
      "review:\n  draft_skipping_reviewers: [coderabbitai]\n",
    );
    const r = summaryFindings(
      repo,
      {
        threads: [],
        reviewedSha: null,
        reviews: [
          {
            id: 1,
            user: { login: "coderabbitai[bot]" },
            state: "COMMENTED",
            commit_id: repo.base,
            submitted_at: "2026-11-11T09:04:00Z",
            body,
          },
        ],
      },
      ["--configured-reviewer-only"],
    );
    expectSpawnExit(r, 0, "the named reviewer's review body is read");
    const report = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(report.total).toBe(2);
    expect((report.unaddressed as string[]).length).toBe(2);
  }, 30_000);
});
