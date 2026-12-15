/**
 * End-to-end integration tests for `jig worker run` and `jig worker check`
 * through `plugin/jig.ts` in isolated subprocesses with fake harness binaries
 * and fake credential commands. Covers parallel `ro`/`patch`, `inplace`,
 * gitignored-safe `tree_clean`, worktree teardown on success/error/timeout,
 * process-group teardown, env stripping & redaction, `blocked` (exit 4),
 * telemetry schema, `pass_usage` best-effort write and TTL auto-reaping. The
 * prompt's closing deadline line is covered in `deadline-integration.test.ts`;
 * the fixture both run against is in `run-fixtures.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { passUsageOf } from "../../dispatch/lib/pass-usage.ts";
import { closeStateDb, stateDb } from "../../dispatch/lib/state.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import { currentMs } from "../../shared/time.ts";
import { KEEP_MARKER } from "../reaper.ts";
import { MAX_PROMPT_BYTES } from "../tools.ts";
import type {
  WorkerBriefResult,
  WorkerManifest,
  WorkerTelemetryRecord,
} from "../types.ts";
import {
  allTextUnder,
  BUNFIG,
  cleanupTempDirs,
  createFixture,
  gitSync,
  JIG_SCRIPT,
  must,
  runJig,
  SECRET_KEY,
  writeBrief,
  writeProfile,
} from "./run-fixtures.ts";

afterEach(() => {
  cleanupTempDirs();
});

describe("jig worker run end-to-end", () => {
  for (const [model, roleProfile, expected] of [
    ["small-b", false, "Family guidance"],
    ["small-big", false, ""],
    ["small-a", true, "Role guidance"],
  ] as const) {
    test(`brief profile for ${model} with role override ${roleProfile}`, () => {
      const fx = createFixture();
      const file = join(fx.jigHome, "dispatch.yaml");
      const family = writeProfile(
        fx.profileDir,
        "family.md",
        "Family guidance\n",
      );
      const role = writeProfile(fx.profileDir, "role.md", "Role guidance\n");
      writeFileSync(
        file,
        readFileSync(file, "utf8")
          .replace(
            "  roles:",
            `  model_families:
    small: { models: [small-a, small-b], profile: ${family} }
  roles:`,
          )
          .replace(
            "      effort: low",
            `      model: ${model}
      ${roleProfile ? `profile: ${role}` : ""}`,
          ),
      );
      const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");
      const result = runJig(fx, [
        "worker",
        "run",
        "--role",
        "scout",
        "--brief",
        brief,
      ]);
      expectSpawnExit(result, 0, "profiled worker");
      const stdin = must(
        readdirSync(fx.logDir).find((f) => f.endsWith(".stdin")),
        "worker prompt",
      );
      const prompt = readFileSync(join(fx.logDir, stdin), "utf8");
      expect(prompt.includes("Cite file:line")).toBe(expected === "");
      // Every prompt keeps the shared execution contract, profiled or not.
      expect(prompt).toContain("This is a one-shot run");
      expect(prompt).toContain("Mode: ");
      expect(prompt).toContain("runs under a deadline of ");
      expect(prompt).toContain("BLOCKED: ");
      // The profile has a section of its own; the marker introduces the brief.
      expect(
        prompt.split("--- BRIEF ---\n\n")[1]?.split("--- END OF BRIEF ---")[0],
      ).toBe("Inspect a.ts\n\n");
      expect(prompt.includes("--- BRIEF PROFILE ---")).toBe(expected !== "");
      if (expected !== "")
        expect(prompt).toContain(
          `--- BRIEF PROFILE ---\n\n${expected}\n\n--- BRIEF ---`,
        );
    });
  }

  test("an unreadable profile on a fallback account stops the entire run", () => {
    const fx = createFixture();
    const file = join(fx.jigHome, "dispatch.yaml");
    writeFileSync(
      file,
      readFileSync(file, "utf8")
        .replace(
          "    max_per_account: 4",
          "    max_per_account: 4\n    model: small",
        )
        .replace(
          "  roles:",
          `  model_families:
    compact: { models: [small], profile: ${join(fx.dir, "missing.md")} }
  roles:`,
        )
        .replace(
          "      account: router-claude",
          "      accounts: [sub-codex, router-claude]",
        ),
    );
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");
    for (const args of [
      ["check", "--role", "scout"],
      ["run", "--role", "scout", "--brief", brief, "--brief", brief],
    ]) {
      const result = runJig(fx, ["worker", ...args]);
      expectSpawnExit(result, 2, "missing profile");
      expect(result.stderr.toString()).toContain("missing.md");
      expect(readdirSync(fx.logDir)).toEqual([]);
    }
  });

  test("a profile holding a NUL byte stops both worker commands", () => {
    const fx = createFixture();
    const file = join(fx.jigHome, "dispatch.yaml");
    const profile = writeProfile(fx.profileDir, "nul.md", "before\0after\n");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        "      account: router-claude",
        `      account: router-claude\n      profile: ${profile}`,
      ),
    );
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");
    for (const args of [
      ["check", "--role", "scout"],
      ["run", "--role", "scout", "--brief", brief],
    ]) {
      const result = runJig(fx, ["worker", ...args]);
      expectSpawnExit(result, 2, "NUL profile");
      expect(result.stderr.toString()).toContain("NUL");
      expect(readdirSync(fx.logDir)).toEqual([]);
    }
  });

  test("a brief too large for one process argument is a usage error", () => {
    const fx = createFixture();
    const brief = writeBrief(
      fx.dir,
      "large.md",
      "x".repeat(MAX_PROMPT_BYTES + 1),
    );
    const result = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--brief",
      brief,
    ]);
    expectSpawnExit(result, 2, "oversized brief");
    expect(result.stderr.toString()).toContain("--brief");
    expect(result.stderr.toString()).toContain("one process argument");
    expect(readdirSync(fx.logDir)).toEqual([]);
  });

  test("parallel --mode ro fan-out: flags, env hygiene, redaction, cited_paths, telemetry, and pass_usage", () => {
    const fx = createFixture();
    // Initialize dispatcher state.sqlite to verify best-effort pass_usage write.
    const dispatchRoot = join(fx.home, ".local", "state", "jig", "dispatch");
    stateDb(dispatchRoot);
    closeStateDb(dispatchRoot);

    const b1 = writeBrief(fx.dir, "alpha.md", "Inspect a.ts");
    const b2 = writeBrief(fx.dir, "beta.md", "Inspect b.ts");
    const b3 = writeBrief(fx.dir, "gamma.md", "Inspect both");

    const res = runJig(
      fx,
      [
        "worker",
        "run",
        "--role",
        "scout",
        "--tag",
        "e2e-tag",
        "--brief",
        b1,
        "--brief",
        b2,
        "--brief",
        b3,
      ],
      { FAKE_SLEEP: "1" },
    );
    expectSpawnExit(res, 0, "parallel ro run");
    const starts = readdirSync(fx.logDir)
      .filter((file) => file.endsWith(".started"))
      .map((file) => Number(readFileSync(join(fx.logDir, file), "utf8")));
    const finishes = readdirSync(fx.logDir)
      .filter((file) => file.endsWith(".finished"))
      .map((file) => Number(readFileSync(join(fx.logDir, file), "utf8")));
    expect(starts).toHaveLength(3);
    expect(finishes).toHaveLength(3);
    expect(Math.max(...starts)).toBeLessThan(Math.min(...finishes));

    const manifest = JSON.parse(res.stdout.toString()) as WorkerManifest;
    expect(manifest.exit_code).toBe(0);
    expect(manifest.mode).toBe("ro");
    expect(manifest.tree_clean).toBe(true);
    expect(manifest.briefs).toHaveLength(3);
    expect(manifest.briefs.map((b) => b.status)).toEqual(["ok", "ok", "ok"]);
    expect(manifest.state_dir.startsWith(fx.stateDir)).toBe(true);
    expect(readdirSync(join(manifest.state_dir, "inbox")).sort()).toEqual([
      "01-alpha.md",
      "02-beta.md",
      "03-gamma.md",
    ]);

    // Check Claude flags, stripped environment, and redirect-guard forwarder URL.
    const argvFiles = readdirSync(fx.logDir).filter((f) => f.endsWith(".argv"));
    expect(argvFiles).toHaveLength(3);
    const firstArgvFile = must(argvFiles[0], "first argv file");
    const argvLines = readFileSync(join(fx.logDir, firstArgvFile), "utf8")
      .trim()
      .split("\n");
    expect(argvLines).toContain("[--tools]");
    expect(argvLines).toContain("[Read,Grep,Glob]");
    expect(argvLines).toContain("[--allowedTools]");
    expect(argvLines).toContain("[--disallowedTools]");
    expect(argvLines).toContain("[--no-session-persistence]");
    expect(argvLines).toContain("[--strict-mcp-config]");
    expect(argvLines).toContain("[--setting-sources]");

    const childEnv = readFileSync(
      join(fx.logDir, firstArgvFile.replace(".argv", ".env")),
      "utf8",
    );
    expect(childEnv).toMatch(
      /^ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:\d+\//m,
    );
    expect(childEnv).toContain("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1");
    expect(childEnv).toContain("KEEP_BENIGN_VAR=still-here");
    // No ambient parent value reaches the child, under whatever variable;
    // named one by one, because the repository's own path may read
    // `parent-` inside a shared prefix.
    for (const parentValue of [
      "parent-sess-42",
      "parent-anthropic-secret",
      "parent-oauth-secret",
      "parent-codex-thread",
      "parent-linear-secret",
      "parent-telegram-secret",
      "/tmp/parent-ssh.sock",
    ])
      expect(childEnv).not.toContain(parentValue);
    expect(childEnv).not.toContain("JIG_SESSION_ID");
    expect(childEnv).not.toContain("VAULT_SESSION_TOKEN=");
    expect(childEnv).not.toMatch(/^CLAUDECODE=/m);
    expect(childEnv).not.toMatch(/^CODEX_/m);
    expect(childEnv).not.toMatch(/^LINEAR_API_KEY=/m);
    expect(childEnv).not.toMatch(/^TELEGRAM_BOT_TOKEN=/m);
    expect(childEnv).not.toMatch(/^SSH_AUTH_SOCK=/m);

    // Verify receipt, cited_paths, redaction, and telemetry.jsonl.
    const first = manifest.briefs[0] as WorkerBriefResult;
    const outMd = readFileSync(first.outbox_md, "utf8");
    expect(outMd).toContain(
      "Found constant in a.ts:1 and b.ts:1 (token <redacted>)",
    );
    expect(first.cited_paths).toEqual(["a.ts", "b.ts"]);
    expect(first.parent_session).toBe("parent-sess-42");
    expect(first.usage).toBe("complete");
    expect(first.tokens).toEqual({
      input: 100,
      cache_write: 10,
      cache_read: 400,
      output: 50,
    });
    expect(first.cost_micros).toBe(25_000);
    expect(first.num_turns).toBe(2);

    // Zero credential leakage anywhere under worker state dir or stdout/stderr.
    expect(allTextUnder(fx.stateDir)).not.toContain(SECRET_KEY);
    expect(res.stdout.toString()).not.toContain(SECRET_KEY);
    expect(res.stderr.toString()).not.toContain(SECRET_KEY);

    const telemetryLines = readFileSync(
      join(fx.stateDir, "telemetry.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as WorkerTelemetryRecord);
    expect(telemetryLines).toHaveLength(3);
    expect(telemetryLines[0]).toMatchObject({
      run_id: manifest.run_id,
      role: "scout",
      mode: "ro",
      account: "router-claude",
      provider: "openrouter",
      harness: "claude-code",
      status: "ok",
      tree_clean: true,
      parent_session: "parent-sess-42",
      rework_tag: "e2e-tag",
      parallel: 3,
      parent_cache_ttl_exceeded: false,
      cited_paths: ["a.ts", "b.ts"],
      usage: "complete",
      input_tokens: 100,
      cache_write_tokens: 10,
      cache_read_tokens: 400,
      output_tokens: 50,
      cost_micros: 25_000,
    });
    expect(typeof telemetryLines[0]?.run_wall_ms).toBe("number");

    // Verify best-effort pass_usage row uses canonical HarnessName and plugin release.
    const usageRow = passUsageOf(
      `worker:${manifest.run_id}:${first.id}`,
      dispatchRoot,
    );
    closeStateDb(dispatchRoot);
    expect(usageRow).not.toBeNull();
    expect(usageRow?.stage).toBe("worker:scout");
    expect(usageRow?.harness).toBe("claude");
    expect(usageRow?.release).toBe(pluginVersion());
    expect(usageRow?.release).toMatch(/^\d+\.\d+\.\d+/);
    expect(usageRow?.costMicros).toBe(25_000);
  });

  test("records the explicit parent session, else the harness's, else the dispatcher's, else null", () => {
    const fx = createFixture();
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");
    /** The `parent_session` the run records, as its manifest holds it. */
    const recorded = (
      envOverrides: Record<string, string>,
      args: string[] = [],
    ): string | null => {
      const result = runJig(
        fx,
        ["worker", "run", "--role", "scout", "--brief", brief, ...args],
        envOverrides,
      );
      expectSpawnExit(result, 0, "worker parent session");
      const manifest = JSON.parse(result.stdout.toString()) as WorkerManifest;
      const fromManifest = manifest.briefs[0]?.parent_session ?? null;
      const rows = readFileSync(join(fx.stateDir, "telemetry.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as WorkerTelemetryRecord);
      // The telemetry row of this run records the same parent as its manifest.
      expect(rows.at(-1)?.parent_session ?? null).toBe(fromManifest);
      return fromManifest;
    };

    // The fixture's Claude Code session wins, as it does over Codex's thread.
    expect(recorded({})).toBe("parent-sess-42");
    expect(recorded({ CLAUDE_CODE_SESSION_ID: "" })).toBe(
      "parent-codex-thread",
    );
    // A dispatched stage hands on the session its launch record minted.
    expect(recorded({ CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" })).toBe(
      "session-7f3a",
    );
    // A stage whose launch minted no session still hands on its launch.
    expect(
      recorded({
        CLAUDE_CODE_SESSION_ID: "",
        CODEX_THREAD_ID: "",
        JIG_SESSION_ID: "",
        JIG_LAUNCH: "20261106T080000Z-abcdef12",
      }),
    ).toBe("20261106T080000Z-abcdef12");
    // A shell a person runs the command in names no parent.
    expect(
      recorded({
        CLAUDE_CODE_SESSION_ID: "",
        CODEX_THREAD_ID: "",
        JIG_SESSION_ID: "",
      }),
    ).toBeNull();
    // The explicit option wins over every variable, and a blank one is unset.
    expect(recorded({}, ["--parent-session", "parent-explicit-7"])).toBe(
      "parent-explicit-7",
    );
    expect(recorded({}, ["--parent-session", "  "])).toBe("parent-sess-42");
  });

  test("accepts day-unit --timeout up to 24d, rejects 25d/0d, and avoids doubling leading 01- brief prefixes", () => {
    const fx = createFixture();
    const b = writeBrief(fx.dir, "01-smoke.md", "Inspect a.ts");
    const run = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--timeout",
      "24d",
      "--brief",
      b,
    ]);
    expectSpawnExit(run, 0, "ro with --timeout 24d and 01- brief");
    const manifest = JSON.parse(run.stdout.toString()) as WorkerManifest;
    expect(manifest.briefs[0]?.id).toBe("01-smoke");

    for (const invalidTimeout of ["25d", "0d"]) {
      const bad = runJig(fx, [
        "worker",
        "run",
        "--role",
        "scout",
        "--timeout",
        invalidTimeout,
        "--brief",
        b,
      ]);
      expectSpawnExit(bad, 2, `ro with invalid --timeout ${invalidTimeout}`);
      expect(bad.stderr.toString()).toContain("at most 24d");
    }
  });

  test("gitignored-safe tree_clean: ignores gitignored cache writes while catching real mutations", () => {
    const fx = createFixture();
    const b = writeBrief(fx.dir, "check.md", "Read a.ts");

    // Pre-existing dirty tracked file + gitignored cache mutation stay clean.
    writeFileSync(join(fx.repo, "a.ts"), "export const a = 2;\n");
    const ignoredRun = runJig(
      fx,
      ["worker", "run", "--role", "scout", "--brief", b],
      {
        FAKE_MODE: "mutate-ignored",
      },
    );
    expectSpawnExit(ignoredRun, 0, "ro with gitignored write");
    const ignoredManifest = JSON.parse(
      ignoredRun.stdout.toString(),
    ) as WorkerManifest;
    expect(ignoredManifest.tree_clean).toBe(true);

    // Mutating an already-dirty tracked file fails with tree_clean: false (exit 1).
    const trackedMut = runJig(
      fx,
      ["worker", "run", "--role", "scout", "--brief", b],
      {
        FAKE_MODE: "mutate-tracked",
      },
    );
    expectSpawnExit(trackedMut, 1, "ro tracked mutation");
    const trackedManifest = JSON.parse(
      trackedMut.stdout.toString(),
    ) as WorkerManifest;
    expect(trackedManifest.tree_clean).toBe(false);
    expect(trackedManifest.briefs[0]?.status).toBe("failed");

    // Creating a new non-ignored untracked file fails with tree_clean: false (exit 1).
    const untrackedMut = runJig(
      fx,
      ["worker", "run", "--role", "scout", "--brief", b],
      {
        FAKE_MODE: "mutate-untracked",
      },
    );
    expectSpawnExit(untrackedMut, 1, "ro untracked mutation");
    const untrackedManifest = JSON.parse(
      untrackedMut.stdout.toString(),
    ) as WorkerManifest;
    expect(untrackedManifest.tree_clean).toBe(false);
  });

  test("--mode patch runs parallel detached worktrees, exports patches with new files, and removes worktrees on exit/error/timeout", () => {
    const fx = createFixture();
    const b1 = writeBrief(
      fx.dir,
      "one.md",
      "BRIEF_ONE: edit a.ts and create new-one.ts",
    );
    const b2 = writeBrief(
      fx.dir,
      "two.md",
      "BRIEF_TWO: edit b.ts and create new-two.ts",
    );

    const okRes = runJig(
      fx,
      ["worker", "run", "--role", "implement", "--brief", b1, "--brief", b2],
      { FAKE_MODE: "patch-edit" },
    );
    expectSpawnExit(okRes, 0, "parallel patch run");
    const manifest = JSON.parse(okRes.stdout.toString()) as WorkerManifest;
    expect(manifest.mode).toBe("patch");
    expect(manifest.tree_clean).toBe(true);
    expect(manifest.briefs).toHaveLength(2);
    expect(manifest.briefs[0]?.touched_files).toEqual(["a.ts", "new-one.ts"]);
    expect(manifest.briefs[1]?.touched_files).toEqual([
      "app/[id]/page.tsx",
      "b.ts",
    ]);
    const patch2 = readFileSync(
      must(manifest.briefs[1]?.patch_path, "brief 1 patch_path"),
      "utf8",
    );
    expect(patch2).toContain("export const b = 20;");
    expect(patch2).toContain("app/[id]/page.tsx");
    const patch1 = readFileSync(
      must(manifest.briefs[0]?.patch_path, "brief 0 patch_path"),
      "utf8",
    );
    expect(patch1).toContain("new-one.ts");
    expect(patch1).toContain("export const createdOne = true;");
    // Parent repo stayed clean and no ephemeral worktrees remain.
    expect(readFileSync(join(fx.repo, "a.ts"), "utf8")).toBe(
      "export const a = 1;\n",
    );
    const wtListAfterOk = gitSync(fx.repo, "worktree", "list", "--porcelain");
    expect(
      wtListAfterOk.split("\n").filter((l) => l.startsWith("worktree ")),
    ).toHaveLength(1);

    // Worker failure cleans up its ephemeral worktree.
    const errRes = runJig(
      fx,
      ["worker", "run", "--role", "implement", "--brief", b1],
      { FAKE_MODE: "patch-fail" },
    );
    expectSpawnExit(errRes, 1, "patch failure cleanup");
    expect(
      gitSync(fx.repo, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree ")),
    ).toHaveLength(1);

    // Worker timeout cleans up its ephemeral worktree and kills descendant process.
    const timeoutRes = runJig(
      fx,
      [
        "worker",
        "run",
        "--role",
        "implement",
        "--timeout",
        "400ms",
        "--brief",
        b1,
      ],
      { FAKE_MODE: "patch-hang" },
    );
    expectSpawnExit(timeoutRes, 1, "patch timeout cleanup");
    expect(
      gitSync(fx.repo, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree ")),
    ).toHaveLength(1);
  });

  test("--mode inplace refuses multiple briefs (exit 2) and edits directly for one brief (tree_clean: null)", () => {
    const fx = createFixture();
    const b1 = writeBrief(fx.dir, "one.md", "Edit a.ts");
    const b2 = writeBrief(fx.dir, "two.md", "Edit b.ts");

    const refused = runJig(fx, [
      "worker",
      "run",
      "--role",
      "implement",
      "--mode",
      "inplace",
      "--brief",
      b1,
      "--brief",
      b2,
    ]);
    expectSpawnExit(refused, 2, "inplace multiple briefs");

    const okRes = runJig(
      fx,
      [
        "worker",
        "run",
        "--role",
        "implement",
        "--mode",
        "inplace",
        "--brief",
        b1,
      ],
      { FAKE_MODE: "inplace-edit" },
    );
    expectSpawnExit(okRes, 0, "inplace single brief");
    const manifest = JSON.parse(okRes.stdout.toString()) as WorkerManifest;
    expect(manifest.tree_clean).toBeNull();
    expect(readFileSync(join(fx.repo, "a.ts"), "utf8")).toBe(
      "export const a = 42;\n",
    );
  });

  test("propagates blocked status with exit 4 and question in outbox", () => {
    const fx = createFixture();
    const b = writeBrief(fx.dir, "ambig.md", "Fix the thing");
    const res = runJig(fx, ["worker", "run", "--role", "scout", "--brief", b], {
      FAKE_MODE: "blocked",
    });
    expectSpawnExit(res, 4, "blocked worker");
    const manifest = JSON.parse(res.stdout.toString()) as WorkerManifest;
    expect(manifest.exit_code).toBe(4);
    expect(manifest.briefs[0]?.status).toBe("blocked");
    expect(manifest.briefs[0]?.question).toBe("Which module owns the schema?");
    expect(
      readFileSync(
        must(manifest.briefs[0]?.outbox_md, "blocked outbox"),
        "utf8",
      ),
    ).toContain("Which module owns the schema?");
  });

  test("tears down entire process group on timeout and preserves partial output", () => {
    const fx = createFixture();
    const b = writeBrief(fx.dir, "slow.md", "Take too long");
    const res = runJig(
      fx,
      ["worker", "run", "--role", "scout", "--timeout", "400ms", "--brief", b],
      { FAKE_MODE: "hang" },
    );
    expectSpawnExit(res, 1, "timeout worker");
    const manifest = JSON.parse(res.stdout.toString()) as WorkerManifest;
    expect(manifest.briefs[0]?.status).toBe("timeout");
    expect(
      readFileSync(
        must(manifest.briefs[0]?.outbox_md, "timeout outbox"),
        "utf8",
      ),
    ).toContain("partial answer before timeout");
    const bgFiles = readdirSync(fx.logDir).filter((f) => f.endsWith(".bgpid"));
    expect(bgFiles).toHaveLength(1);
    const bgPid = Number(
      readFileSync(
        join(fx.logDir, must(bgFiles[0], "bgpid file")),
        "utf8",
      ).trim(),
    );
    expect(() => process.kill(bgPid, 0)).toThrow();
  });

  test("rejects mutating --tools in ro (exit 2), missing --mode on custom role (exit 2), and failed credential (exit 3)", () => {
    const fx = createFixture({
      credScript: "#!/bin/sh\necho 'vault locked' >&2\nexit 1\n",
    });
    const b = writeBrief(fx.dir, "b.md", "Inspect");

    const mutTool = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--mode",
      "ro",
      "--tools",
      "Read,Bash",
      "--brief",
      b,
    ]);
    expectSpawnExit(mutTool, 2, "mutating tool in ro");

    const customNoMode = runJig(fx, [
      "worker",
      "run",
      "--role",
      "codex_scout",
      "--brief",
      b,
    ]);
    expectSpawnExit(customNoMode, 2, "custom role without mode");

    const credRefused = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--brief",
      b,
    ]);
    expectSpawnExit(credRefused, 3, "failed credential refusal");
    expect(readdirSync(fx.logDir)).toHaveLength(0);
    const manifest = JSON.parse(
      credRefused.stdout.toString(),
    ) as WorkerManifest;
    expect(manifest.refusal?.code).toBe("provider-held");
  });

  test("auto-reaps expired run directories on invocation while preserving --keep runs", () => {
    const fx = createFixture();
    const b = writeBrief(fx.dir, "b.md", "Inspect");
    const keptRun = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--keep",
      "--brief",
      b,
    ]);
    expectSpawnExit(keptRun, 0, "kept run");
    const keptManifest = JSON.parse(
      keptRun.stdout.toString(),
    ) as WorkerManifest;
    expect(existsSync(join(keptManifest.state_dir, KEEP_MARKER))).toBe(true);

    // Seed an expired completed run and backdate both it and the kept run past 24h.
    const expiredDir = join(fx.stateDir, "20261201T000000Z-deadbeef");
    mkdirSync(join(expiredDir, "outbox"), { recursive: true });
    const oldEpochSec = (currentMs() - 25 * 3_600_000) / 1000;
    utimesSync(expiredDir, oldEpochSec, oldEpochSec);
    utimesSync(keptManifest.state_dir, oldEpochSec, oldEpochSec);

    const nextRun = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--brief",
      b,
    ]);
    expectSpawnExit(nextRun, 0, "second run triggers reap");
    expect(existsSync(expiredDir)).toBe(false);
    expect(existsSync(keptManifest.state_dir)).toBe(true);
  });

  test("runs codex and opencode harnesses in --mode ro with harness-level isolation", () => {
    const fx = createFixture();
    const b = writeBrief(fx.dir, "b.md", "Inspect a.ts");

    const codexRes = runJig(fx, [
      "worker",
      "run",
      "--role",
      "codex_scout",
      "--mode",
      "ro",
      "--brief",
      b,
    ]);
    expectSpawnExit(codexRes, 0, "codex ro run");
    const codexArgvFile = must(
      readdirSync(fx.logDir).find(
        (f) => f.startsWith("codex-") && f.endsWith(".argv"),
      ),
      "codex argv file",
    );
    const codexArgv = readFileSync(join(fx.logDir, codexArgvFile), "utf8");
    expect(codexArgv).toContain("[--sandbox]\n[read-only]");
    expect(codexArgv).toContain(
      '[-c]\n[shell_environment_policy.inherit="core"]',
    );
    // The account configuration's own `shell_environment_policy.set` applies
    // after `inherit`, so the core set is also the policy's whitelist and
    // each kept name is set after it from the worker's own environment.
    expect(codexArgv).toContain("shell_environment_policy.include_only=");
    expect(codexArgv).toContain(
      `[shell_environment_policy.set.HOME=${JSON.stringify(fx.home)}]`,
    );
    expect(codexArgv).not.toContain("dangerously-bypass");
    // Codex declares a read-only sandbox, so its read-only worker has a shell.
    const codexPrompt = readFileSync(
      join(fx.logDir, codexArgvFile.replace(/\.argv$/, ".stdin")),
      "utf8",
    );
    expect(codexPrompt).toContain("git log, git blame and rg");
    expect(codexPrompt).not.toContain("Allowed tools:");

    const ocRes = runJig(fx, [
      "worker",
      "run",
      "--role",
      "oc_scout",
      "--mode",
      "ro",
      "--brief",
      b,
    ]);
    expectSpawnExit(ocRes, 0, "opencode ro run");
    const ocManifest = JSON.parse(ocRes.stdout.toString()) as WorkerManifest;
    expect(ocManifest.briefs[0]?.usage).toBe("complete");
    expect(ocManifest.briefs[0]?.cost_micros).toBe(12_000);
    expect(
      readFileSync(must(ocManifest.briefs[0]?.outbox_md, "oc outbox"), "utf8"),
    ).toContain("OpenCode checked a.ts:1");
    const ocPolicyFile = must(
      readdirSync(fx.logDir).find((f) => f.endsWith(".policy.json")),
      "opencode policy file",
    );
    const ocPolicy = JSON.parse(
      readFileSync(join(fx.logDir, ocPolicyFile), "utf8"),
    ) as {
      policies: Array<{ action: string; resource: string; effect: string }>;
    };
    expect(ocPolicy.policies).toContainEqual({
      action: "tool.use",
      resource: "edit:*",
      effect: "deny",
    });
    expect(ocPolicy.policies).toContainEqual({
      action: "tool.use",
      resource: "shell:*",
      effect: "deny",
    });
  });

  test("a read-only run that changes the tree fails with tree_clean: false on the sandbox and the allowlist path", () => {
    const fx = createFixture();
    const b = writeBrief(fx.dir, "b.md", "Inspect a.ts");

    // Sandbox path: Codex runs in its read-only sandbox with a shell.
    const sandboxRun = runJig(
      fx,
      ["worker", "run", "--role", "codex_scout", "--mode", "ro", "--brief", b],
      { FAKE_MODE: "mutate-tracked" },
    );
    expectSpawnExit(sandboxRun, 1, "codex ro tracked mutation");
    const sandboxManifest = JSON.parse(
      sandboxRun.stdout.toString(),
    ) as WorkerManifest;
    expect(sandboxManifest.tree_clean).toBe(false);
    expect(sandboxManifest.briefs[0]?.status).toBe("failed");
    gitSync(fx.repo, "checkout", "--", "a.ts");

    // Allowlist path: Claude Code keeps its read-only tool list.
    const allowlistRun = runJig(
      fx,
      ["worker", "run", "--role", "scout", "--brief", b],
      { FAKE_MODE: "mutate-tracked" },
    );
    expectSpawnExit(allowlistRun, 1, "claude ro tracked mutation");
    const allowlistManifest = JSON.parse(
      allowlistRun.stdout.toString(),
    ) as WorkerManifest;
    expect(allowlistManifest.tree_clean).toBe(false);
    expect(allowlistManifest.briefs[0]?.status).toBe("failed");
    const claudePrompt = must(
      readdirSync(fx.logDir).find(
        (f) => !f.startsWith("codex-") && f.endsWith(".stdin"),
      ),
      "claude prompt file",
    );
    expect(readFileSync(join(fx.logDir, claudePrompt), "utf8")).toContain(
      "Do not edit files or run commands. Allowed tools: Read, Grep, Glob.",
    );
  });

  test("parent SIGTERM tears down detached worker process group and removes ephemeral patch worktrees", async () => {
    const fx = createFixture();
    const b = writeBrief(fx.dir, "sig.md", "Hang until SIGTERM");
    const child = Bun.spawn(
      [
        "bun",
        "--no-env-file",
        `--config=${BUNFIG}`,
        JIG_SCRIPT,
        "worker",
        "run",
        "--role",
        "implement",
        "--timeout",
        "30s",
        "--brief",
        b,
      ],
      {
        cwd: fx.repo,
        env: { ...fx.baseEnv, FAKE_MODE: "patch-hang" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    // Poll with deadline until fake worker writes its background child's pid.
    const deadline = currentMs() + 10_000;
    let bgPid: number | null = null;
    while (currentMs() < deadline) {
      const files = readdirSync(fx.logDir).filter((f) => f.endsWith(".bgpid"));
      if (files[0] !== undefined) {
        const raw = readFileSync(join(fx.logDir, files[0]), "utf8").trim();
        if (/^\d+$/.test(raw)) {
          bgPid = Number(raw);
          break;
        }
      }
      await Bun.sleep(30);
    }
    const targetPid = must(bgPid, "background child pid");

    // Send SIGTERM to the parent `jig worker` CLI and await termination.
    child.kill("SIGTERM");
    await child.exited;

    // Descendant process must be gone (poll briefly for OS reap).
    const reapDeadline = currentMs() + 5_000;
    let alive = true;
    while (currentMs() < reapDeadline) {
      try {
        process.kill(targetPid, 0);
        await Bun.sleep(25);
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);

    // Every ephemeral patch worktree must be removed.
    const worktrees = gitSync(fx.repo, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "));
    expect(worktrees).toHaveLength(1);
  });
});
