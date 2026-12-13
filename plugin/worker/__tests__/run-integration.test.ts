/**
 * End-to-end integration tests for `jig worker run` and `jig worker check`
 * through `plugin/jig.ts` in isolated subprocesses with fake harness binaries
 * and fake credential commands. Covers parallel `ro`/`patch`, `inplace`,
 * gitignored-safe `tree_clean`, worktree teardown on success/error/timeout,
 * process-group teardown, env stripping & redaction, `blocked` (exit 4),
 * telemetry schema, `pass_usage` best-effort write, TTL auto-reaping, and the
 * resolved per-brief timeout stated as the prompt's closing deadline line.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { passUsageOf } from "../../dispatch/lib/pass-usage.ts";
import { closeStateDb, stateDb } from "../../dispatch/lib/state.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import { KEEP_MARKER } from "../reaper.ts";
import type {
  WorkerBriefResult,
  WorkerManifest,
  WorkerTelemetryRecord,
} from "../types.ts";

const JIG_SCRIPT = resolve(import.meta.dir, "../../jig.ts");
const BUNFIG = resolve(import.meta.dir, "../../gc/bunfig.toml");
const SECRET_KEY = "sk-worker-test-secret-0123456789abcdef";

const tempDirs: string[] = [];

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined)
    throw new Error(`expected ${label} to be defined`);
  return value;
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-worker-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function gitSync(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(res, 0, `git ${args.join(" ")}`);
  return res.stdout.toString();
}

function writeExecutable(path: string, content: string): string {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
}

function makeRepo(baseDir: string, jigYaml: string): string {
  const origin = join(baseDir, "origin.git");
  const seed = join(baseDir, "seed");
  const clone = join(baseDir, "repo");
  mkdirSync(seed, { recursive: true });
  gitSync(baseDir, "init", "-q", "--bare", "-b", "main", origin);
  gitSync(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(seed, "b.ts"), "export const b = 2;\n");
  writeFileSync(join(seed, ".gitignore"), "cache/\n");
  mkdirSync(join(seed, ".config"), { recursive: true });
  writeFileSync(join(seed, ".config/jig.yaml"), jigYaml);
  gitSync(seed, "add", "-A");
  gitSync(seed, "commit", "-q", "-m", "seed");
  gitSync(seed, "push", "-q", origin, "main");
  gitSync(baseDir, "clone", "-q", origin, clone);
  return clone;
}

const FAKE_CLAUDE = `#!/bin/sh
id="$$-$RANDOM"
cat > "$FAKE_LOG/$id.stdin"
for a in "$@"; do printf '[%s]\\n' "$a"; done > "$FAKE_LOG/$id.argv"
env > "$FAKE_LOG/$id.env"
date +%s%N > "$FAKE_LOG/$id.started"
case "$FAKE_MODE" in
  ok)
    if [ -n "$FAKE_SLEEP" ]; then sleep "$FAKE_SLEEP"; fi
    date +%s%N > "$FAKE_LOG/$id.finished"
    printf '{"type":"result","subtype":"success","is_error":false,"num_turns":2,"result":"Found constant in a.ts:1 and b.ts:1 (token %s)","total_cost_usd":0.025,"usage":{"input_tokens":100,"cache_creation_input_tokens":10,"cache_read_input_tokens":400,"output_tokens":50}}' "$ANTHROPIC_AUTH_TOKEN"
    ;;
  blocked)
    printf '{"is_error":false,"result":"BLOCKED: Which module owns the schema?","usage":{"input_tokens":20,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":10}}'
    ;;
  fail)
    echo "boom $ANTHROPIC_AUTH_TOKEN" >&2
    exit 3
    ;;
  hang)
    printf 'partial answer before timeout\\n'
    sleep 30 &
    echo $! > "$FAKE_LOG/$id.bgpid"
    wait
    ;;
  mutate-tracked)
    echo "export const a = 999;" > a.ts
    printf '{"is_error":false,"result":"edited a.ts","usage":{}}'
    ;;
  mutate-untracked)
    echo "oops" > rogue.txt
    printf '{"is_error":false,"result":"wrote rogue.txt","usage":{}}'
    ;;
  mutate-ignored)
    mkdir -p cache
    echo "cached" > cache/build.tmp
    printf '{"is_error":false,"result":"checked a.ts:1","usage":{}}'
    ;;
  patch-edit)
    if grep -q "BRIEF_ONE" "$FAKE_LOG/$id.stdin"; then
      echo "export const a = 10;" > a.ts
      echo "export const createdOne = true;" > new-one.ts
      printf '{"is_error":false,"result":"patched a.ts:1 and new-one.ts:1","usage":{}}'
    else
      echo "export const b = 20;" > b.ts
      git -c user.name=W -c user.email=w@example.com add b.ts
      git -c user.name=W -c user.email=w@example.com commit -q -m "worker commit"
      mkdir -p "app/[id]"
      echo "export const createdTwo = true;" > "app/[id]/page.tsx"
      printf '{"is_error":false,"result":"patched b.ts:1 and app/[id]/page.tsx:1","usage":{}}'
    fi
    ;;
  patch-fail)
    echo "dirty" > a.ts
    echo "patch failed" >&2
    exit 4
    ;;
  patch-hang)
    echo "dirty" > a.ts
    sleep 30 &
    echo $! > "$FAKE_LOG/$id.bgpid"
    wait
    ;;
  inplace-edit)
    echo "export const a = 42;" > a.ts
    printf '{"is_error":false,"result":"updated a.ts:1 in place","usage":{}}'
    ;;
esac
`;

const FAKE_CODEX = `#!/bin/sh
id="codex-$$"
cat > "$FAKE_LOG/$id.stdin"
for a in "$@"; do printf '[%s]\\n' "$a"; done > "$FAKE_LOG/$id.argv"
env > "$FAKE_LOG/$id.env"
case "$FAKE_MODE" in
  mutate-tracked)
    echo "export const a = 999;" > a.ts
    printf 'edited a.ts:1\\n'
    ;;
  *)
    printf 'Codex scout saw a.ts:1\\n'
    ;;
esac
`;

const FAKE_OPENCODE = `#!/bin/sh
id="oc-$$"
for a in "$@"; do printf '[%s]\\n' "$a"; done > "$FAKE_LOG/$id.argv"
env > "$FAKE_LOG/$id.env"
cp "$XDG_CONFIG_HOME/opencode/opencode.json" "$FAKE_LOG/$id.policy.json"
printf '{"type":"text","sessionID":"ses_1234567890","part":{"text":"OpenCode checked a.ts:1"}}\\n'
printf '{"type":"step_finish","sessionID":"ses_1234567890","part":{"cost":0.012,"tokens":{"input":80,"output":30,"reasoning":5,"cache":{"read":200,"write":10}}}}\\n'
`;

interface HarnessFixture {
  dir: string;
  home: string;
  jigHome: string;
  binDir: string;
  logDir: string;
  repo: string;
  stateDir: string;
  baseEnv: Record<string, string>;
}

function createFixture(
  options: { jigYaml?: string; credScript?: string } = {},
): HarnessFixture {
  const dir = makeTempDir();
  const home = join(dir, "home");
  const jigHome = join(home, ".jig");
  const binDir = join(dir, "bin");
  const logDir = join(dir, "log");
  mkdirSync(jigHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const claudeCfg = join(home, "profiles", "claude-router");
  const codexCfg = join(home, "profiles", "codex-sub");
  const ocCfg = join(home, "profiles", "oc-router");
  mkdirSync(claudeCfg, { recursive: true });
  mkdirSync(codexCfg, { recursive: true });
  mkdirSync(ocCfg, { recursive: true });

  writeExecutable(join(binDir, "claude"), FAKE_CLAUDE);
  writeExecutable(join(binDir, "codex"), FAKE_CODEX);
  writeExecutable(join(binDir, "opencode"), FAKE_OPENCODE);
  const credBin = writeExecutable(
    join(binDir, "cred-helper"),
    options.credScript ?? `#!/bin/sh\nprintf '%s' '${SECRET_KEY}'\n`,
  );

  writeFileSync(
    join(jigHome, "dispatch.yaml"),
    `credential_command: [${credBin}]
credential_env: [VAULT_SESSION_TOKEN]
accounts:
  - name: router-claude
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/router/credential
    billing: pay-per-token
    spend_cap: { daily: "25.00", per_run: "2.00", timezone: UTC }
    max_per_account: 4
  - name: sub-codex
    vendor: codex
    config_dir: ${codexCfg}
    identity: user@example.com
    max_per_account: 2
  - name: router-oc
    kind: provider
    harness: opencode
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/oc/credential
    billing: pay-per-token
    spend_cap: { daily: "10.00", timezone: UTC }
    max_per_account: 2
workers:
  max_concurrency: 4
  default_timeout: 30s
  ttl: 24h
  roles:
    scout:
      account: router-claude
      effort: low
    implement:
      account: router-claude
    codex_scout:
      account: sub-codex
    oc_scout:
      account: router-oc
    timed_scout:
      account: router-claude
      timeout: 90s
`,
  );

  const repo = makeRepo(
    dir,
    options.jigYaml ??
      "dispatch:\n  allowed_providers: [anthropic, openai, openrouter]\n",
  );
  const stateDir = join(home, ".local", "state", "jig", "workers");

  const baseEnv: Record<string, string> = {
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    HOME: home,
    JIG_HOME: jigHome,
    FAKE_LOG: logDir,
    FAKE_MODE: "ok",
    RRC_DEADLINE_GRACE_MS: "100",
    CLAUDE_CODE_SESSION_ID: "parent-sess-42",
    // Ambient parent secrets that must be stripped before spawning.
    ANTHROPIC_API_KEY: "parent-anthropic-secret",
    CLAUDE_CODE_OAUTH_TOKEN: "parent-oauth-secret",
    CLAUDECODE: "1",
    CODEX_THREAD_ID: "parent-codex-thread",
    VAULT_SESSION_TOKEN: "vault-secret-for-cred-cmd-only",
    LINEAR_API_KEY: "parent-linear-secret",
    TELEGRAM_BOT_TOKEN: "parent-telegram-secret",
    SSH_AUTH_SOCK: "/tmp/parent-ssh.sock",
    KEEP_BENIGN_VAR: "still-here",
  };

  return { dir, home, jigHome, binDir, logDir, repo, stateDir, baseEnv };
}

function runJig(
  fx: HarnessFixture,
  args: string[],
  envOverrides: Record<string, string> = {},
) {
  return Bun.spawnSync(
    ["bun", "--no-env-file", `--config=${BUNFIG}`, JIG_SCRIPT, ...args],
    {
      cwd: fx.repo,
      env: { ...fx.baseEnv, ...envOverrides },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

function writeBrief(dir: string, name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

function allTextUnder(root: string): string {
  if (!existsSync(root)) return "";
  const chunks: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else chunks.push(readFileSync(p, "utf8"));
    }
  };
  walk(root);
  return chunks.join("\n");
}

describe("jig worker run end-to-end", () => {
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
    expect(childEnv).not.toContain("parent-");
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

    // Verify best-effort pass_usage row was recorded into existing state.sqlite.
    const usageRow = passUsageOf(
      `worker:${manifest.run_id}:${first.id}`,
      dispatchRoot,
    );
    closeStateDb(dispatchRoot);
    expect(usageRow).not.toBeNull();
    expect(usageRow?.stage).toBe("worker:scout");
    expect(usageRow?.costMicros).toBe(25_000);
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

  /**
   * Runs one brief with `args` and returns the prompt the fake harness read
   * on standard input, with the times just before and after the run.
   */
  function promptOfRun(args: string[]): {
    prompt: string;
    beforeMs: number;
    afterMs: number;
  } {
    const fx = createFixture();
    const b = writeBrief(fx.dir, "deadline.md", "Find where a is defined.");
    const beforeMs = currentMs();
    const res = runJig(fx, ["worker", "run", ...args, "--brief", b]);
    const afterMs = currentMs();
    expectSpawnExit(res, 0, `worker run ${args.join(" ")}`);
    const stdinFiles = readdirSync(fx.logDir).filter((f) =>
      f.endsWith(".stdin"),
    );
    expect(stdinFiles).toHaveLength(1);
    const prompt = readFileSync(
      join(fx.logDir, must(stdinFiles[0], "stdin file")),
      "utf8",
    );
    return { prompt, beforeMs, afterMs };
  }

  function expectDeadlineLine(
    run: { prompt: string; beforeMs: number; afterMs: number },
    words: string,
    seconds: number,
  ): void {
    const last = must(run.prompt.trimEnd().split("\n").at(-1), "last line");
    expect(last).toStartWith(
      `This worker runs under a deadline of ${words} (${seconds} seconds), until `,
    );
    expect(last).toContain(
      "The deadline is a backstop against a stuck worker, not a budget to pace the work against:",
    );
    const end = must(/until (\S+) \(UTC\)/.exec(last)?.[1], "end time");
    expect(end).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    const endMs = parseMs(end);
    expect(endMs).toBeGreaterThanOrEqual(run.beforeMs + seconds * 1000);
    expect(endMs).toBeLessThanOrEqual(run.afterMs + seconds * 1000);
    // The line follows the static preamble and the brief, so both stay a
    // prefix that workers of the same brief share in the prompt cache.
    const briefAt = run.prompt.indexOf("Find where a is defined.");
    const briefEndAt = run.prompt.indexOf("--- END OF BRIEF ---");
    expect(briefAt).toBeGreaterThan(run.prompt.indexOf("--- BRIEF ---"));
    expect(briefEndAt).toBeGreaterThan(briefAt);
    expect(run.prompt.indexOf("runs under a deadline")).toBeGreaterThan(
      briefEndAt,
    );
    // Not the machine default (`workers.default_timeout: 30s`).
    expect(run.prompt).not.toContain("deadline of 30 seconds");
  }

  test("states a non-default --timeout as the prompt's closing deadline line", () => {
    const run = promptOfRun(["--role", "scout", "--timeout", "4m"]);
    expectDeadlineLine(run, "4 minutes", 240);
  });

  test("states a role's own timeout as the prompt's closing deadline line", () => {
    const run = promptOfRun(["--role", "timed_scout", "--mode", "ro"]);
    expectDeadlineLine(run, "1 minute 30 seconds", 90);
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
