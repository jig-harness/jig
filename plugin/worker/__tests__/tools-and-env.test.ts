/**
 * Unit tests for `jig worker` execution modes, `--tools` allowlists, per-harness
 * command/policy builders (`claude`, `codex`, `opencode`), prompt framing,
 * blocked detection, cited-path extraction, environment stripping, redaction,
 * and TTL auto-reaping.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHarness } from "../../shared/agent-harness/index.ts";
import { opencode } from "../../shared/agent-harness/opencode.ts";
import { openSecretScope, rememberSecret } from "../../shared/credentials.ts";
import { lockIdentity } from "../../shared/liveness.ts";
import { fakeHarness } from "../../shared/__tests__/fake-harness.ts";
import { currentIso, currentMs, isoFromMs } from "../../shared/time.ts";
import { redactWorkerText, stripSecretNamedVariables } from "../env.ts";
import { leasesDir } from "../leases.ts";
import { KEEP_MARKER, reapExpiredRuns } from "../reaper.ts";
import {
  buildHarnessCommand,
  buildOpenCodePolicy,
  buildWorkerPrompt,
  WORKER_BRIEF_END,
  extractCitedPaths,
  extractOpenCodeText,
  hasReadOnlyShell,
  openCodePolicyFor,
  parseBlockedResponse,
  parseClaudeJsonOutput,
  parseOpenCodeOutput,
  readOnlyBoundary,
  resolveWorkerMode,
  resolveWorkerTools,
} from "../tools.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-worker-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("mode and --tools resolution", () => {
  test("infers built-in default modes and refuses custom roles without --mode", () => {
    expect(resolveWorkerMode("scout", undefined)).toEqual({
      ok: true,
      value: "ro",
    });
    expect(resolveWorkerMode("review", undefined)).toEqual({
      ok: true,
      value: "ro",
    });
    expect(resolveWorkerMode("implement", undefined)).toEqual({
      ok: true,
      value: "patch",
    });
    expect(resolveWorkerMode("custom", "ro")).toEqual({
      ok: true,
      value: "ro",
    });
    const missing = resolveWorkerMode("custom", undefined);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.failure.reason).toContain("--mode");
  });

  test("in --mode ro narrows Read/Grep/Glob and rejects any mutating or unknown tool pre-spawn", () => {
    expect(resolveWorkerTools("ro", undefined)).toEqual({
      ok: true,
      value: ["Read", "Grep", "Glob"],
    });
    expect(resolveWorkerTools("ro", "read,grep")).toEqual({
      ok: true,
      value: ["Read", "Grep"],
    });
    for (const bad of [
      "Edit",
      "Write",
      "NotebookEdit",
      "Bash",
      "Read,Bash",
      "WebFetch",
      "constructor",
      "toString",
      "",
    ]) {
      const res = resolveWorkerTools("ro", bad);
      expect(res.ok).toBe(false);
    }
  });

  test("in patch/inplace allows narrowing tools", () => {
    expect(resolveWorkerTools("patch", undefined)).toEqual({
      ok: true,
      value: null,
    });
    expect(resolveWorkerTools("patch", "Read,Edit,Bash")).toEqual({
      ok: true,
      value: ["Read", "Edit", "Bash"],
    });
  });
});

describe("per-harness command and policy builders", () => {
  test("claude --mode ro enforces positive allowlist, disallowedTools, and isolated settings flags", () => {
    const spec = buildHarnessCommand({
      vendor: "claude",
      mode: "ro",
      tools: ["Read", "Grep"],
      model: "claude-sonnet-4",
      effort: "low",
      title: "scout",
      prompt: "inspect foo",
    });
    expect(spec.stdin).toBe("inspect foo");
    expect(spec.argv).toContain("--tools");
    expect(spec.argv[spec.argv.indexOf("--tools") + 1]).toBe("Read,Grep");
    expect(spec.argv[spec.argv.indexOf("--allowedTools") + 1]).toBe(
      "Read,Grep",
    );
    const disallowed =
      spec.argv[spec.argv.indexOf("--disallowedTools") + 1] ?? "";
    expect(disallowed).toContain("Edit");
    expect(disallowed).toContain("Write");
    expect(disallowed).toContain("NotebookEdit");
    expect(disallowed).toContain("Bash");
    expect(disallowed).toContain("Glob");
    expect(spec.argv).toContain("--no-session-persistence");
    expect(spec.argv).toContain("--strict-mcp-config");
    expect(spec.argv[spec.argv.indexOf("--setting-sources") + 1]).toBe("");
    expect(spec.argv).toContain("--output-format");
    expect(spec.argv[spec.argv.indexOf("--output-format") + 1]).toBe("json");
    expect(spec.argv).not.toContain("--dangerously-skip-permissions");
  });

  test("codex --mode ro enforces --sandbox read-only and never bypasses sandbox", () => {
    const spec = buildHarnessCommand({
      vendor: "codex",
      mode: "ro",
      tools: ["Read", "Grep", "Glob"],
      model: "o4-mini",
      effort: "low",
      title: "scout",
      prompt: "inspect foo",
      baseEnv: {
        HOME: "/home/scout",
        PATH: "/usr/local/bin:/usr/bin",
        LOGNAME: "scout",
        OPENAI_API_KEY: "worker-secret",
      },
    });
    expect(spec.argv.slice(0, 8)).toEqual([
      "codex",
      "exec",
      "--sandbox",
      "read-only",
      "-c",
      "mcp_servers={}",
      "-c",
      'shell_environment_policy.inherit="core"',
    ]);
    expect(spec.argv).not.toContain(
      "--dangerously-bypass-approvals-and-sandbox",
    );
    // Codex applies the account configuration's `shell_environment_policy.set`
    // before the whitelist, so the read-only command also sets each kept name
    // from the worker's environment, after the account configuration. A name
    // the worker does not hold is left out of the whitelist.
    const includeOnly = spec.argv.find((arg) =>
      arg.startsWith("shell_environment_policy.include_only="),
    );
    expect(includeOnly).toBe(
      'shell_environment_policy.include_only=["HOME", "LOGNAME", "PATH"]',
    );
    expect(spec.argv).toContain(
      'shell_environment_policy.set.HOME="/home/scout"',
    );
    expect(spec.argv).toContain(
      'shell_environment_policy.set.PATH="/usr/local/bin:/usr/bin"',
    );
    expect(spec.argv).toContain('shell_environment_policy.set.LOGNAME="scout"');
    // Only the worker's core names are kept: the credential it holds never
    // reaches the shell.
    expect(spec.argv.join(" ")).not.toContain("OPENAI_API_KEY");
    expect(spec.argv.at(-1)).toBe("-");
    expect(spec.stdin).toBe("inspect foo");
  });

  test("codex --mode ro leaves a withheld core name out of the shell policy", () => {
    const spec = buildHarnessCommand({
      vendor: "codex",
      mode: "ro",
      tools: null,
      model: null,
      effort: null,
      title: "scout",
      prompt: "inspect foo",
      baseEnv: { HOME: "/home/scout", TMP: "/tmp/scout" },
      withheld: ["tmp"],
    });
    // A name the machine withholds is not the shell's, whatever its letter
    // case: its value never reaches the command line, and its name stays out
    // of the whitelist too.
    const includeOnly = spec.argv.find((arg) =>
      arg.startsWith("shell_environment_policy.include_only="),
    );
    expect(includeOnly).toBe('shell_environment_policy.include_only=["HOME"]');
    expect(spec.argv).toContain(
      'shell_environment_policy.set.HOME="/home/scout"',
    );
    expect(spec.argv.join(" ")).not.toContain("/tmp/scout");
  });

  test("codex write modes leave the shell environment policy alone", () => {
    const spec = buildHarnessCommand({
      vendor: "codex",
      mode: "patch",
      tools: null,
      model: null,
      effort: null,
      title: "implement",
      prompt: "edit foo",
    });
    expect(spec.argv.slice(0, 4)).toEqual([
      "codex",
      "exec",
      "--sandbox",
      "workspace-write",
    ]);
    expect(spec.argv.join(" ")).not.toContain("shell_environment_policy");
  });

  test("a read-only worker gets a shell only where the harness declares a read-only sandbox", () => {
    expect(readOnlyBoundary("codex")).toBe("sandbox");
    expect(readOnlyBoundary("claude")).toBe("allowlist");
    expect(readOnlyBoundary("opencode")).toBe("allowlist");
    expect(readOnlyBoundary("no-such-harness")).toBe("allowlist");
    expect(hasReadOnlyShell("ro", "codex")).toBe(true);
    expect(hasReadOnlyShell("patch", "codex")).toBe(false);
    expect(hasReadOnlyShell("ro", "claude")).toBe(false);

    // A registered harness that declares the sandbox does not get the shell:
    // `buildHarnessCommand` starts OpenCode for it, not its own sandbox.
    const remove = registerHarness({
      ...fakeHarness,
      capabilities: { ...fakeHarness.capabilities, readOnlySandbox: true },
    });
    try {
      expect(readOnlyBoundary(fakeHarness.name)).toBe("allowlist");
      expect(hasReadOnlyShell("ro", fakeHarness.name)).toBe(false);
    } finally {
      remove();
    }

    // Without a sandbox the read-only allowlist stays: Claude Code is denied
    // its shell, OpenCode's policy denies its shell action.
    const claude = buildHarnessCommand({
      vendor: "claude",
      mode: "ro",
      tools: ["Read", "Grep", "Glob"],
      model: null,
      effort: null,
      title: "scout",
      prompt: "inspect foo",
    });
    expect(claude.argv[claude.argv.indexOf("--tools") + 1]).toBe(
      "Read,Grep,Glob",
    );
    expect(
      claude.argv[claude.argv.indexOf("--disallowedTools") + 1] ?? "",
    ).toContain("Bash");
    const opencodePolicy = JSON.parse(
      buildOpenCodePolicy({
        provider: "openrouter",
        baseUrl: null,
        mode: "ro",
        tools: ["Read", "Grep", "Glob"],
      }).globalPolicyJson,
    ) as {
      policies: Array<{ action: string; resource: string; effect: string }>;
    };
    expect(opencodePolicy.policies).toContainEqual({
      action: "tool.use",
      resource: "shell:*",
      effect: "deny",
    });
  });

  test("a harness whose worker command Jig does not build gets OpenCode's read-only policy", () => {
    const remove = registerHarness(fakeHarness);
    try {
      const spec = buildHarnessCommand({
        vendor: fakeHarness.name,
        mode: "ro",
        tools: null,
        model: null,
        effort: null,
        title: "scout",
        prompt: "inspect foo",
      });
      // The fallback runs OpenCode's command, so OpenCode's policy is what
      // keeps that worker to `--mode ro`: the launch applies it for this
      // harness as it does for OpenCode itself.
      expect(spec.argv[0]).toBe(opencode.program);
      const policy = openCodePolicyFor(fakeHarness.name, {
        provider: "openrouter",
        baseUrl: null,
        mode: "ro",
        tools: null,
      });
      if (policy === null) throw new Error("expected an OpenCode policy");
      const globalDoc = JSON.parse(policy.globalPolicyJson) as {
        policies: Array<{ action: string; resource: string; effect: string }>;
      };
      expect(globalDoc.policies).toContainEqual({
        action: "tool.use",
        resource: "shell:*",
        effect: "deny",
      });
      expect(globalDoc.policies).toContainEqual({
        action: "tool.use",
        resource: "edit:*",
        effect: "deny",
      });
    } finally {
      remove();
    }
  });

  test("a harness whose own worker command keeps the mode gets no OpenCode policy", () => {
    const input = {
      provider: "openrouter",
      baseUrl: null,
      mode: "ro" as const,
      tools: null,
    };
    // Claude Code and Codex keep the worker to `--mode` on their own command
    // line, where OpenCode's command carries it only in this policy.
    expect(openCodePolicyFor("claude", input)).toBeNull();
    expect(openCodePolicyFor("codex", input)).toBeNull();
    expect(openCodePolicyFor("opencode", input)).not.toBeNull();
  });

  test("opencode --mode ro emits earliest-wins global policies and last-wins read-only permissions", () => {
    const policy = buildOpenCodePolicy({
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api",
      mode: "ro",
      tools: ["Read", "Grep"],
    });
    const globalDoc = JSON.parse(policy.globalPolicyJson) as {
      policies: Array<{ action: string; resource: string; effect: string }>;
    };
    expect(globalDoc.policies).toContainEqual({
      action: "provider.use",
      resource: "openrouter",
      effect: "allow",
    });
    expect(globalDoc.policies).toContainEqual({
      action: "tool.use",
      resource: "edit:*",
      effect: "deny",
    });
    expect(globalDoc.policies).toContainEqual({
      action: "tool.use",
      resource: "shell:*",
      effect: "deny",
    });
    expect(globalDoc.policies).toContainEqual({
      action: "tool.use",
      resource: "glob:*",
      effect: "deny",
    });

    const inlineDoc = JSON.parse(policy.inlineConfigJson) as {
      permissions: Array<{ action: string; resource: string; effect: string }>;
    };
    expect(inlineDoc.permissions[0]).toEqual({
      action: "*",
      resource: "*",
      effect: "deny",
    });
    expect(inlineDoc.permissions).toContainEqual({
      action: "read",
      resource: "*",
      effect: "allow",
    });
    expect(inlineDoc.permissions).toContainEqual({
      action: "grep",
      resource: "*",
      effect: "allow",
    });
    expect(inlineDoc.permissions).toContainEqual({
      action: "edit",
      resource: "*",
      effect: "deny",
    });
  });
});

describe("prompt framing, blocked parsing, cited paths, and output parsers", () => {
  test("preamble states the contract without a role persona; the deadline closes the prompt", () => {
    const startedMs = 1_770_000_000_000;
    const prompt = buildWorkerPrompt({
      mode: "ro",
      tools: ["Read", "Grep", "Glob"],
      readOnlyShell: false,
      timeoutMs: 180_000,
      startedMs,
      briefText: "Where is foo defined?",
    });
    expect(prompt).toContain("one-shot");
    expect(prompt).toContain("Cite file:line");
    expect(prompt).toContain("BLOCKED:");
    expect(prompt).toContain("Where is foo defined?");
    expect(prompt).toContain(
      "Do not edit files or run commands. Allowed tools: Read, Grep, Glob.",
    );
    expect(prompt).toContain(
      `This worker runs under a deadline of 3 minutes (180 seconds), until ${isoFromMs(startedMs + 180_000)} (UTC), after which it is stopped. The deadline is a backstop against a stuck worker, not a budget to pace the work against:`,
    );
    expect(prompt.trimEnd().split("\n").at(-1)).toStartWith(
      "This worker runs under a deadline of",
    );
  });

  test("a read-only worker inside a read-only sandbox is told it may run read commands", () => {
    const prompt = buildWorkerPrompt({
      mode: "ro",
      tools: ["Read", "Grep", "Glob"],
      readOnlyShell: true,
      timeoutMs: 180_000,
      startedMs: 1_770_000_000_000,
      briefText: "When did foo change?",
    });
    expect(prompt).toContain("Do not edit files.");
    expect(prompt).toContain("git log, git blame and rg");
    expect(prompt).not.toContain("run commands");
    expect(prompt).not.toContain("Allowed tools:");
  });

  test("the deadline line follows the brief, so the preamble and brief stay a shared prefix", () => {
    const brief = "Review the diff in plugin/worker.";
    const early = buildWorkerPrompt({
      mode: "ro",
      tools: null,
      readOnlyShell: false,
      timeoutMs: 240_000,
      startedMs: 1_770_000_000_000,
      briefText: brief,
    });
    const later = buildWorkerPrompt({
      mode: "ro",
      tools: null,
      readOnlyShell: false,
      timeoutMs: 90_000,
      startedMs: 1_770_000_003_000,
      briefText: brief,
    });
    const prefixOf = (prompt: string): string =>
      prompt.slice(
        0,
        prompt.indexOf(WORKER_BRIEF_END) + WORKER_BRIEF_END.length,
      );
    expect(prefixOf(early)).toBe(prefixOf(later));
    expect(prefixOf(early)).toContain(brief);
    expect(prefixOf(early)).not.toContain("runs under a deadline");
    expect(early.indexOf("runs under a deadline")).toBeGreaterThan(
      early.indexOf(brief),
    );
  });

  test("a brief without a positive timeout carries no deadline line", () => {
    const prompt = buildWorkerPrompt({
      mode: "patch",
      tools: null,
      readOnlyShell: false,
      timeoutMs: 0,
      startedMs: 1_770_000_000_000,
      briefText: "Edit a.ts",
    });
    expect(prompt).not.toContain("runs under a deadline");
    expect(prompt).not.toContain("deadline this run is held to");
    expect(prompt.trimEnd().endsWith(WORKER_BRIEF_END)).toBe(true);
  });

  test("states a fractional timeout and its exact millisecond end", () => {
    const startedMs = 1_770_000_000_000;
    const prompt = buildWorkerPrompt({
      mode: "ro",
      tools: null,
      readOnlyShell: false,
      timeoutMs: 400,
      startedMs,
      briefText: "Inspect a.ts",
    });
    expect(prompt).toContain(
      `deadline of 400 milliseconds (0.4 seconds), until ${isoFromMs(startedMs + 400)} (UTC)`,
    );
  });

  test("detects BLOCKED responses and ignores normal answers", () => {
    expect(
      parseBlockedResponse("BLOCKED: Which module should be edited?"),
    ).toBe("Which module should be edited?");
    expect(
      parseBlockedResponse("JIG_WORKER_STATUS: BLOCKED\nNeed API key scope."),
    ).toBe("Need API key scope.");
    expect(parseBlockedResponse("## Blocked: 0 issues found.")).toBeNull();
    expect(parseBlockedResponse("Found in src/app.ts:42.")).toBeNull();
  });

  test("extracts deduplicated cited repo paths while ignoring URLs and traversal", () => {
    const text = [
      "Checked `plugin/worker/cli.ts:12-30` and plugin/worker/runner.ts:88.",
      "Also saw README.md:5 and https://example.com/plugin/not-a-path.ts:9.",
      "Repeated plugin/worker/cli.ts:99 and skipped ../outside/file.ts and /etc/passwd.",
    ].join("\n");
    expect(extractCitedPaths(text)).toEqual([
      "plugin/worker/cli.ts",
      "plugin/worker/runner.ts",
      "README.md",
    ]);
  });

  test("parses Claude JSON output and OpenCode NDJSON text events", () => {
    const claude = parseClaudeJsonOutput(
      JSON.stringify({
        is_error: false,
        num_turns: 2,
        result: "Found in a.ts:1",
        total_cost_usd: 0.015,
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 20,
          cache_read_input_tokens: 500,
          output_tokens: 40,
        },
      }),
    );
    expect(claude?.result).toBe("Found in a.ts:1");
    expect(claude?.numTurns).toBe(2);
    expect(claude?.usage?.costUsd).toBe(0.015);
    expect(claude?.usage?.tokens).toEqual({
      input: 100,
      cacheWrite: 20,
      cacheRead: 500,
      output: 40,
    });

    const oc = extractOpenCodeText(
      [
        JSON.stringify({ type: "text", part: { text: "Hello " } }),
        JSON.stringify({ type: "text", part: { text: "world" } }),
        JSON.stringify({ type: "step_finish", part: { cost: 0.01 } }),
      ].join("\n"),
    );
    expect(oc).toBe("Hello world");

    const ocErr = parseOpenCodeOutput(
      [
        JSON.stringify({ type: "text", part: { text: "partial" } }),
        JSON.stringify({ type: "error", error: { message: "quota exceeded" } }),
      ].join("\n"),
    );
    expect(ocErr.isError).toBe(true);
    expect(ocErr.errors).toEqual(["quota exceeded"]);
    expect(ocErr.text).toBe("partial");
  });
});

describe("environment stripping, redaction, and TTL reaper", () => {
  test("strips secret-shaped environment variable names case-insensitively", () => {
    const stripped = stripSecretNamedVariables({
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      KEEP_ME: "ok",
      LINEAR_API_KEY: "secret-1",
      NOTION_TOKEN: "secret-2",
      ACME_CLIENT_SECRET: "secret-3",
      db_password: "secret-4",
      SSH_AUTH_SOCK: "/tmp/sock",
      CUSTOM_CREDENTIAL: "secret-5",
      SOME_PRIVATE_KEY: "secret-6",
    });
    expect(stripped.PATH).toBe("/usr/bin");
    expect(stripped.KEEP_ME).toBe("ok");
    for (const removed of [
      "LINEAR_API_KEY",
      "NOTION_TOKEN",
      "ACME_CLIENT_SECRET",
      "db_password",
      "SSH_AUTH_SOCK",
      "CUSTOM_CREDENTIAL",
      "SOME_PRIVATE_KEY",
    ]) {
      expect(stripped[removed]).toBeUndefined();
    }
  });

  test("redacts exact secrets of length >= 8 (raw, JSON-escaped, and remembered) and ignores short values", () => {
    const key = 'sk-test-"secret"\\0123456789';
    const jsonLine = JSON.stringify({ key });
    expect(redactWorkerText(`a ${key} b ${key}`, [key])).toBe(
      "a <redacted> b <redacted>",
    );
    expect(redactWorkerText(jsonLine, [key])).not.toContain("0123456789");
    expect(redactWorkerText("abc", ["abc"])).toBe("abc");

    const close = openSecretScope("test-redact-scope");
    try {
      const remembered = "sk-remembered-secret-987654321";
      rememberSecret(remembered);
      expect(redactWorkerText(`leaked ${remembered}`, [])).toBe(
        "leaked <redacted>",
      );
    } finally {
      close();
    }
  });

  test("reaps expired completed runs while keeping fresh, --keep, and live-leased runs", () => {
    const state = makeTempDir();
    const nowMs = currentMs();
    const ttlMs = 24 * 3_600_000;
    const oldTs = (nowMs - 25 * 3_600_000) / 1000;

    const expiredDir = join(state, "20261201T000000Z-aaaa1111");
    const keptDir = join(state, "20261201T000000Z-bbbb2222");
    const leasedDir = join(state, "20261201T000000Z-cccc3333");
    const freshDir = join(state, "20261212T000000Z-dddd4444");
    for (const d of [expiredDir, keptDir, leasedDir, freshDir]) {
      mkdirSync(join(d, "outbox"), { recursive: true });
    }
    writeFileSync(join(keptDir, KEEP_MARKER), "");
    writeFileSync(join(state, "telemetry.jsonl"), "{}\n");

    // Backdate expired, kept, and leased runs past TTL.
    for (const d of [expiredDir, keptDir, leasedDir]) {
      utimesSync(d, oldTs, oldTs);
    }

    // Attach a live lease (this test process's own identity) to `leasedDir`.
    const lDir = leasesDir(state);
    mkdirSync(lDir, { recursive: true });
    writeFileSync(
      join(lDir, "live-lease.json"),
      JSON.stringify({
        version: 1,
        id: "live-lease",
        run_id: "20261201T000000Z-cccc3333",
        brief_id: "01-a",
        role: "scout",
        account: "sub-claude",
        acquired_at: currentIso(),
        holder: lockIdentity(process.pid),
      }),
    );

    const result = reapExpiredRuns(ttlMs, { stateDir: state, nowMs });
    expect(result.reaped).toEqual(["20261201T000000Z-aaaa1111"]);
    const remaining = readdirSync(state).sort();
    expect(remaining).toContain("20261201T000000Z-bbbb2222");
    expect(remaining).toContain("20261201T000000Z-cccc3333");
    expect(remaining).toContain("20261212T000000Z-dddd4444");
    expect(remaining).toContain("telemetry.jsonl");
    expect(remaining).toContain("leases");
  });
});
