/**
 * End-to-end probes for the each-round size-budget recheck, blocking park,
 * answer persistence/re-arming, convergence withholding, and class fallback
 * through the real `drive-status.ts` and `drive-state.ts` CLIs.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  SIZE_BUDGET_CLASS,
  SIZE_BUDGET_FALLBACK_CLASS,
  sizeBudgetKey,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/budget-decision.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  SCRIPTS,
  binDir,
  gitCleanEnv,
  probeIn,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import { writeState } from "./state-rows.ts";

useDrivePrSuite();

const scratch = mkdtempSync(join(tmpdir(), "growth-budget-e2e-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const BASE_OVERLAY = readFileSync(
  join(import.meta.dir, "fixtures", "overlay.yaml"),
  "utf8",
);

function makeRepo(
  extraYaml: string,
  files: Readonly<Record<string, string>> = {},
) {
  const repo = mkdtempSync(join(scratch, "repo-"));
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  );
  const git = (args: string[], date?: string): string => {
    const r = spawnSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd: repo,
        env:
          date === undefined
            ? baseEnv
            : { ...baseEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
        encoding: "utf8",
      },
    );
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(["init", "-q", "-b", "main"]);
  mkdirSync(join(repo, ".config"), { recursive: true });
  const overlayPath = join(repo, ".config", "jig.yaml");
  writeFileSync(overlayPath, `${BASE_OVERLAY}\n${extraYaml}`);
  writeFileSync(join(repo, "a.ts"), "export const base = 1;\n");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git(["add", "."], "2026-01-01T00:00:00Z");
  git(["commit", "-q", "-m", "base"], "2026-01-01T00:00:00Z");
  const base = git(["rev-parse", "HEAD"]);
  return { repo, base, overlayPath, git };
}

function runDriveState(
  repo: string,
  overlayPath: string,
  fxDir: string,
  stateDir: string,
  args: string[],
  stdin?: string,
) {
  const env = {
    ...gitCleanEnv(),
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    DRIVE_PR_STATE_DIR: stateDir,
    DRIVE_PR_FIXTURES: fxDir,
    JIG_OVERLAY: overlayPath,
    JIG__dispatch__person: "maintainer",
  };
  const r = spawnSync(
    process.execPath,
    [join(SCRIPTS, "drive-state.ts"), ...args],
    {
      cwd: repo,
      env,
      input: stdin,
      encoding: "utf8",
    },
  );
  return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

function answerStdin(key: string, option: "defer" | "narrow" | "continue") {
  return JSON.stringify([
    {
      key,
      answers: [
        {
          author: "maintainer",
          at: "2026-01-02T15:00:00Z",
          url: "https://example.invalid/comment/1",
          body: `answer ${key}: ${option}`,
          choice: {
            option,
            recommended: option === "narrow",
            form: "choose",
          },
        },
      ],
    },
  ]);
}

describe("size budget e2e — live gate, blocking park, re-arm, and convergence", () => {
  it("measures opening independently of Ready on a draft that opened under budget, crossed by Ready, and grew again", async () => {
    const { repo, base, overlayPath, git } = makeRepo(
      "pull_requests:\n  size_budget: 200\n",
    );
    writeFileSync(join(repo, "a.ts"), "export const open = 1;\n".repeat(100));
    git(["add", "."], "2026-01-01T01:00:00Z");
    git(["commit", "-q", "-m", "open"], "2026-01-01T01:00:00Z");

    writeFileSync(join(repo, "b.ts"), "export const ready = 1;\n".repeat(150));
    git(["add", "."], "2026-01-01T03:00:00Z");
    git(["commit", "-q", "-m", "ready"], "2026-01-01T03:00:00Z");
    const ready = git(["rev-parse", "HEAD"]);

    writeFileSync(join(repo, "c.ts"), "export const extra = 1;\n".repeat(20));
    git(["add", "."], "2026-01-01T05:00:00Z");
    git(["commit", "-q", "-m", "extra"], "2026-01-01T05:00:00Z");
    const head = git(["rev-parse", "HEAD"]);

    const fx = writeFixture(
      {
        head,
        base,
        createdAt: "2026-01-01T02:00:00Z",
        threads: [
          {
            id: "PRRT_draft_budget",
            path: "c.ts",
            bot: true,
            comments: [
              {
                author: "example-review[bot]",
                bot: true,
                body: "🟡 **medium** · 🏷️ category: correctness\n\nCheck.",
              },
            ],
          },
        ],
      },
      repo,
    );
    writeFileSync(
      join(fx.dir, "timeline.json"),
      JSON.stringify([
        {
          event: "ready_for_review",
          created_at: "2026-01-01T04:00:00Z",
          commit_id: ready,
        },
      ]),
    );

    const r = await probeIn(fx.dir, fx.stateDir, head, ["--bump-attempt"], {
      cwd: repo,
      env: { JIG_OVERLAY: overlayPath },
    });
    expectSpawnExit(
      {
        exitCode: r.exitCode,
        stdout: JSON.stringify(r.json),
        stderr: r.stderr,
      },
      0,
    );
    const sb = r.json.sizeBudget as Record<string, unknown>;
    expect(sb).toMatchObject({
      budget: 200,
      openingLines: 101,
      changedLines: 271,
      over: true,
      crossedSinceOpen: true,
      action: "return-under-or-park",
    });
  });

  it("converges when only base-declared generated files, lockfiles and moves grew, and ignores the head's own declarations", async () => {
    const { repo, base, overlayPath, git } = makeRepo(
      [
        "pull_requests:",
        "  size_budget: 200",
        "resolve_conflicts:",
        "  generated:",
        '    - paths: ["gen/**"]',
        '      command: "true"',
        "",
      ].join("\n"),
      { "src/old.ts": "export const kept = 1;\n".repeat(300) },
    );
    const probeEnv = { JIG_OVERLAY: overlayPath };
    writeFileSync(join(repo, "a.ts"), "export const open = 1;\n".repeat(100));
    git(["add", "."], "2026-01-01T01:00:00Z");
    git(["commit", "-q", "-m", "open"], "2026-01-01T01:00:00Z");

    mkdirSync(join(repo, "gen"));
    writeFileSync(join(repo, "gen", "api.ts"), "export {};\n".repeat(500));
    writeFileSync(join(repo, "bun.lock"), "{}\n".repeat(500));
    git(["mv", "src/old.ts", "src/new.ts"]);
    git(["add", "."], "2026-01-01T03:00:00Z");
    git(["commit", "-q", "-m", "regenerate"], "2026-01-01T03:00:00Z");
    // A user's own diff settings do not turn rename detection off.
    git(["config", "diff.renames", "false"]);
    const head = git(["rev-parse", "HEAD"]);
    const at = (sha: string) => {
      const fx = writeFixture(
        { head: sha, base, createdAt: "2026-01-01T02:00:00Z", threads: [] },
        repo,
      );
      writeFileSync(join(fx.dir, "timeline.json"), JSON.stringify([]));
      return fx;
    };
    const fx = at(head);
    const r = await probeIn(fx.dir, fx.stateDir, head, ["--no-count"], {
      cwd: repo,
      env: probeEnv,
    });
    expectSpawnExit(
      {
        exitCode: r.exitCode,
        stdout: JSON.stringify(r.json),
        stderr: r.stderr,
      },
      3,
    );
    expect(r.json.sizeBudget).toMatchObject({
      openingLines: 101,
      changedLines: 101,
      over: false,
      action: "none",
    });

    // The head declares its own authored file generated: it still counts.
    writeFileSync(
      overlayPath,
      readFileSync(overlayPath, "utf8").replace(
        '["gen/**"]',
        '["gen/**", "b.ts"]',
      ),
    );
    writeFileSync(join(repo, "b.ts"), "export const grow = 1;\n".repeat(150));
    git(["add", "."], "2026-01-01T05:00:00Z");
    git(["commit", "-q", "-m", "exempt"], "2026-01-01T05:00:00Z");
    const exempt = git(["rev-parse", "HEAD"]);
    const later = at(exempt);
    const counted = await probeIn(
      later.dir,
      later.stateDir,
      exempt,
      ["--bump-attempt"],
      { cwd: repo, env: probeEnv },
    );
    expectSpawnExit(
      {
        exitCode: counted.exitCode,
        stdout: JSON.stringify(counted.json),
        stderr: counted.stderr,
      },
      0,
    );
    // 101 in a.ts, 150 in b.ts, and the edited declaration's two lines.
    expect(counted.json.sizeBudget).toMatchObject({
      changedLines: 253,
      action: "return-under-or-park",
    });

    // The park verifies the size by the same rule.
    const park = (lines: string) =>
      runDriveState(repo, overlayPath, later.dir, later.stateDir, [
        "park-budget",
        "999",
        "--round",
        "1",
        "--head",
        exempt,
        "--changed-lines",
        lines,
        "--budget",
        "200",
      ]);
    expectSpawnExit(park("1853"), 2);
    expectSpawnExit(park("253"), 0);
  });

  it("withholds CONVERGED on a clean crossed head, parks via park-budget, stops live work, and persists continue/defer/narrow answers", async () => {
    const { repo, base, overlayPath, git } = makeRepo(
      "pull_requests:\n  size_budget: 200\n",
    );
    const probeEnv = { JIG_OVERLAY: overlayPath };
    writeFileSync(join(repo, "a.ts"), "export const open = 1;\n".repeat(100));
    git(["add", "."], "2026-01-01T01:00:00Z");
    git(["commit", "-q", "-m", "open"], "2026-01-01T01:00:00Z");

    writeFileSync(join(repo, "b.ts"), "export const grow = 1;\n".repeat(150));
    git(["add", "."], "2026-01-01T03:00:00Z");
    git(["commit", "-q", "-m", "grow"], "2026-01-01T03:00:00Z");
    const head1 = git(["rev-parse", "HEAD"]);

    const fx = writeFixture(
      {
        head: head1,
        base,
        createdAt: "2026-01-01T02:00:00Z",
        threads: [],
      },
      repo,
    );
    writeFileSync(join(fx.dir, "timeline.json"), JSON.stringify([]));

    // 1. Clean PR (0 threads) crossed budget -> withholds CONVERGED on --no-count and counting.
    const noCount = await probeIn(fx.dir, fx.stateDir, head1, ["--no-count"], {
      cwd: repo,
      env: probeEnv,
    });
    expectSpawnExit(
      {
        exitCode: noCount.exitCode,
        stdout: JSON.stringify(noCount.json),
        stderr: noCount.stderr,
      },
      0,
    );
    expect(noCount.json.state).toBe("ROUND_READY");
    expect((noCount.json.sizeBudget as Record<string, unknown>).action).toBe(
      "return-under-or-park",
    );

    const counted = await probeIn(
      fx.dir,
      fx.stateDir,
      head1,
      ["--bump-attempt"],
      { cwd: repo, env: probeEnv },
    );
    expectSpawnExit(
      {
        exitCode: counted.exitCode,
        stdout: JSON.stringify(counted.json),
        stderr: counted.stderr,
      },
      0,
    );
    expect(counted.json.state).toBe("ROUND_READY");

    // 2. park-budget refuses wrong head or wrong changedLines, and accepts the valid crossing (251 lines).
    const wrongHead = runDriveState(repo, overlayPath, fx.dir, fx.stateDir, [
      "park-budget",
      "999",
      "--round",
      "1",
      "--head",
      "f".repeat(40),
      "--changed-lines",
      "251",
      "--budget",
      "200",
    ]);
    expectSpawnExit(wrongHead, 2);

    const wrongLines = runDriveState(repo, overlayPath, fx.dir, fx.stateDir, [
      "park-budget",
      "999",
      "--round",
      "1",
      "--head",
      head1,
      "--changed-lines",
      "999",
      "--budget",
      "200",
    ]);
    expectSpawnExit(wrongLines, 2);

    const parked = runDriveState(repo, overlayPath, fx.dir, fx.stateDir, [
      "park-budget",
      "999",
      "--round",
      "1",
      "--head",
      head1,
      "--changed-lines",
      "251",
      "--budget",
      "200",
    ]);
    expectSpawnExit(parked, 0);

    // 3. While parked, drive-status returns HITL_PARKED (exit 8) even if live threads exist.
    const fxLive = writeFixture(
      {
        head: head1,
        base,
        createdAt: "2026-01-01T02:00:00Z",
        threads: [
          {
            id: "PRRT_live",
            path: "b.ts",
            bot: true,
            comments: [
              {
                author: "example-review[bot]",
                bot: true,
                body: "🟡 **medium** · 🏷️ category: correctness\n\nFix.",
              },
            ],
          },
        ],
      },
      repo,
    );
    writeFileSync(join(fxLive.dir, "timeline.json"), JSON.stringify([]));
    const hitl = await probeIn(
      fxLive.dir,
      fx.stateDir,
      head1,
      ["--bump-attempt"],
      { cwd: repo, env: probeEnv },
    );
    expectSpawnExit(
      {
        exitCode: hitl.exitCode,
        stdout: JSON.stringify(hitl.json),
        stderr: hitl.stderr,
      },
      8,
    );
    expect(hitl.json.state).toBe("HITL_PARKED");

    // 4. Answer `continue` and unpark: same head does NOT re-arm return-under-or-park.
    const key1 = sizeBudgetKey(1);
    const unparkContinue = runDriveState(
      repo,
      overlayPath,
      fxLive.dir,
      fx.stateDir,
      ["unpark", "999", "--key", key1, "--stdin"],
      answerStdin(key1, "continue"),
    );
    expectSpawnExit(unparkContinue, 0);

    const afterContinue = await probeIn(
      fxLive.dir,
      fx.stateDir,
      head1,
      ["--bump-attempt"],
      { cwd: repo, env: probeEnv },
    );
    expectSpawnExit(
      {
        exitCode: afterContinue.exitCode,
        stdout: JSON.stringify(afterContinue.json),
        stderr: afterContinue.stderr,
      },
      0,
    );
    expect(
      (afterContinue.json.sizeBudget as Record<string, unknown>).action,
    ).toBe("none");
    expect(
      (
        (afterContinue.json.sizeBudget as Record<string, unknown>)
          .authorized as Record<string, unknown>
      ).option,
    ).toBe("continue");

    // 5. Push a NEW head still over budget: `continue` re-arms return-under-or-park.
    writeFileSync(join(repo, "c.ts"), "export const more = 1;\n".repeat(10));
    git(["add", "."], "2026-01-01T05:00:00Z");
    git(["commit", "-q", "-m", "more"], "2026-01-01T05:00:00Z");
    const head2 = git(["rev-parse", "HEAD"]);

    const fx2 = writeFixture(
      { head: head2, base, createdAt: "2026-01-01T02:00:00Z", threads: [] },
      repo,
    );
    writeFileSync(join(fx2.dir, "timeline.json"), JSON.stringify([]));
    const rearmed = await probeIn(
      fx2.dir,
      fx.stateDir,
      head2,
      ["--bump-attempt"],
      { cwd: repo, env: probeEnv },
    );
    expectSpawnExit(
      {
        exitCode: rearmed.exitCode,
        stdout: JSON.stringify(rearmed.json),
        stderr: rearmed.stderr,
      },
      0,
    );
    expect((rearmed.json.sizeBudget as Record<string, unknown>).action).toBe(
      "return-under-or-park",
    );

    // 6. Park round 2 and answer `narrow`: clean head still withholds CONVERGED while over budget.
    const lines2 = String(
      (rearmed.json.sizeBudget as { changedLines: number }).changedLines,
    );
    const park2 = runDriveState(repo, overlayPath, fx2.dir, fx.stateDir, [
      "park-budget",
      "999",
      "--round",
      "2",
      "--head",
      head2,
      "--changed-lines",
      lines2,
      "--budget",
      "200",
    ]);
    expectSpawnExit(park2, 0);
    const key2 = sizeBudgetKey(2);
    const unparkNarrow = runDriveState(
      repo,
      overlayPath,
      fx2.dir,
      fx.stateDir,
      ["unpark", "999", "--key", key2, "--stdin"],
      answerStdin(key2, "narrow"),
    );
    expectSpawnExit(unparkNarrow, 0);

    const stillBlocked = await probeIn(
      fx2.dir,
      fx.stateDir,
      head2,
      ["--no-count"],
      { cwd: repo, env: probeEnv },
    );
    expectSpawnExit(
      {
        exitCode: stillBlocked.exitCode,
        stdout: JSON.stringify(stillBlocked.json),
        stderr: stillBlocked.stderr,
      },
      0,
    );
    expect(stillBlocked.json.state).toBe("ROUND_READY");

    // 7. Park again and answer `defer`: clean head CONVERGES (exit 3).
    const park2b = runDriveState(repo, overlayPath, fx2.dir, fx.stateDir, [
      "park-budget",
      "999",
      "--round",
      "2",
      "--head",
      head2,
      "--changed-lines",
      lines2,
      "--budget",
      "200",
    ]);
    expectSpawnExit(park2b, 0);
    const unparkDefer = runDriveState(
      repo,
      overlayPath,
      fx2.dir,
      fx.stateDir,
      ["unpark", "999", "--key", key2, "--stdin"],
      answerStdin(key2, "defer"),
    );
    expectSpawnExit(unparkDefer, 0);

    const converged = await probeIn(
      fx2.dir,
      fx.stateDir,
      head2,
      ["--bump-attempt"],
      { cwd: repo, env: probeEnv },
    );
    expectSpawnExit(
      {
        exitCode: converged.exitCode,
        stdout: JSON.stringify(converged.json),
        stderr: converged.stderr,
      },
      3,
    );
    expect(converged.json.state).toBe("CONVERGED");
    expect((converged.json.sizeBudget as Record<string, unknown>).action).toBe(
      "none",
    );
  });

  it("falls back to human-decision when custom autonomy.park_classes omits scope, and keeps sizeBudget independent when Ready event is malformed", async () => {
    const { repo, base, overlayPath, git } = makeRepo(
      "pull_requests:\n  size_budget: 200\nautonomy:\n  park_classes:\n    - merge\n",
    );
    writeFileSync(join(repo, "a.ts"), "export const open = 1;\n".repeat(100));
    git(["add", "."], "2026-01-01T01:00:00Z");
    git(["commit", "-q", "-m", "open"], "2026-01-01T01:00:00Z");
    writeFileSync(join(repo, "b.ts"), "export const grow = 1;\n".repeat(150));
    git(["add", "."], "2026-01-01T03:00:00Z");
    git(["commit", "-q", "-m", "grow"], "2026-01-01T03:00:00Z");
    const head = git(["rev-parse", "HEAD"]);

    const fx = writeFixture(
      {
        head,
        base,
        createdAt: "2026-01-01T02:00:00Z",
        threads: [
          {
            id: "PRRT_malformed_ready",
            path: "b.ts",
            bot: true,
            comments: [
              {
                author: "example-review[bot]",
                bot: true,
                body: "🟡 **medium** · 🏷️ category: correctness\n\nCheck.",
              },
            ],
          },
        ],
      },
      repo,
    );
    // Malformed Ready event makes growth unmeasurable, yet sizeBudget still reports over-budget as unresolved.
    writeFileSync(
      join(fx.dir, "timeline.json"),
      JSON.stringify([{ event: "ready_for_review", created_at: "not-a-time" }]),
    );
    const r = await probeIn(fx.dir, fx.stateDir, head, ["--bump-attempt"], {
      cwd: repo,
      env: { JIG_OVERLAY: overlayPath },
    });
    expectSpawnExit(
      {
        exitCode: r.exitCode,
        stdout: JSON.stringify(r.json),
        stderr: r.stderr,
      },
      0,
    );
    expect(r.json.growth).toBeNull();
    expect(r.json.sizeBudget).toMatchObject({
      budget: 200,
      changedLines: 251,
      openingLines: null,
      over: true,
      crossedSinceOpen: null,
      action: "unresolved",
    });

    // Custom park_classes omits `scope` -> park-budget falls back to `human-decision`.
    const state = freshState(999);
    state.rounds = 1;
    writeState(fx.stateDir, "999", state);
    const parked = runDriveState(repo, overlayPath, fx.dir, fx.stateDir, [
      "park-budget",
      "999",
      "--round",
      "1",
      "--head",
      head,
      "--changed-lines",
      "251",
      "--budget",
      "200",
    ]);
    expectSpawnExit(parked, 0);
    const get = runDriveState(repo, overlayPath, fx.dir, fx.stateDir, [
      "get",
      "999",
    ]);
    expectSpawnExit(get, 0);
    const parsed = JSON.parse(get.stdout) as {
      parked: Array<{ key: string; class?: string }>;
    };
    const row = parsed.parked.find((p) => p.key === sizeBudgetKey(1));
    expect(row?.class).toBe(SIZE_BUDGET_FALLBACK_CLASS);
    expect(SIZE_BUDGET_CLASS).toBe("scope");
  });

  it("recovers an unmeasured over-budget head via park-budget while blocking convergence on free-form answers", async () => {
    const { repo, base, overlayPath, git } = makeRepo(
      "pull_requests:\n  size_budget: 200\n",
    );
    const probeEnv = { JIG_OVERLAY: overlayPath };
    writeFileSync(join(repo, "a.ts"), "export const open = 1;\n".repeat(100));
    git(["add", "."], "2026-01-01T01:00:00Z");
    git(["commit", "-q", "-m", "open"], "2026-01-01T01:00:00Z");
    writeFileSync(join(repo, "b.ts"), "export const grow = 1;\n".repeat(150));
    git(["add", "."], "2026-01-01T03:00:00Z");
    git(["commit", "-q", "-m", "grow"], "2026-01-01T03:00:00Z");
    const head = git(["rev-parse", "HEAD"]);

    // Multiple pre-opening commits without a server witness leave opening unmeasurable.
    const fx = writeFixture(
      {
        head,
        base,
        createdAt: "2026-01-01T04:00:00Z",
        threads: [],
      },
      repo,
    );
    writeFileSync(join(fx.dir, "timeline.json"), JSON.stringify([]));

    const unresolved = await probeIn(
      fx.dir,
      fx.stateDir,
      head,
      ["--no-count"],
      {
        cwd: repo,
        env: probeEnv,
      },
    );
    expectSpawnExit(
      {
        exitCode: unresolved.exitCode,
        stdout: JSON.stringify(unresolved.json),
        stderr: unresolved.stderr,
      },
      1,
    );
    expect(unresolved.json.state).toBe("INDETERMINATE");
    expect(unresolved.json.sizeBudget).toMatchObject({
      action: "unresolved",
      openingLines: null,
      over: true,
    });
    expect(String(unresolved.json.reason)).toContain("park-budget");

    const state = freshState(999);
    state.rounds = 1;
    writeState(fx.stateDir, "999", state);
    const key1 = sizeBudgetKey(1);

    // Park and answer with a free-form note (no choice): routes to ROUND_READY, not CONVERGED.
    expectSpawnExit(
      runDriveState(repo, overlayPath, fx.dir, fx.stateDir, [
        "park-budget",
        "999",
        "--round",
        "1",
        "--head",
        head,
        "--changed-lines",
        "251",
        "--budget",
        "200",
      ]),
      0,
    );
    const freeFormStdin = JSON.stringify([
      {
        key: key1,
        answers: [
          {
            author: "maintainer",
            at: "2026-01-02T15:00:00Z",
            url: "https://example.invalid/comment/1",
            body: `answer ${key1}: please investigate before shipping`,
          },
        ],
      },
    ]);
    expectSpawnExit(
      runDriveState(
        repo,
        overlayPath,
        fx.dir,
        fx.stateDir,
        ["unpark", "999", "--key", key1, "--stdin"],
        freeFormStdin,
      ),
      0,
    );
    const afterFreeForm = await probeIn(
      fx.dir,
      fx.stateDir,
      head,
      ["--no-count"],
      { cwd: repo, env: probeEnv },
    );
    expectSpawnExit(
      {
        exitCode: afterFreeForm.exitCode,
        stdout: JSON.stringify(afterFreeForm.json),
        stderr: afterFreeForm.stderr,
      },
      0,
    );
    expect(afterFreeForm.json.state).toBe("ROUND_READY");
    expect(afterFreeForm.json.sizeBudget).toMatchObject({
      action: "none",
      authorized: { option: "other" },
    });

    // Park again and answer `defer`: clears unresolved and allows convergence.
    expectSpawnExit(
      runDriveState(repo, overlayPath, fx.dir, fx.stateDir, [
        "park-budget",
        "999",
        "--round",
        "1",
        "--head",
        head,
        "--changed-lines",
        "251",
        "--budget",
        "200",
      ]),
      0,
    );
    expectSpawnExit(
      runDriveState(
        repo,
        overlayPath,
        fx.dir,
        fx.stateDir,
        ["unpark", "999", "--key", key1, "--stdin"],
        answerStdin(key1, "defer"),
      ),
      0,
    );
    const afterDefer = await probeIn(
      fx.dir,
      fx.stateDir,
      head,
      ["--no-count"],
      {
        cwd: repo,
        env: probeEnv,
      },
    );
    expectSpawnExit(
      {
        exitCode: afterDefer.exitCode,
        stdout: JSON.stringify(afterDefer.json),
        stderr: afterDefer.stderr,
      },
      3,
    );
    expect(afterDefer.json.state).toBe("CONVERGED");
    expect(afterDefer.json.sizeBudget).toMatchObject({
      action: "none",
      openingLines: null,
      authorized: { option: "defer" },
    });
  });

  it("withholds convergence and refuses the park when base size exclusions cannot be read", async () => {
    const { repo, base, overlayPath, git } = makeRepo("", {
      ".config/jig.yaml": `${BASE_OVERLAY.replace(
        "drive:\n",
        "drive:\n  change_areas_catalog: .config/missing-catalog.yaml\n",
      )}\npull_requests:\n  size_budget: 200\n`,
    });
    writeFileSync(join(repo, "generated.ts"), "export {};\n".repeat(300));
    git(["add", "."], "2026-01-01T01:00:00Z");
    git(["commit", "-q", "-m", "open"], "2026-01-01T01:00:00Z");
    writeFileSync(join(repo, "authored.ts"), "export {};\n".repeat(201));
    git(["add", "."], "2026-01-01T03:00:00Z");
    git(["commit", "-q", "-m", "grow"], "2026-01-01T03:00:00Z");
    const head = git(["rev-parse", "HEAD"]);
    const fx = writeFixture(
      { head, base, createdAt: "2026-01-01T02:00:00Z", threads: [] },
      repo,
    );
    writeFileSync(join(fx.dir, "timeline.json"), JSON.stringify([]));
    const result = await probeIn(fx.dir, fx.stateDir, head, ["--no-count"], {
      cwd: repo,
      env: { JIG_OVERLAY: overlayPath },
    });
    expectSpawnExit(
      {
        exitCode: result.exitCode,
        stdout: JSON.stringify(result.json),
        stderr: result.stderr,
      },
      1,
    );
    expect(result.json.state).toBe("INDETERMINATE");
    expect(result.json.sizeBudget).toBeNull();
    expect(result.stderr).toContain("could not be read for size exclusions");

    // The park cannot verify a count either, so it records none.
    const state = freshState(999);
    state.rounds = 1;
    writeState(fx.stateDir, "999", state);
    const park = runDriveState(repo, overlayPath, fx.dir, fx.stateDir, [
      ...["park-budget", "999", "--round", "1", "--head", head],
      ...["--changed-lines", "999", "--budget", "200"],
    ]);
    expectSpawnExit(park, 1);
    expect(park.stderr).toContain("refusing to park an unverified");
  });

  it("converges with unmeasured sizeBudget when base policy cannot be read, and fails closed when size_budget itself is invalid", async () => {
    const { repo, base, overlayPath } = makeRepo("");
    const fx = writeFixture(
      { head: base, base, createdAt: "2026-01-01T00:00:00Z", threads: [] },
      repo,
    );
    const unreadable = await probeIn(
      fx.dir,
      fx.stateDir,
      base,
      ["--no-count"],
      {
        cwd: repo,
        env: {
          JIG_OVERLAY: overlayPath,
          DRIVE_PR_TARGET: "999",
          DRIVE_PR_POLICY_BASE: "",
        },
      },
    );
    expectSpawnExit(
      {
        exitCode: unreadable.exitCode,
        stdout: JSON.stringify(unreadable.json),
        stderr: unreadable.stderr,
      },
      3,
    );
    expect(unreadable.json.state).toBe("CONVERGED");
    expect(unreadable.json.sizeBudget).toBeNull();
    expect(unreadable.stderr).toContain("is unmeasured");

    const bad = makeRepo("pull_requests:\n  size_budget: 0\n");
    const badFx = writeFixture(
      {
        head: bad.base,
        base: bad.base,
        createdAt: "2026-01-01T00:00:00Z",
        threads: [],
      },
      bad.repo,
    );
    const invalid = await probeIn(
      badFx.dir,
      badFx.stateDir,
      bad.base,
      ["--no-count"],
      {
        cwd: bad.repo,
        env: { JIG_OVERLAY: bad.overlayPath },
      },
    );
    expectSpawnExit(
      {
        exitCode: invalid.exitCode,
        stdout: JSON.stringify(invalid.json),
        stderr: invalid.stderr,
      },
      1,
    );
    expect(invalid.json.state).toBe("INDETERMINATE");
    expect(String(invalid.json.reason)).toContain(
      "cannot verify pull_requests.size_budget",
    );
  });
});
