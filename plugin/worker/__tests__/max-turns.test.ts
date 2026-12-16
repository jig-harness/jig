/**
 * Tests for the worker soft turn budget: `workers.default_max_turns` and
 * `workers.roles.<role>.max_turns` parsing, `--max-turns` validation and
 * precedence, prompt wrap-up guidance after the brief, harness argv
 * forwarding, and turn-cap results in the manifest, telemetry and outbox.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  parseMachineConfigText,
  readMachineConfig,
} from "../../dispatch/lib/machine-config.ts";
import {
  WORKER_EXITS,
  type WorkerCheckResult,
  type WorkerManifest,
  type WorkerTelemetryRecord,
} from "../types.ts";
import { parseClaudeJsonOutput } from "../claude-stream.ts";
import {
  buildHarnessCommand,
  buildWorkerPrompt,
  WORKER_BRIEF_END,
} from "../tools.ts";
import {
  cleanupTempDirs,
  createFixture,
  must,
  runJig,
  SECRET_KEY,
  writeBrief,
} from "./run-fixtures.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-worker-turns-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanupTempDirs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function baseAccountsYaml(dir: string): string {
  return `
credential_command: [/bin/true]
accounts:
  - name: sub-claude
    vendor: claude
    config_dir: ${join(dir, "claude-sub")}
    identity: user@example.com
    max_per_account: 2
  - name: router
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/router/credential
    billing: pay-per-token
    spend_cap: { daily: "10.00", per_run: "1.00", timezone: UTC }
    max_per_account: 4
`;
}

describe("workers max_turns configuration", () => {
  test("parses default_max_turns and role max_turns", () => {
    const dir = makeTempDir();
    const parsed = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  default_max_turns: 12
  roles:
    scout:
      account: router
      max_turns: 4
`,
      "dispatch.yaml",
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.workers?.defaultMaxTurns).toBe(12);
    expect(parsed.value.workers?.roles.scout?.maxTurns).toBe(4);

    const unset = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      account: router
`,
      "dispatch.yaml",
    );
    expect(unset.ok).toBe(true);
    if (!unset.ok) return;
    expect(unset.value.workers?.defaultMaxTurns).toBeUndefined();
    expect(unset.value.workers?.roles.scout?.maxTurns).toBeUndefined();
  });

  test("rejects missing, non-positive, non-integer, non-numeric, unsafe and unknown values", () => {
    const dir = makeTempDir();
    for (const field of ["default_max_turns", "role_max_turns"] as const) {
      const where =
        field === "default_max_turns"
          ? "workers.default_max_turns"
          : "workers.roles.scout.max_turns";
      const yamlFor = (raw: string): string =>
        field === "default_max_turns"
          ? `${baseAccountsYaml(dir)}
workers:
  default_max_turns: ${raw}
  roles:
    scout:
      account: router
`
          : `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      account: router
      max_turns: ${raw}
`;
      for (const raw of [
        "0",
        "-1",
        "1.5",
        "3.5",
        "'3'",
        "abc",
        "true",
        "9007199254740992",
      ]) {
        const parsed = parseMachineConfigText(yamlFor(raw), "dispatch.yaml");
        expect(parsed.ok).toBe(false);
        if (!parsed.ok) {
          expect(parsed.failure.reason).toContain(where);
          expect(parsed.failure.reason).toContain(
            "must be a positive whole number",
          );
        }
      }
    }

    const unknownTop = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  max_turns: 3
`,
      "dispatch.yaml",
    );
    expect(unknownTop.ok).toBe(false);
    if (!unknownTop.ok)
      expect(unknownTop.failure.reason).toContain("unknown key");
  });

  test("accepts dispatch.local.yaml overrides and rejects invalid local values", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(homedir(), ".jig-turns-local-"));
    tempDirs.push(dir);
    const machineFile = join(dir, "dispatch.yaml");
    const localFile = join(dir, "dispatch.local.yaml");
    writeFileSync(
      machineFile,
      `${baseAccountsYaml(dir)}
workers:
  default_max_turns: 5
  roles:
    scout:
      account: router
      max_turns: 7
`,
    );
    writeFileSync(
      localFile,
      `workers:
  default_max_turns: 2
  roles:
    scout:
      max_turns: 3
`,
    );
    chmodSync(localFile, 0o600);
    const loaded = readMachineConfig(machineFile);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok || loaded.value === null) return;
    expect(loaded.value.localProblem).toBeUndefined();
    expect(loaded.value.workers?.defaultMaxTurns).toBe(2);
    expect(loaded.value.workers?.roles.scout?.maxTurns).toBe(3);

    writeFileSync(
      localFile,
      `workers:
  default_max_turns: 0
`,
    );
    chmodSync(localFile, 0o600);
    const rejected = readMachineConfig(machineFile);
    expect(rejected.ok).toBe(true);
    if (!rejected.ok || rejected.value === null) return;
    expect(rejected.value.localProblem).toContain(
      "workers.default_max_turns must be a positive whole number",
    );

    writeFileSync(
      localFile,
      `workers:
  default_max_turns: 2
  roles:
    scout:
      max_turns: 0
`,
    );
    chmodSync(localFile, 0o600);
    const badRole = readMachineConfig(machineFile);
    expect(badRole.ok).toBe(true);
    if (!badRole.ok || badRole.value === null) return;
    expect(badRole.value.localProblem).toContain(
      "workers.roles.scout.max_turns must be a positive whole number",
    );
  });

  test("a local null unsets the machine file's value", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(homedir(), ".jig-turns-null-"));
    tempDirs.push(dir);
    const machineFile = join(dir, "dispatch.yaml");
    const localFile = join(dir, "dispatch.local.yaml");
    writeFileSync(
      machineFile,
      `${baseAccountsYaml(dir)}
workers:
  default_max_turns: 5
  roles:
    scout:
      account: router
      max_turns: 7
`,
    );

    // A surviving default applies to the role.
    writeFileSync(
      localFile,
      `workers:
  roles:
    scout:
      max_turns: null
`,
    );
    chmodSync(localFile, 0o600);
    const roleUnset = readMachineConfig(machineFile);
    expect(roleUnset.ok).toBe(true);
    if (!roleUnset.ok || roleUnset.value === null) return;
    expect(roleUnset.value.workers?.roles.scout?.maxTurns).toBeUndefined();
    expect(roleUnset.value.workers?.defaultMaxTurns).toBe(5);

    writeFileSync(
      localFile,
      `workers:
  default_max_turns: null
`,
    );
    chmodSync(localFile, 0o600);
    const defaultUnset = readMachineConfig(machineFile);
    expect(defaultUnset.ok).toBe(true);
    if (!defaultUnset.ok || defaultUnset.value === null) return;
    expect(defaultUnset.value.workers?.defaultMaxTurns).toBeUndefined();
    expect(defaultUnset.value.workers?.roles.scout?.maxTurns).toBe(7);
  });
});

describe("prompt turn budget and harness argv", () => {
  function promptWith(
    maxTurns?: number | null,
    extra: { turnCapEnforced?: boolean; profile?: string } = {
      turnCapEnforced: true,
    },
  ): string {
    return buildWorkerPrompt({
      mode: "ro",
      tools: ["Read", "Grep", "Glob"],
      readOnlyShell: false,
      timeoutMs: 180_000,
      startedMs: 1_770_000_000_000,
      briefText: "Find where foo is defined.",
      ...(maxTurns === undefined ? {} : { maxTurns }),
      ...extra,
    });
  }

  function prefixOf(prompt: string): string {
    return prompt.slice(
      0,
      prompt.indexOf(WORKER_BRIEF_END) + WORKER_BRIEF_END.length,
    );
  }

  test("states soft turn budget wrap-up after the brief and before the deadline", () => {
    const prompt = promptWith(3);
    const lines = prompt.trimEnd().split("\n");
    const turnLine = must(
      lines.find((line) => line.includes("soft turn budget")),
      "turn budget line",
    );
    expect(turnLine).toContain("soft turn budget of 3 agentic turns");
    expect(turnLine).toContain("wrap up as turns run low");
    expect(turnLine).toContain("file:line citations");
    expect(turnLine).toContain("turn cap or deadline cuts the session off");
    expect(prompt.indexOf("soft turn budget")).toBeGreaterThan(
      prompt.indexOf(WORKER_BRIEF_END),
    );
    expect(prompt.indexOf("soft turn budget")).toBeLessThan(
      prompt.indexOf("This worker runs under a deadline of"),
    );
    expect(lines.at(-1)).toStartWith("This worker runs under a deadline of");

    expect(promptWith(1)).toContain("soft turn budget of 1 agentic turn:");
  });

  test("names no cutoff without an enforced cap and leaves citations to a profile", () => {
    const advisory = promptWith(3, {});
    expect(advisory).toContain("aim to wrap up within it");
    expect(advisory).not.toContain("turn cap");
    const profiled = promptWith(3, { profile: "Cite as [path]." });
    expect(profiled).not.toContain("file:line");
  });

  test("keeps the shared prefix through END OF BRIEF identical", () => {
    const bare = promptWith();
    const three = promptWith(3);
    const ten = promptWith(10);
    expect(prefixOf(bare)).toBe(prefixOf(three));
    expect(prefixOf(bare)).toBe(prefixOf(ten));
    expect(prefixOf(bare)).not.toContain("turn budget");
    expect(prefixOf(bare)).not.toContain("turn cap");
    expect(bare).not.toContain("soft turn budget");
    expect(promptWith(null)).not.toContain("soft turn budget");
    expect(promptWith(0)).not.toContain("soft turn budget");
  });

  test("forwards --max-turns to Claude Code only", () => {
    const input = {
      mode: "ro" as const,
      tools: null,
      model: null,
      effort: null,
      maxTurns: 12,
      title: "scout",
      prompt: "inspect foo",
    };
    const claude = buildHarnessCommand({ ...input, vendor: "claude" });
    expect(claude.argv[claude.argv.indexOf("--max-turns") + 1]).toBe("12");
    const plain = buildHarnessCommand({
      ...input,
      vendor: "claude",
      maxTurns: null,
    });
    expect(plain.argv).not.toContain("--max-turns");
    const codex = buildHarnessCommand({ ...input, vendor: "codex" });
    expect(codex.argv).not.toContain("--max-turns");
    const opencode = buildHarnessCommand({ ...input, vendor: "opencode" });
    expect(opencode.argv).not.toContain("--max-turns");
  });
});

describe("Claude stream-json parsing", () => {
  const line = (value: unknown): string => JSON.stringify(value);

  test("parses a success result event", () => {
    const parsed = parseClaudeJsonOutput(
      line({
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 2,
        result: "Found a.ts:1",
        total_cost_usd: 0.02,
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 40,
        },
      }),
    );
    expect(parsed?.result).toBe("Found a.ts:1");
    expect(parsed?.isError).toBe(false);
    expect(parsed?.subtype).toBe("success");
    expect(parsed?.numTurns).toBe(2);
    expect(parsed?.usage?.costUsd).toBe(0.02);
    expect(parsed?.errors).toEqual([]);
  });

  test("keeps the last assistant text when the result event has no result", () => {
    const parsed = parseClaudeJsonOutput(
      [
        line({ type: "system", subtype: "init" }),
        line({
          type: "assistant",
          message: {
            content: [{ type: "text", text: "early narration" }],
          },
        }),
        line({
          type: "assistant",
          message: {
            content: [{ type: "tool_use", name: "Read", input: {} }],
          },
        }),
        line({
          type: "assistant",
          message: {
            content: [{ type: "text", text: "wrap-up answer a.ts:1" }],
          },
        }),
        line({
          type: "result",
          subtype: "error_max_turns",
          is_error: true,
          num_turns: 4,
          errors: ["Reached maximum number of turns (3)"],
          terminal_reason: "max_turns",
        }),
      ].join("\n"),
    );
    expect(parsed?.result).toBe("wrap-up answer a.ts:1");
    expect(parsed?.isError).toBe(true);
    expect(parsed?.subtype).toBe("error_max_turns");
    expect(parsed?.numTurns).toBe(4);
    expect(parsed?.errors).toEqual(["Reached maximum number of turns (3)"]);
  });

  test("returns assistant text when no result event arrived", () => {
    const parsed = parseClaudeJsonOutput(
      line({
        type: "assistant",
        message: { content: [{ type: "text", text: "partial a.ts:1" }] },
      }),
    );
    expect(parsed).toEqual({
      result: "partial a.ts:1",
      completed: false,
      resultText: null,
      terminalReason: null,
      isError: false,
      subtype: null,
      numTurns: null,
      usage: null,
      errors: [],
    });
    expect(parseClaudeJsonOutput("")).toBeNull();
    expect(parseClaudeJsonOutput("{}")).toBeNull();
  });

  test("reads a failure event's errors array", () => {
    const parsed = parseClaudeJsonOutput(
      line({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        num_turns: 1,
        errors: ["quota exceeded", "tool failed"],
      }),
    );
    expect(parsed?.errors).toEqual(["quota exceeded", "tool failed"]);
    expect(parsed?.result).toBe("");
    expect(parsed?.isError).toBe(true);
  });
});

describe("max-turns CLI and integration", () => {
  function addMaxTurns(
    fx: ReturnType<typeof createFixture>,
    options: { defaultTurns?: number; scoutTurns?: number },
  ): void {
    const file = join(fx.jigHome, "dispatch.yaml");
    let yaml = readFileSync(file, "utf8");
    if (options.defaultTurns !== undefined)
      yaml = yaml.replace(
        "  default_timeout: 30s\n",
        `  default_timeout: 30s\n  default_max_turns: ${options.defaultTurns}\n`,
      );
    if (options.scoutTurns !== undefined)
      yaml = yaml.replace(
        "    scout:\n      account: router-claude\n      effort: low\n",
        `    scout:\n      account: router-claude\n      effort: low\n      max_turns: ${options.scoutTurns}\n`,
      );
    writeFileSync(file, yaml);
  }

  function promptAndArgv(fx: ReturnType<typeof createFixture>): {
    prompt: string;
    argv: string[];
  } {
    const stdin = must(
      readdirSync(fx.logDir).find((file) => file.endsWith(".stdin")),
      "worker prompt",
    );
    const argvFile = must(
      readdirSync(fx.logDir).find((file) => file.endsWith(".argv")),
      "worker argv",
    );
    return {
      prompt: readFileSync(join(fx.logDir, stdin), "utf8"),
      argv: readFileSync(join(fx.logDir, argvFile), "utf8").trim().split("\n"),
    };
  }

  test("rejects invalid --max-turns values with exit 2", () => {
    const fx = createFixture();
    const brief = writeBrief(fx.dir, "turn.md", "Inspect a.ts");
    for (const value of [
      "0",
      "-1",
      "1.5",
      "abc",
      "1e3",
      "1.0",
      "+2",
      "9007199254740992",
    ]) {
      const res = runJig(fx, [
        "worker",
        "run",
        "--role",
        "scout",
        "--max-turns",
        value,
        "--brief",
        brief,
      ]);
      expectSpawnExit(res, WORKER_EXITS.USAGE, `invalid --max-turns ${value}`);
      expect(res.stderr.toString()).toContain(
        `--max-turns must be a positive whole number (got ${JSON.stringify(value)})`,
      );
    }
    expect(readdirSync(fx.logDir)).toEqual([]);
  });

  test("CLI --max-turns overrides role and default budgets", () => {
    const fx = createFixture();
    addMaxTurns(fx, { defaultTurns: 5, scoutTurns: 6 });
    const brief = writeBrief(fx.dir, "turn.md", "Inspect a.ts");
    const res = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--max-turns",
      "2",
      "--brief",
      brief,
    ]);
    expectSpawnExit(res, 0, "CLI max-turns run");
    const { prompt, argv } = promptAndArgv(fx);
    expect(argv).toContain("[--max-turns]");
    expect(argv[argv.indexOf("[--max-turns]") + 1]).toBe("[2]");
    expect(prompt).toContain("soft turn budget of 2 agentic turns");
    const manifest = JSON.parse(res.stdout.toString()) as WorkerManifest;
    expect(manifest.briefs[0]?.max_turns).toBe(2);
    expect(manifest.briefs[0]?.hit_turn_cap).toBe(false);
  });

  test("role max_turns wins over default and default applies to other roles", () => {
    const fx = createFixture();
    addMaxTurns(fx, { defaultTurns: 5, scoutTurns: 6 });
    const brief = writeBrief(fx.dir, "turn.md", "Inspect a.ts");
    const scout = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--brief",
      brief,
    ]);
    expectSpawnExit(scout, 0, "role max-turns run");
    const scoutRun = promptAndArgv(fx);
    expect(scoutRun.argv[scoutRun.argv.indexOf("[--max-turns]") + 1]).toBe(
      "[6]",
    );
    expect(scoutRun.prompt).toContain("soft turn budget of 6 agentic turns");
    expect(
      (JSON.parse(scout.stdout.toString()) as WorkerManifest).briefs[0]
        ?.max_turns,
    ).toBe(6);

    const fx2 = createFixture();
    addMaxTurns(fx2, { defaultTurns: 5, scoutTurns: 6 });
    const brief2 = writeBrief(fx2.dir, "turn.md", "Edit a.ts");
    const implement = runJig(fx2, [
      "worker",
      "run",
      "--role",
      "implement",
      "--brief",
      brief2,
    ]);
    expectSpawnExit(implement, 0, "default max-turns run");
    const implementRun = promptAndArgv(fx2);
    expect(
      implementRun.argv[implementRun.argv.indexOf("[--max-turns]") + 1],
    ).toBe("[5]");
    expect(implementRun.prompt).toContain(
      "soft turn budget of 5 agentic turns",
    );
    expect(
      (JSON.parse(implement.stdout.toString()) as WorkerManifest).briefs[0]
        ?.max_turns,
    ).toBe(5);
  });

  test("worker check reports the effective max_turns", () => {
    const fx = createFixture();
    addMaxTurns(fx, { defaultTurns: 5, scoutTurns: 7 });
    const res = runJig(fx, ["worker", "check", "--role", "scout", "--json"]);
    expectSpawnExit(res, 0, "worker check max_turns");
    const checked = JSON.parse(res.stdout.toString()) as WorkerCheckResult;
    expect(checked.available).toBe(true);
    expect(checked.max_turns).toBe(7);

    const fxDefault = createFixture();
    addMaxTurns(fxDefault, { defaultTurns: 5, scoutTurns: 7 });
    const implement = runJig(fxDefault, [
      "worker",
      "check",
      "--role",
      "implement",
      "--json",
    ]);
    expectSpawnExit(implement, 0, "worker check default max_turns");
    expect(
      (JSON.parse(implement.stdout.toString()) as WorkerCheckResult).max_turns,
    ).toBe(5);

    const fxUnset = createFixture();
    const unset = runJig(fxUnset, [
      "worker",
      "check",
      "--role",
      "scout",
      "--json",
    ]);
    expectSpawnExit(unset, 0, "worker check unset max_turns");
    expect(
      (JSON.parse(unset.stdout.toString()) as WorkerCheckResult).max_turns,
    ).toBeNull();
  });

  test("a hit turn cap records timeout, preserves the wrap-up answer and cites paths", () => {
    const fx = createFixture();
    const brief = writeBrief(fx.dir, "cap.md", "Inspect a.ts");
    const res = runJig(
      fx,
      [
        "worker",
        "run",
        "--role",
        "scout",
        "--max-turns",
        "3",
        "--brief",
        brief,
      ],
      { FAKE_MODE: "turn-cap" },
    );
    expectSpawnExit(res, 1, "turn cap run");
    const manifest = JSON.parse(res.stdout.toString()) as WorkerManifest;
    expect(manifest.exit_code).toBe(1);
    const result = must(manifest.briefs[0], "brief result");
    expect(result.status).toBe("timeout");
    expect(result.hit_turn_cap).toBe(true);
    expect(result.max_turns).toBe(3);
    expect(result.num_turns).toBe(4);
    expect(result.error).toBe(
      "worker hit its turn cap (3 turns); the harness stopped the session",
    );
    expect(result.cited_paths).toEqual(["a.ts"]);
    const outbox = readFileSync(result.outbox_md, "utf8");
    expect(outbox).toContain(
      "Worker timed out: worker hit its turn cap (3 turns); the harness stopped the session",
    );
    expect(outbox).toContain("wrap-up answer in a.ts:1 (token <redacted>)");
    expect(outbox).not.toContain('{"type":');
    expect(outbox).not.toContain(SECRET_KEY);

    const { prompt, argv } = promptAndArgv(fx);
    expect(argv[argv.indexOf("[--max-turns]") + 1]).toBe("[3]");
    expect(prompt).toContain("soft turn budget of 3 agentic turns");

    const row = JSON.parse(
      readFileSync(join(fx.stateDir, "telemetry.jsonl"), "utf8").trim(),
    ) as WorkerTelemetryRecord;
    expect(row.status).toBe("timeout");
    expect(row.hit_turn_cap).toBe(true);
    expect(row.max_turns).toBe(3);
    expect(row.cited_paths).toEqual(["a.ts"]);
  });

  test("an error at the cap without a subtype hits the cap; another subtype stays failed", () => {
    const fx = createFixture();
    const brief = writeBrief(fx.dir, "cap.md", "Inspect a.ts");
    const noSubtype = runJig(
      fx,
      [
        "worker",
        "run",
        "--role",
        "scout",
        "--max-turns",
        "3",
        "--brief",
        brief,
      ],
      { FAKE_MODE: "no-subtype-at-cap" },
    );
    expectSpawnExit(noSubtype, 1, "no-subtype turn cap");
    const capped = must(
      (JSON.parse(noSubtype.stdout.toString()) as WorkerManifest).briefs[0],
      "capped brief",
    );
    expect(capped.status).toBe("timeout");
    expect(capped.hit_turn_cap).toBe(true);
    expect(capped.max_turns).toBe(3);

    const fx2 = createFixture();
    const brief2 = writeBrief(fx2.dir, "cap.md", "Inspect a.ts");
    const other = runJig(
      fx2,
      [
        "worker",
        "run",
        "--role",
        "scout",
        "--max-turns",
        "3",
        "--brief",
        brief2,
      ],
      { FAKE_MODE: "error-at-cap" },
    );
    expectSpawnExit(other, 1, "other error at cap");
    const failed = must(
      (JSON.parse(other.stdout.toString()) as WorkerManifest).briefs[0],
      "failed brief",
    );
    expect(failed.status).toBe("failed");
    expect(failed.hit_turn_cap).toBe(false);
    expect(failed.max_turns).toBe(3);
  });

  test("a hard timeout after an assistant event preserves streamed text", () => {
    const fx = createFixture();
    const brief = writeBrief(fx.dir, "stream.md", "Inspect a.ts");
    const res = runJig(
      fx,
      [
        "worker",
        "run",
        "--role",
        "scout",
        "--timeout",
        "400ms",
        "--brief",
        brief,
      ],
      { FAKE_MODE: "assistant-hang" },
    );
    expectSpawnExit(res, 1, "streamed assistant timeout");
    const result = must(
      (JSON.parse(res.stdout.toString()) as WorkerManifest).briefs[0],
      "streamed brief",
    );
    expect(result.status).toBe("timeout");
    const outbox = readFileSync(result.outbox_md, "utf8");
    expect(outbox).toContain("streamed partial answer a.ts:1");
    expect(outbox).not.toContain('{"type":');
    expect(result.cited_paths).toEqual(["a.ts"]);
  });

  test("a long failure result lands whole in the outbox", () => {
    const fx = createFixture();
    const brief = writeBrief(fx.dir, "long.md", "Inspect a.ts");
    const res = runJig(
      fx,
      ["worker", "run", "--role", "scout", "--brief", brief],
      { FAKE_MODE: "long-partial" },
    );
    expectSpawnExit(res, 1, "long partial failure");
    const result = must(
      (JSON.parse(res.stdout.toString()) as WorkerManifest).briefs[0],
      "long brief",
    );
    expect(result.status).toBe("failed");
    const outbox = readFileSync(result.outbox_md, "utf8");
    const answer = outbox.slice(outbox.indexOf("\n---\n\n") + 6).trimEnd();
    expect(answer).toBe(`${"0".repeat(1500)}TAILMARKER a.ts:1`);
    expect(result.cited_paths).toEqual(["a.ts"]);
  });

  test("failed Claude and Codex outputs keep readable partial answers in the outbox", () => {
    const fx = createFixture();
    const brief = writeBrief(fx.dir, "partial.md", "Inspect a.ts");
    const claude = runJig(
      fx,
      ["worker", "run", "--role", "scout", "--brief", brief],
      { FAKE_MODE: "fail-partial" },
    );
    expectSpawnExit(claude, 1, "claude partial failure");
    const claudeBrief = must(
      (JSON.parse(claude.stdout.toString()) as WorkerManifest).briefs[0],
      "claude brief",
    );
    expect(claudeBrief.status).toBe("failed");
    const claudeOutbox = readFileSync(claudeBrief.outbox_md, "utf8");
    expect(claudeOutbox).toContain("Worker failed: claude exited 3: boom");
    expect(claudeOutbox).toContain(
      "partial claude answer in a.ts:1 (token <redacted>)",
    );
    expect(claudeOutbox).not.toContain(SECRET_KEY);
    expect(claudeBrief.cited_paths).toEqual(["a.ts"]);

    const fx2 = createFixture();
    const brief2 = writeBrief(fx2.dir, "partial.md", "Inspect a.ts");
    const codex = runJig(
      fx2,
      [
        "worker",
        "run",
        "--role",
        "codex_scout",
        "--mode",
        "ro",
        "--brief",
        brief2,
      ],
      { FAKE_MODE: "fail-partial" },
    );
    expectSpawnExit(codex, 1, "codex partial failure");
    const codexBrief = must(
      (JSON.parse(codex.stdout.toString()) as WorkerManifest).briefs[0],
      "codex brief",
    );
    expect(codexBrief.status).toBe("failed");
    const codexOutbox = readFileSync(codexBrief.outbox_md, "utf8");
    expect(codexOutbox).toContain("Worker failed: codex exited 3: boom codex");
    expect(codexOutbox).toContain("partial codex answer in a.ts:1");
    expect(codexBrief.cited_paths).toEqual(["a.ts"]);
  });

  test("a run without max_turns records null and hit_turn_cap false", () => {
    const fx = createFixture();
    const brief = writeBrief(fx.dir, "plain.md", "Inspect a.ts");
    const res = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--brief",
      brief,
    ]);
    expectSpawnExit(res, 0, "run without max turns");
    const manifest = JSON.parse(res.stdout.toString()) as WorkerManifest;
    const result = must(manifest.briefs[0], "brief result");
    expect(result.max_turns).toBeNull();
    expect(result.hit_turn_cap).toBe(false);
    const row = JSON.parse(
      readFileSync(join(fx.stateDir, "telemetry.jsonl"), "utf8").trim(),
    ) as WorkerTelemetryRecord;
    expect(row.max_turns).toBeNull();
    expect(row.hit_turn_cap).toBe(false);
    const { prompt } = promptAndArgv(fx);
    expect(prompt).not.toContain("soft turn budget");
  });
});
