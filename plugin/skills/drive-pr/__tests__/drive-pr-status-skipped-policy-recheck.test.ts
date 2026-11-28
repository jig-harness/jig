/**
 * drive-pr suite: terminal revalidation for unstamped current-head skip
 * notices. Confirms that both snapshots must carry and match the resolved
 * base branch identity, and that a mid-evaluation change to the live reviewed
 * policy (or to a stack's integration bound) triggers a retry instead of
 * converging on stale exclusions.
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

function skipNotice(head: string): string {
  return [
    "<!-- ai-review-skip-notice -->",
    "> [!WARNING]",
    `> **Review did not run** for push \`${head.slice(0, 12)}\` — skipped: empty diff (nothing to review after excludes). A green check on this run does not mean the push was reviewed.`,
    "<!-- /ai-review-skip-notice -->",
  ].join("\n");
}

function addUnstampedSkip(dir: string, head: string): void {
  const path = join(dir, "issue-comments.json");
  const comments = JSON.parse(readFileSync(path, "utf8")) as Array<{
    id: number;
    body: string;
    user: { login: string };
    author_association: string;
    updated_at: string;
  }>;
  const last = comments.at(-1);
  comments.push({
    id: 7000 + comments.length,
    body: `<!-- ai-code-review -->\n${skipNotice(head)}`,
    user: { login: "example-review[bot]" },
    author_association: "NONE",
    updated_at: last?.updated_at ?? new Date().toISOString(),
  });
  writeFileSync(path, JSON.stringify(comments));
}

function setPrBaseRef(dir: string, baseRefName: string): void {
  const path = join(dir, "pr-view.json");
  const doc = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  doc.baseRefName = baseRefName;
  writeFileSync(path, JSON.stringify(doc));
}

function setupRepo(name: string, baseConfig: string) {
  const repo = makeScratchRepo(name);
  commitFile(repo.dir, "feature.txt", "one\ntwo\nthree\n");
  git(repo.dir, "checkout", "-q", "-b", "feature");
  commitFile(repo.dir, "feature.txt", "one\nTWO\nthree\n");
  git(repo.dir, "checkout", "-q", "main");
  commitFile(repo.dir, "base.txt", "from the base\n");
  commitFile(repo.dir, ".config/jig.yaml", baseConfig);
  const base = git(repo.dir, "rev-parse", "HEAD");
  git(repo.dir, "checkout", "-q", "feature");
  git(repo.dir, "merge", "-q", "--no-ff", "--no-edit", "main");
  const head = git(repo.dir, "rev-parse", "HEAD");
  git(repo.dir, "checkout", "-q", "--detach", head);
  return { dir: repo.dir, base, head };
}

function withPolicyRemote(
  repoDir: string,
  branches: Record<string, string>,
  mutateAfter?: { ref: string; nextCommit: string; afterHits?: number },
): { remote: string; gitBinDir: string } {
  const remote = `${repoDir}-remote.git`;
  git(repoDir, "init", "-q", "--bare", remote);
  for (const [branch, sha] of Object.entries(branches)) {
    git(repoDir, "push", "-q", remote, `${sha}:refs/heads/${branch}`);
    git(repoDir, "update-ref", `refs/remotes/origin/${branch}`, sha);
  }
  git(remote, "symbolic-ref", "HEAD", "refs/heads/develop");
  git(repoDir, "remote", "add", "origin", remote);
  git(
    repoDir,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/develop",
  );
  const gitBinDir = `${repoDir}-gitbin`;
  mkdirSync(gitBinDir, { recursive: true });
  const realGit = realGitForShell();
  const counter = join(gitBinDir, "ls-remote-hits");
  const afterHits = mutateAfter?.afterHits ?? 1;
  const mutateBlock = mutateAfter
    ? `if echo "$*" | grep -q "ls-remote.*${mutateAfter.ref}"; then
  "${realGit}" "$@"
  rc=$?
  n=$(cat "${counter}" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "${counter}"
  if [ "$n" -eq ${afterHits} ]; then
    "${realGit}" --git-dir="${remote}" update-ref "${mutateAfter.ref}" "${mutateAfter.nextCommit}"
  fi
  exit $rc
fi
`
    : "";
  writeFakeProgram(
    join(gitBinDir, "git"),
    `#!/usr/bin/env sh
if [ "\${*#*remote get-url }" = "origin" ]; then
  echo https://github.com/example-org/example-repo.git
  exit 0
fi
${mutateBlock}exec "${realGit}" "$@"
`,
  );
  return { remote, gitBinDir };
}

async function runGate(
  tree: string,
  fixture: Fixture,
  pathDirs: string[],
  edit?: (dir: string) => void,
) {
  const { dir, stateDir } = writeFixture(fixture, tree);
  edit?.(dir);
  const proc = Bun.spawn(
    scriptArgv(join(SCRIPTS, "drive-status.ts"), "999", "--json", "--once"),
    {
      cwd: tree,
      env: {
        ...gitCleanEnv(),
        PATH: `${[...pathDirs, binDir, process.env.PATH].join(delimiter)}`,
        DRIVE_PR_FIXTURES: dir,
        DRIVE_PR_STATE_DIR: stateDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const report = stdout.trim() === "" ? {} : JSON.parse(stdout);
  return {
    stdout,
    stderr,
    exitCode,
    state: String(report.state ?? ""),
    reason: String(report.reason ?? ""),
  };
}

function closingSnapshotGhWrapper(
  rootDir: string,
  closingBaseRef: string | null,
): string {
  const wrapDir = join(rootDir, `gh-wrap-${closingBaseRef ?? "null"}`);
  mkdirSync(wrapDir, { recursive: true });
  const replacement =
    closingBaseRef === null ? "null" : JSON.stringify(closingBaseRef);
  writeFakeProgram(
    join(wrapDir, "gh"),
    `#!/usr/bin/env bash
out=$("${join(binDir, "gh")}" "$@")
rc=$?
if [ $rc -ne 0 ]; then
  printf '%s' "$out"
  exit $rc
fi
for arg in "$@"; do
  if [ "$arg" = "X-Drive-Pr-Caller: still-on-head" ]; then
    hdr=$(printf '%s' "$out" | sed '/^\\r\\?$/q')
    body=$(printf '%s' "$out" | sed '1,/^\\r\\?$/d')
    patched=$(printf '%s' "$body" | jq -c '.base.ref = ${replacement}')
    printf '%s\\n%s' "$hdr" "$patched"
    exit 0
  fi
done
printf '%s' "$out"
`,
  );
  return wrapDir;
}

describe("drive-status.ts unstamped skip terminal policy and branch revalidation", () => {
  it("refuses to certify an unstamped skip when the opening snapshot omits the base branch name", async () => {
    const repo = setupRepo(
      "unstamped-opening-no-baseref",
      "review:\n  skip_excluded_paths: [feature.txt]\n",
    );
    const { gitBinDir } = withPolicyRemote(repo.dir, { develop: repo.base });
    const result = await runGate(
      repo.dir,
      {
        threads: [],
        head: repo.head,
        base: repo.base,
        reviewedSha: null,
        baseRefNameMissing: true,
      },
      [gitBinDir],
      (dir) => addUnstampedSkip(dir, repo.head),
    );
    expectSpawnExit(result, 22);
    expect(result.state).toBe("REVIEW_SKIPPED");
    expect(result.reason).toContain("carried no base branch name");
  }, 15_000);

  it("rejects convergence when the closing snapshot omits base.ref or retargets to another branch at the same SHA", async () => {
    const repo = setupRepo(
      "unstamped-closing-baseref-race",
      "review:\n  skip_excluded_paths: [feature.txt]\n",
    );
    const { gitBinDir } = withPolicyRemote(repo.dir, { develop: repo.base });
    const fixture: Fixture = {
      threads: [],
      head: repo.head,
      base: repo.base,
      reviewedSha: null,
    };

    const missing = await runGate(
      repo.dir,
      fixture,
      [closingSnapshotGhWrapper(repo.dir, null), gitBinDir],
      (dir) => addUnstampedSkip(dir, repo.head),
    );
    expectSpawnExit(missing, 1);
    expect(missing.state).toBe("INDETERMINATE");
    expect(missing.reason).toContain("base branch name");

    const retargeted = await runGate(
      repo.dir,
      fixture,
      [closingSnapshotGhWrapper(repo.dir, "other-branch"), gitBinDir],
      (dir) => addUnstampedSkip(dir, repo.head),
    );
    expectSpawnExit(retargeted, 4);
    expect(retargeted.state).toBe("HEAD_MOVED");
    expect(retargeted.reason).toContain("base branch changed");
  }, 15_000);

  it("retries instead of converging when the remote revokes an exclusion mid-evaluation while the forge snapshot lags", async () => {
    const repo = setupRepo(
      "unstamped-mid-eval-revocation",
      "review:\n  skip_excluded_paths: [feature.txt]\n",
    );
    git(repo.dir, "checkout", "-q", "main");
    const revoked = commitFile(
      repo.dir,
      ".config/jig.yaml",
      "review:\n  skip_excluded_paths: []\n",
    );
    git(repo.dir, "checkout", "-q", "--detach", repo.head);
    const { gitBinDir } = withPolicyRemote(
      repo.dir,
      { develop: repo.base },
      { ref: "refs/heads/develop", nextCommit: revoked },
    );
    // Ensure the remote object database holds the revoked commit for the second fetch.
    git(
      repo.dir,
      "push",
      "-q",
      `${repo.dir}-remote.git`,
      `${revoked}:refs/heads/revoked-holder`,
    );

    const result = await runGate(
      repo.dir,
      { threads: [], head: repo.head, base: repo.base, reviewedSha: null },
      [gitBinDir],
      (dir) => addUnstampedSkip(dir, repo.head),
    );
    expectSpawnExit(result, 4);
    expect(result.state).toBe("HEAD_MOVED");
    expect(result.reason).toContain("reviewed policy changed");
  }, 15_000);

  it("retries instead of converging when a stacked PR's integration bound revokes an exclusion mid-evaluation", async () => {
    const repo = setupRepo(
      "unstamped-stack-bound-revocation",
      "review:\n  skip_excluded_paths: [feature.txt]\n",
    );
    git(repo.dir, "checkout", "-q", "main");
    const revokedBound = commitFile(
      repo.dir,
      ".config/jig.yaml",
      "review:\n  skip_excluded_paths: []\n",
    );
    git(repo.dir, "checkout", "-q", "--detach", repo.head);
    // PR targets `stack-base` (unchanged); integration bound `develop` moves mid-evaluation
    // after the opening resolvePolicyBase finishes its two reads of `develop`
    // (declaredIntegrationBranch + integrationBound).
    const { gitBinDir } = withPolicyRemote(
      repo.dir,
      { develop: repo.base, "stack-base": repo.base },
      { ref: "refs/heads/develop", nextCommit: revokedBound, afterHits: 2 },
    );
    git(
      repo.dir,
      "push",
      "-q",
      `${repo.dir}-remote.git`,
      `${revokedBound}:refs/heads/revoked-holder`,
    );

    const result = await runGate(
      repo.dir,
      { threads: [], head: repo.head, base: repo.base, reviewedSha: null },
      [gitBinDir],
      (dir) => {
        setPrBaseRef(dir, "stack-base");
        addUnstampedSkip(dir, repo.head);
      },
    );
    expectSpawnExit(result, 4);
    expect(result.state).toBe("HEAD_MOVED");
    expect(result.reason).toContain("reviewed policy changed");
  }, 15_000);
});
