/**
 * base-sync.test.ts — the "is this round already pushing?" precondition.
 *
 * Fixture-driven through `alreadyPushing`'s injected `GitRunner` seam, the
 * same shape `base-drift.test.ts` uses for `probeBaseDrift`. The property
 * worth pinning is the fail-CLOSED contract: a genuine read failure —
 * `git status` or `git rev-parse HEAD` erroring, or no `headRefOid` to
 * compare against — must come back as `ok: false`, never silently coerced
 * into `pushing: true` or `pushing: false`.
 * Widening either guess back in is exactly the merge-condition regression
 * this test exists to catch.
 */

import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  alreadyPushing,
  type GhRunner,
  resolveReadReason,
  verifyStillCurrent,
  worktreeClean,
} from "../../../packages/harness/src/skills/drive-pr/base-sync.ts";
import type { GitRunner } from "../../../plugin/shared/drive/base-drift.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";

const BASE_SYNC = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/base-sync.ts",
);

// Prefix-scrubbed rather than enumerated — the convention
// verification-fit.test.ts, triage-thread.test.ts and
// reconcile-replied-threads.test.ts already use: a
// leaked `GIT_DIR`/`GIT_WORK_TREE` pair (a lefthook hook exports both) would
// otherwise reach these subprocesses regardless of what `base-sync.ts` itself
// happens to scrub internally, which is not a fact either spawn below should
// have to rely on to be correct.
function scrubbedGitEnv(
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || v === undefined) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

interface Answers {
  status?: { code: number; stdout: string };
  revParse?: { code: number; stdout: string };
}

function fakeGit(a: Answers): GitRunner {
  return (args) => {
    const sub = args[2] ?? "";
    if (sub === "status") {
      return Promise.resolve(a.status ?? { code: 0, stdout: "" });
    }
    if (sub === "rev-parse") {
      return Promise.resolve(a.revParse ?? { code: 0, stdout: "deadbeef\n" });
    }
    return Promise.resolve({ code: 1, stdout: "" });
  };
}

describe("alreadyPushing", () => {
  it("reads uncommitted changes as pushing, without needing headOid", async () => {
    const git = fakeGit({ status: { code: 0, stdout: " M foo.ts\n" } });
    expect(await alreadyPushing(git, "/repo", "")).toEqual({
      ok: true,
      pushing: true,
    });
  });

  it("reads a clean tree exactly at the PR head as nothing to piggyback", async () => {
    const git = fakeGit({ revParse: { code: 0, stdout: "deadbeef\n" } });
    expect(await alreadyPushing(git, "/repo", "deadbeef")).toEqual({
      ok: true,
      pushing: false,
    });
  });

  it("reads a clean tree ahead of the PR head as pushing", async () => {
    const git = fakeGit({ revParse: { code: 0, stdout: "newlocalsha\n" } });
    expect(await alreadyPushing(git, "/repo", "deadbeef")).toEqual({
      ok: true,
      pushing: true,
    });
  });

  it("refuses rather than guessing when git status fails to run", async () => {
    const git = fakeGit({ status: { code: 1, stdout: "" } });
    const r = await alreadyPushing(git, "/repo", "deadbeef");
    expect(r.ok).toBe(false);
  });

  it("refuses rather than guessing when the PR reports no headRefOid", async () => {
    const git = fakeGit({});
    const r = await alreadyPushing(git, "/repo", "");
    expect(r.ok).toBe(false);
  });

  it("refuses rather than guessing when git rev-parse HEAD fails to run", async () => {
    const git = fakeGit({ revParse: { code: 1, stdout: "" } });
    const r = await alreadyPushing(git, "/repo", "deadbeef");
    expect(r.ok).toBe(false);
  });

  it("refuses rather than guessing when git rev-parse HEAD returns nothing", async () => {
    const git = fakeGit({ revParse: { code: 0, stdout: "" } });
    const r = await alreadyPushing(git, "/repo", "deadbeef");
    expect(r.ok).toBe(false);
  });

  // Same hardening, same reason as worktreeClean's own pin below: a plain
  // `git status --porcelain` can read real uncommitted state as clean
  // depending on ambient `status.showUntrackedFiles`/submodule config.
  it("always passes --untracked-files=normal and --ignore-submodules=none", async () => {
    const calls: string[][] = [];
    const git: GitRunner = (args) => {
      calls.push(args);
      return Promise.resolve({ code: 0, stdout: "" });
    };
    await alreadyPushing(git, "/repo", "deadbeef");
    const statusCall = calls.find((c) => c[2] === "status");
    expect(statusCall).toEqual(
      expect.arrayContaining([
        "--untracked-files=normal",
        "--ignore-submodules=none",
      ]),
    );
  });
});

describe("worktreeClean", () => {
  // Pins the fix for this gap: `HEAD` matching its pre-merge value is not proof
  // the WORKTREE is restored — a hook-created or merge-driver-produced
  // untracked file survives both `git merge --abort` and `git reset --hard`.
  // This is the check `atPreMergeHead()` runs after confirming `HEAD`, so it
  // must fail closed on both a dirty status and an unreadable one.
  it("is true when git status --porcelain reports nothing", async () => {
    const git = fakeGit({ status: { code: 0, stdout: "" } });
    expect(await worktreeClean(git, "/repo")).toBe(true);
  });

  it("is false when an untracked leftover file survives restoration", async () => {
    const git = fakeGit({ status: { code: 0, stdout: "?? leftover.txt\n" } });
    expect(await worktreeClean(git, "/repo")).toBe(false);
  });

  it("is false, not true, when git status itself fails to run", async () => {
    const git = fakeGit({ status: { code: 1, stdout: "" } });
    expect(await worktreeClean(git, "/repo")).toBe(false);
  });

  // Pins the hardening itself, not just its effect on a fixture already
  // primed to answer 'clean' either way: `status.showUntrackedFiles=no` or a
  // `submodule.<name>.ignore` setting can make a plain `git status
  // --porcelain` read real state as clean depending on ambient config this
  // test cannot see — `--untracked-files=normal`/`--ignore-submodules=none`
  // must be passed on every call so the read is config-independent.
  it("always passes --untracked-files=normal and --ignore-submodules=none", async () => {
    const calls: string[][] = [];
    const git: GitRunner = (args) => {
      calls.push(args);
      return Promise.resolve({ code: 0, stdout: "" });
    };
    await worktreeClean(git, "/repo");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        "--untracked-files=normal",
        "--ignore-submodules=none",
      ]),
    );
  });
});

describe("resolveReadReason", () => {
  // An unfetched measurement must outrank a positive verdict regardless of WHAT
  // the (unreliable) verdict happened to compute — a stale `origin/<base>` can
  // look `in-sync` or `no-overlap` and still be wrong (the old `main()` control
  // flow returned `in-sync`/`no-overlap` before ever checking `fetched`).
  it("reports fetch-failed over an in-sync verdict", () => {
    expect(resolveReadReason(false, "in-sync", false, false)).toBe(
      "fetch-failed",
    );
  });

  it("reports fetch-failed over a no-overlap verdict, forced or not", () => {
    expect(resolveReadReason(false, "no-overlap", false, false)).toBe(
      "fetch-failed",
    );
    expect(resolveReadReason(false, "no-overlap", false, true)).toBe(
      "fetch-failed",
    );
  });

  it("reports fetch-failed over an overlapping verdict too", () => {
    expect(resolveReadReason(false, "overlapping", false, false)).toBe(
      "fetch-failed",
    );
  });

  it("--check always reports check-only, fetched or not", () => {
    expect(resolveReadReason(true, "in-sync", false, false)).toBe("check-only");
    expect(resolveReadReason(true, "overlapping", true, false)).toBe(
      "check-only",
    );
  });

  it("reports the real verdict once the fetch succeeded", () => {
    expect(resolveReadReason(false, "in-sync", true, false)).toBe("in-sync");
    expect(resolveReadReason(false, "no-overlap", true, false)).toBe(
      "no-overlap",
    );
  });

  it("defers to the caller (null) on a fetched, forced no-overlap or any overlapping verdict", () => {
    expect(resolveReadReason(false, "no-overlap", true, true)).toBeNull();
    expect(resolveReadReason(false, "overlapping", true, false)).toBeNull();
    expect(resolveReadReason(false, "overlapping", true, true)).toBeNull();
  });
});

describe("verifyStillCurrent", () => {
  // Pins the fix for this TOCTOU gap: liveness and checkout identity are read
  // once, well before the fetch and the tree-lock wait (documented as
  // potentially five minutes) — this is the re-check `main()` runs immediately
  // before `git merge`, and it must fail closed on every one of liveness,
  // branch identity and ancestry independently, without ever guessing "still
  // current" on an unreadable answer.

  interface StillCurrentAnswers {
    prView?: { code: number; stdout: string };
    revParse?: { code: number; stdout: string };
    mergeBase?: { code: number; stdout: string };
  }

  function fakeGh(a: StillCurrentAnswers): GhRunner {
    return (args) => {
      if (args[0] === "pr" && args[1] === "view") {
        return Promise.resolve(
          a.prView ?? { code: 0, stdout: JSON.stringify({ state: "OPEN" }) },
        );
      }
      return Promise.resolve({ code: 1, stdout: "" });
    };
  }

  function fakeStillCurrentGit(a: StillCurrentAnswers): GitRunner {
    return (args) => {
      const sub = args[2] ?? "";
      if (sub === "rev-parse") {
        return Promise.resolve(
          a.revParse ?? { code: 0, stdout: "feature-branch\n" },
        );
      }
      if (sub === "merge-base") {
        return Promise.resolve(a.mergeBase ?? { code: 0, stdout: "" });
      }
      return Promise.resolve({ code: 1, stdout: "" });
    };
  }

  const HEAD_REF = "feature-branch";
  const HEAD_OID = "deadbeefcafe";

  it("reports ok when the PR is still OPEN and the checkout has not moved", async () => {
    const git = fakeStillCurrentGit({});
    const gh = fakeGh({});
    const r = await verifyStillCurrent(
      git,
      gh,
      "/repo",
      "4279",
      HEAD_REF,
      HEAD_OID,
    );
    expect(r).toEqual({ ok: true });
  });

  it("refuses with exit 5 when the PR closed during the wait", async () => {
    const git = fakeStillCurrentGit({});
    const gh = fakeGh({
      prView: { code: 0, stdout: JSON.stringify({ state: "MERGED" }) },
    });
    const r = await verifyStillCurrent(
      git,
      gh,
      "/repo",
      "4279",
      HEAD_REF,
      HEAD_OID,
    );
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ code: 5 });
  });

  it("refuses rather than guessing when the liveness re-check itself fails to run", async () => {
    const git = fakeStillCurrentGit({});
    const gh = fakeGh({ prView: { code: 1, stdout: "" } });
    const r = await verifyStillCurrent(
      git,
      gh,
      "/repo",
      "4279",
      HEAD_REF,
      HEAD_OID,
    );
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ code: 1 });
  });

  it("refuses rather than guessing on unparseable liveness JSON", async () => {
    const git = fakeStillCurrentGit({});
    const gh = fakeGh({ prView: { code: 0, stdout: "not json" } });
    const r = await verifyStillCurrent(
      git,
      gh,
      "/repo",
      "4279",
      HEAD_REF,
      HEAD_OID,
    );
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ code: 1 });
  });

  it("refuses with exit 2 when the checkout moved to a different branch during the wait", async () => {
    const git = fakeStillCurrentGit({
      revParse: { code: 0, stdout: "someone-elses-branch\n" },
    });
    const gh = fakeGh({});
    const r = await verifyStillCurrent(
      git,
      gh,
      "/repo",
      "4279",
      HEAD_REF,
      HEAD_OID,
    );
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ code: 2 });
  });

  it("refuses rather than guessing when the branch re-read itself fails to run", async () => {
    const git = fakeStillCurrentGit({ revParse: { code: 1, stdout: "" } });
    const gh = fakeGh({});
    const r = await verifyStillCurrent(
      git,
      gh,
      "/repo",
      "4279",
      HEAD_REF,
      HEAD_OID,
    );
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ code: 1 });
  });

  it("refuses with exit 2 when HEAD is no longer at or ahead of the reported head commit", async () => {
    const git = fakeStillCurrentGit({ mergeBase: { code: 1, stdout: "" } });
    const gh = fakeGh({});
    const r = await verifyStillCurrent(
      git,
      gh,
      "/repo",
      "4279",
      HEAD_REF,
      HEAD_OID,
    );
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ code: 2 });
  });
});

describe("--base validation", () => {
  // Both spawn the REAL script against a value that never reaches a real
  // fetch — a stub `gh` stands in for the one outbound call the good path
  // would otherwise make, and its being touched (or not) is what tells the
  // two cases apart. `DRIVE_PR_TARGET`/`DRIVE_PR_WORKTREE` are stripped from
  // the child's env so this test's own outcome does not depend on whether it
  // happens to run inside a live drive-pr session (this file's own repo does,
  // routinely) — an inherited `DRIVE_PR_TARGET` that disagreed with the
  // literal PR number below would refuse before ever reaching the code under
  // test, for an unrelated reason.
  function runBaseSync(args: string[]): {
    exitCode: number | null;
    stderr: string;
    ghCalled: boolean;
  } {
    const probeDir = mkdtempSync(join(tmpdir(), "base-sync-base-flag-"));
    const marker = join(probeDir, "gh-was-called");
    writeFakeProgram(
      join(probeDir, "gh"),
      `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`,
    );
    const env = scrubbedGitEnv({
      PATH: `${probeDir}${delimiter}${process.env.PATH ?? ""}`,
      GH_CALL_TIMEOUT: "1",
    });
    delete env.DRIVE_PR_TARGET;
    delete env.DRIVE_PR_WORKTREE;
    const r = Bun.spawnSync([process.execPath, BASE_SYNC, ...args], { env });
    const ghCalled = existsSync(marker);
    rmSync(probeDir, { recursive: true, force: true });
    return {
      exitCode: r.exitCode,
      stderr: r.stderr.toString(),
      ghCalled,
    };
  }

  // The refspec-injection payload from the reviewer finding this closes:
  // a colon turns `--base`'s value from a
  // branch name into a `git fetch` refspec, which would WRITE
  // `refs/heads/other` locally as a side effect of the fetch this test must
  // never reach.
  //
  it("refuses a refspec-shaped --base before ever calling gh", () => {
    const r = runBaseSync(["--base", "source:refs/heads/other", "999999"]);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("not a valid branch name");
    expect(r.ghCalled).toBe(false);
  });

  it("accepts a plain branch name and proceeds to resolve the PR", () => {
    const r = runBaseSync(["--base", "develop", "999999"]);
    expect(r.stderr).not.toContain("not a valid branch name");
    expect(r.ghCalled).toBe(true);
  });
});

describe("importing base-sync.ts does not run main()", () => {
  // `main()` runs only behind an `import.meta.main` guard, exactly so this
  // file can `import { alreadyPushing }` above without triggering real
  // `git`/`gh` I/O against the TEST RUNNER's own argv. Nothing previously
  // asserted that. A synchronous check of `process.exitCode` right after import
  // is NOT a reliable probe here: `runMain` awaits `main()` and never calls
  // `process.exit()`, so a broken guard's side effects land on a later
  // microtask, well after the importing test file's own synchronous checks
  // would have already run — verified by mutation: forcing the guard true left
  // `bun test` on this file reporting 7/7 pass regardless, proving that shape
  // of probe vacuous. A spawned subprocess is required because `spawnSync`
  // blocks until every pending promise the child created (main()'s included,
  // since it is never unref'd) has settled — the same "spawns no gh" pattern
  // tools/packages/harness/resolve-review-comments/scripts.test.ts uses for its own script
  // family.
  it("spawns no gh and prints nothing to stderr", () => {
    const probeDir = mkdtempSync(join(tmpdir(), "base-sync-import-"));
    const marker = join(probeDir, "gh-was-called");
    writeFakeProgram(
      join(probeDir, "gh"),
      `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`,
    );
    const r = Bun.spawnSync(
      [process.execPath, "-e", `import(${JSON.stringify(BASE_SYNC)})`],
      {
        env: scrubbedGitEnv({
          PATH: `${probeDir}${delimiter}${process.env.PATH ?? ""}`,
          GH_CALL_TIMEOUT: "1",
        }),
      },
    );
    const stderr = r.stderr.toString().slice(0, 400);
    expect({ ghCalled: existsSync(marker), stderr }).toEqual({
      ghCalled: false,
      stderr: "",
    });
    rmSync(probeDir, { recursive: true, force: true });
  });
});

describe("unmerged-path detection distinguishes a hook block from a real conflict", () => {
  // The fix this pins: `MERGE_HEAD`'s
  // mere presence after a failed `git merge` does not by itself prove a
  // content conflict — `githooks(5)`'s `pre-merge-commit` runs after git has
  // already resolved the merge into the index/worktree, and a nonzero exit
  // from it blocks the commit while leaving the identical marker behind.
  // `main()`'s discriminator is `git diff --name-only --diff-filter=U`
  // (empty index = nothing unmerged = not a content conflict). This test
  // exercises REAL git — a stubbed `GitRunner` would only assert this file's
  // own beliefs about git's behavior, not git's actual behavior — to verify
  // the two cases are actually distinguishable by that command, which is the
  // one fact the fix depends on. POSIX-only, the same reason as the other
  // real-git tests in this file: an executable-bit hook script is not how
  // Windows resolves an executable.
  function run(
    cwd: string,
    args: string[],
  ): { code: number | null; stdout: string } {
    const r = Bun.spawnSync(["git", ...args], {
      cwd,
      env: scrubbedGitEnv(),
    });
    return { code: r.exitCode, stdout: r.stdout.toString() };
  }

  function expectMergeBlocked(
    merge: ReturnType<typeof run>,
    label: string,
  ): void {
    expectSpawnExit(
      { exitCode: merge.code, stdout: merge.stdout, stderr: null },
      1,
      label,
    );
  }

  function initRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "base-sync-unmerged-"));
    run(dir, ["init", "-q", "-b", "main"]);
    run(dir, ["config", "user.email", "test@example.com"]);
    run(dir, ["config", "user.name", "Test"]);
    writeFileSync(join(dir, "shared.txt"), "base\n");
    run(dir, ["add", "."]);
    run(dir, ["commit", "-q", "-m", "base"]);
    return dir;
  }

  function unmergedPaths(dir: string): string {
    return run(dir, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim();
  }

  function mergeHeadPresent(dir: string): boolean {
    return run(dir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0;
  }

  it("is empty when a pre-merge-commit hook blocks an otherwise-clean merge", () => {
    const dir = initRepo();
    run(dir, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(dir, "feature-only.txt"), "feature\n");
    run(dir, ["add", "."]);
    run(dir, ["commit", "-q", "-m", "feature"]);
    run(dir, ["checkout", "-q", "main"]);
    writeFileSync(join(dir, "main-only.txt"), "main\n");
    run(dir, ["add", "."]);
    run(dir, ["commit", "-q", "-m", "main-side"]);
    // Git runs a hook by its exact name, with its own shell on Windows.
    writeFileSync(
      join(dir, ".git", "hooks", "pre-merge-commit"),
      "#!/bin/sh\nexit 1\n",
      { mode: 0o755 },
    );

    const merge = run(dir, [
      "merge",
      "--no-ff",
      "--no-edit",
      "-m",
      "merge feature",
      "feature",
    ]);

    expectMergeBlocked(merge, "pre-merge-commit hook");
    expect(mergeHeadPresent(dir)).toBe(true);
    expect(unmergedPaths(dir)).toBe("");

    run(dir, ["merge", "--abort"]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("is non-empty when the merge leaves a real textual conflict", () => {
    const dir = initRepo();
    run(dir, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(dir, "shared.txt"), "feature-change\n");
    run(dir, ["add", "."]);
    run(dir, ["commit", "-q", "-m", "feature"]);
    run(dir, ["checkout", "-q", "main"]);
    writeFileSync(join(dir, "shared.txt"), "main-change\n");
    run(dir, ["add", "."]);
    run(dir, ["commit", "-q", "-m", "main-side"]);

    const merge = run(dir, [
      "merge",
      "--no-ff",
      "--no-edit",
      "-m",
      "merge feature",
      "feature",
    ]);

    expectMergeBlocked(merge, "conflicting merge");
    expect(mergeHeadPresent(dir)).toBe(true);
    expect(unmergedPaths(dir)).toBe("shared.txt");

    run(dir, ["merge", "--abort"]);
    rmSync(dir, { recursive: true, force: true });
  });
});

it.each(["unverified", "advanced after conversion"] as const)(
  "prepareAndMergeBase refuses a guarded merge with a base that is %s",
  (scenario) => {
    const dir = mkdtempSync(join(tmpdir(), "base-sync-order-"));
    try {
      const remote = join(dir, "remote.git");
      const tree = join(dir, "tree");
      mkdirSync(remote, { recursive: true });
      mkdirSync(tree, { recursive: true });
      const gitIn = (cwd: string, args: string[]) => {
        const r = Bun.spawnSync(["git", ...args], {
          cwd,
          env: scrubbedGitEnv(),
          stdout: "pipe",
          stderr: "pipe",
        });
        expectSpawnExit(r, 0, `git ${args.join(" ")}`);
        return r.stdout.toString("utf8").trim();
      };
      gitIn(remote, ["init", "--bare", "-q", "-b", "main"]);
      gitIn(tree, ["init", "-q", "-b", "main"]);
      gitIn(tree, ["config", "user.email", "test@example.com"]);
      gitIn(tree, ["config", "user.name", "Test"]);
      mkdirSync(join(tree, ".config"), { recursive: true });
      writeFileSync(
        join(tree, ".config", "jig.yaml"),
        "changelog:\n  file: CHANGELOG.md\n  format: keep-a-changelog\n",
      );
      writeFileSync(
        join(tree, "package.json"),
        '{\n  "name": "p",\n  "version": "1.2.0"\n}\n',
      );
      writeFileSync(
        join(tree, "CHANGELOG.md"),
        [
          "# Changelog",
          "",
          "## [Unreleased]",
          "",
          "### Changed",
          "",
          "- an earlier docs change",
          "",
          "## [1.2.0] - 2026-01-02",
          "",
          "### Added",
          "",
          "- initial release",
          "",
          "[Unreleased]: https://example.com/r/compare/v1.2.0...HEAD",
          "[1.2.0]: https://example.com/r/compare/v1.1.0...v1.2.0",
          "",
        ].join("\n"),
      );
      gitIn(tree, ["add", "."]);
      gitIn(tree, ["commit", "-q", "-m", "base"]);
      gitIn(tree, ["remote", "add", "origin", remote]);
      gitIn(tree, ["push", "-q", "-u", "origin", "main"]);
      gitIn(tree, ["checkout", "-q", "-b", "feature"]);
      writeFileSync(
        join(tree, "CHANGELOG.md"),
        [
          "# Changelog",
          "",
          "## [Unreleased]",
          "",
          "### Changed",
          "",
          "- an earlier docs change",
          "- Feature entry.",
          "",
          "## [1.2.0] - 2026-01-02",
          "",
          "### Added",
          "",
          "- initial release",
          "",
          "[Unreleased]: https://example.com/r/compare/v1.2.0...HEAD",
          "[1.2.0]: https://example.com/r/compare/v1.1.0...v1.2.0",
          "",
        ].join("\n"),
      );
      gitIn(tree, ["add", "CHANGELOG.md"]);
      gitIn(tree, ["commit", "-q", "-m", "edit changelog directly"]);
      const headBefore = gitIn(tree, ["rev-parse", "HEAD"]);
      const base = gitIn(tree, ["rev-parse", "origin/main"]);
      const shimDir = join(dir, "shim");
      const bin = join(dir, "bin");
      if (scenario === "advanced after conversion") {
        mkdirSync(shimDir);
        mkdirSync(bin);
        writeFileSync(
          join(shimDir, "config.json"),
          JSON.stringify({
            shimDir,
            drivenCommonDir: join(tree, ".git"),
            drivenWorktree: tree,
            drivenPr: "42",
            drivenRemotes: ["origin"],
            tempRoot: null,
          }),
        );
        writeFileSync(
          join(tree, ".git", "hooks", "post-commit"),
          "#!/bin/sh\ntouch .git/base-advanced\n",
          { mode: 0o755 },
        );
        writeFakeProgram(
          join(bin, "gh"),
          `#!/usr/bin/env bun
import { existsSync } from "node:fs";
const oid = existsSync(".git/base-advanced") ? ${JSON.stringify(headBefore)} : ${JSON.stringify(base)};
console.log(JSON.stringify({ data: {
  repository: { pullRequest: {
    baseRefName: "main",
    baseRef: { target: { oid } },
    timelineItems: { nodes: [] },
  } },
} }));
`,
        );
      }

      const preparedMergeUrl = pathToFileURL(
        join(
          import.meta.dir,
          "../../../packages/harness/src/skills/drive-pr/lib/prepared-merge.ts",
        ),
      ).href;
      const probe = `
const { prepareAndMergeBase } = await import(${JSON.stringify(preparedMergeUrl)});
const result = await prepareAndMergeBase({
  root: ${JSON.stringify(tree)},
  remote: "origin",
  baseBranch: "main",
  baseRef: "origin/main",
  pr: 42,
  identityEnv: process.env,
});
console.log(JSON.stringify(result));
`;
      const r = Bun.spawnSync([process.execPath, "-e", probe], {
        cwd: tree,
        env: scrubbedGitEnv({
          JIG_DRIVE_PASS_GUARD: "1",
          JIG_DRIVE_PASS_SHIM_DIR: shimDir,
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          JIG_HOME: join(dir, "jig-home"),
        }),
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(r, 0, "prepareAndMergeBase refusal probe");
      const result = JSON.parse(r.stdout.toString("utf8").trim()) as {
        kind: string;
        reason?: string;
      };
      if (scenario === "advanced after conversion") {
        expect(existsSync(join(tree, ".git", "base-advanced"))).toBe(true);
        expect(gitIn(tree, ["rev-parse", "HEAD^"])).toBe(headBefore);
        expect(result).toMatchObject({
          kind: "failed",
          reason: expect.stringContaining("is not #42's base branch head"),
        });
        return;
      }
      expect(result.kind).toBe("refused");
      expect(gitIn(tree, ["rev-parse", "HEAD"])).toBe(headBefore);
      expect(existsSync(join(tree, "changes"))).toBe(false);
      expect(readFileSync(join(tree, "CHANGELOG.md"), "utf8")).toContain(
        "Feature entry.",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
