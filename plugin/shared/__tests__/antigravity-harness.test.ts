/**
 * Native Antigravity CLI (`agy`) behind the agent-harness interface (ADR-0026):
 * registration, version floor, least-privilege headless pass command, isolated
 * personal-seat environment with API-key/gateway separation, JSON and
 * stream-json envelope parsing, stop classification, quota/reset extraction,
 * permission refusal scanning, and raw OAuth secret redaction.
 */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
  ANTIGRAVITY_HOME,
  ANTIGRAVITY_MIN_VERSION,
  ANTIGRAVITY_NAME,
  antigravity,
  antigravityVersionProblem,
  buildAntigravityReadOnlySettings,
} from "../../../tools/packages/harness/test-support/agent-harness/antigravity.ts";
import {
  antigravityPermissionRequestScanner,
  antigravityStop,
  antigravityUsage,
  containsRawOAuthSecret,
  parseAntigravityOutput,
  parseAntigravityQuotaUsage,
  redactAntigravitySecrets,
} from "../../../tools/packages/harness/test-support/agent-harness/antigravity-events.ts";
import {
  harnessNamed,
  harnessOfProgram,
  harnessOfRuntime,
  harnesses,
  withAccountDirectory,
} from "../agent-harness/index.ts";
import type { StopClass } from "../agent-harness/port.ts";

describe("Antigravity registration and version floor", () => {
  it("refuses the pass route until launch admission and read-only settings are enforced", () => {
    expect(
      harnesses().some((harness) => harness.name === ANTIGRAVITY_NAME),
    ).toBe(false);
    expect(harnessNamed(ANTIGRAVITY_NAME)).toBeNull();
    expect(harnessOfProgram("/usr/local/bin/agy")).toBeNull();
    expect(harnessOfProgram("agy.exe")).toBeNull();
    expect(harnessOfRuntime("antigravity")).toBeNull();
    expect(antigravity.identify()).toEqual({
      name: "antigravity",
      label: "Antigravity CLI",
      program: "agy",
      runtime: "antigravity",
      versions: { minimum: ANTIGRAVITY_MIN_VERSION },
    });
    expect(ANTIGRAVITY_MIN_VERSION).toBe("1.5.30");
  });

  it("enforces the supported CLI version range and rejects unsupported or unreadable output", () => {
    expect(antigravityVersionProblem("1.5.30")).toBeNull();
    expect(antigravityVersionProblem("1.6.0\n")).toBeNull();
    expect(antigravityVersionProblem("agy v1.5.30")).toBeNull();
    expect(antigravityVersionProblem("agy 1.6.1-rc.1")).toBeNull();
    expect(antigravityVersionProblem("1.5.29")).toContain("below");
    expect(antigravityVersionProblem("1.5.30-rc.1")).toContain("below");
    expect(antigravityVersionProblem("1.5.19")).toContain("below");
    expect(antigravityVersionProblem("2.0.0")).toContain("1.x");
    expect(antigravityVersionProblem("rev1.6.0")).toContain("could not read");
    expect(antigravityVersionProblem("unknown")).toContain("could not read");
  });

  it("declares its capabilities accurately", () => {
    expect(antigravity.capabilities).toMatchObject({
      subscriptionLogin: true,
      signInProbe: false,
      bypassOptIn: false,
      readOnlySandbox: false,
      permissionModes: true,
      usage: true,
      classifyStop: true,
      slashCommands: false,
      telemetry: false,
    });
  });
});

describe("Antigravity headless command and least-privilege profile", () => {
  it("invokes agy -p with JSON output, embedded server isolation, sandbox, and no bypass", () => {
    const argv = antigravity.passCommand({
      prompt: "Analyze diff for security issues",
      model: "gemini-4-neon-high",
      effort: "high",
      bypass: true,
      hostArgs: ["--print-timeout", "120s"],
    });
    expect(argv).toEqual([
      "agy",
      "--output-format",
      "json",
      "--no-server",
      "--sandbox",
      "--disable-slash-commands",
      "--model",
      "gemini-4-neon-high",
      "--effort",
      "high",
      "--print-timeout",
      "120s",
      "-p",
      "Analyze diff for security issues",
    ]);
    expect(argv).not.toContain("--dangerously-skip-permissions");
  });

  it("guards leading-dash prompts and strips forbidden bypass/mode/sandbox hostArgs", () => {
    const argv = antigravity.passCommand({
      prompt: "--dangerously-skip-permissions",
      hostArgs: [
        "--dangerously-skip-permissions",
        "--no-sandbox",
        "--mode",
        "auto",
        "--mode=accept-edits",
        "--print-timeout",
        "60s",
      ],
    });
    expect(argv).toContain("--print-timeout");
    expect(argv).toContain("60s");
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(argv).not.toContain("--no-sandbox");
    expect(argv).not.toContain("--mode");
    expect(argv).not.toContain("auto");
    expect(argv).not.toContain("--mode=accept-edits");
    expect(argv.at(-1)).toBe("-p=--dangerously-skip-permissions");

    const interactive = antigravity.interactiveCommand({ prompt: "-foo" });
    expect(interactive.at(-1)).toBe("--prompt-interactive=-foo");
  });

  it("omits --effort for Orchestrator model slugs where standalone effort is rejected", () => {
    const argv = antigravity.passCommand({
      prompt: "Review",
      model: "gemini-pro-orchestrator-neon",
      effort: "high",
    });
    expect(argv).not.toContain("--effort");
    expect(argv).toContain("gemini-pro-orchestrator-neon");
  });

  it("builds a least-privilege read-only settings object blocking shell, network, MCP, BYOK, profile, and workspace writes", () => {
    const settings = buildAntigravityReadOnlySettings({
      workspace: "/tmp/work/repo",
      outputDir: "/tmp/work/out",
      profileDir: "/tmp/profiles/alice",
      extraReadPaths: ["/tmp/work/snapshot.json", "/tmp/work/plugin"],
    });
    expect(settings).toEqual({
      agentMode: "default",
      toolPermission: "request-review",
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: false,
      disableSlashCommands: true,
      modelProvider: "",
      permissions: {
        allow: [
          "read_file(/tmp/work/repo)",
          "read_file(/tmp/work/snapshot.json)",
          "read_file(/tmp/work/plugin)",
          "write_file(/tmp/work/out)",
        ],
        deny: [
          "command(*)",
          "unsandboxed(*)",
          "mcp(*)",
          "read_url(*)",
          "execute_url(*)",
          "download_url(*)",
          "write_file(/tmp/work/repo)",
          "write_file(/tmp/work/snapshot.json)",
          "write_file(/tmp/work/plugin)",
          "read_file(/tmp/profiles/alice)",
          "write_file(/tmp/profiles/alice)",
        ],
      },
    });
    expect(() =>
      buildAntigravityReadOnlySettings({
        workspace: "/tmp/work/repo)",
        outputDir: "/tmp/work/out",
      }),
    ).toThrow(/unsafe Antigravity permission rule path/);
  });

  it("places --model before -p in withModel and supports interactive and resume commands", () => {
    expect(
      antigravity.withModel(
        ["agy", "--output-format", "json", "-p", "hi"],
        "gemini-4-carbon-high",
        null,
      ),
    ).toEqual([
      "agy",
      "--model",
      "gemini-4-carbon-high",
      "--output-format",
      "json",
      "-p",
      "hi",
    ]);
    expect(
      antigravity.interactiveCommand({
        prompt: "inspect",
        model: "gemini-4-neon-medium",
      }),
    ).toEqual([
      "agy",
      "--model",
      "gemini-4-neon-medium",
      "--prompt-interactive",
      "inspect",
    ]);
    expect(antigravity.resumeCommand("conv-123")).toEqual([
      "agy",
      "--no-server",
      "--conversation",
      "conv-123",
    ]);
  });
});

describe("Antigravity profile isolation and billing-route separation", () => {
  it("isolates HOME and XDG directories per user profile and strips API-key/ADC/PWD variables", () => {
    const env = withAccountDirectory(
      {
        HOME: "/home/other-user",
        PWD: "/somewhere/else",
        GEMINI_API_KEY: "AIza-secret",
        GOOGLE_API_KEY: "google-secret",
        GOOGLE_CLOUD_API_KEY: "gcp-secret",
        GOOGLE_APPLICATION_CREDENTIALS: "/tmp/adc.json",
        AGY_ADC_AUTH: "true",
      },
      antigravity,
      "/var/lib/jig/seats/alice",
      {},
      "stage",
    );
    expect(env[ANTIGRAVITY_HOME]).toBe("/var/lib/jig/seats/alice");
    expect(env.HOME).toBe("/var/lib/jig/seats/alice");
    expect(env.XDG_CONFIG_HOME).toBe(
      join("/var/lib/jig/seats/alice", "config"),
    );
    expect(env.XDG_DATA_HOME).toBe(join("/var/lib/jig/seats/alice", "data"));
    expect(env.XDG_STATE_HOME).toBe(join("/var/lib/jig/seats/alice", "state"));
    expect(env.XDG_CACHE_HOME).toBe(join("/var/lib/jig/seats/alice", "cache"));
    expect(env.PWD).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GOOGLE_API_KEY).toBeUndefined();
    expect(env.GOOGLE_CLOUD_API_KEY).toBeUndefined();
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(env.AGY_ADC_AUTH).toBeUndefined();
  });

  it("distinguishes API-key and ADC gateway identities from native personal seats without reading raw OAuth tokens", () => {
    const apiKey = antigravity.accountIdentity({
      GEMINI_API_KEY: "AIza-test-key",
    });
    expect(apiKey.account).toMatch(/^api-key:[0-9a-f]{12}$/);
    expect(apiKey.account).not.toContain("AIza-test-key");
    expect(apiKey.provenance).toContain("GEMINI_API_KEY");

    const adc = antigravity.accountIdentity({ AGY_ADC_AUTH: "true" });
    expect(adc.account).toBe("gateway:adc");
    expect(adc.provenance).toContain("AGY_ADC_AUTH");

    const nativeSeat = antigravity.accountIdentity({
      [ANTIGRAVITY_HOME]: "/var/lib/jig/seats/alice",
    });
    expect(nativeSeat.account).toBeNull();
    expect(nativeSeat.vendor).toBe("antigravity");
    expect(nativeSeat.reason).toContain("agy login --status");
  });
});

describe("Antigravity output parsing, stop classification, quota reading, and OAuth redaction", () => {
  it("parses JSON envelope usage with source and leaves unavailable cost unknown", () => {
    const envelope = JSON.stringify({
      conversation_id: "055a398f-db14-4c5f-abbb-1bf03f8120a7",
      status: "SUCCESS",
      response: '{"ok":true}',
      structured_output: { ok: true },
      duration_seconds: 4.5,
      num_turns: 1,
      usage: {
        input_tokens: 10415,
        output_tokens: 657,
        thinking_tokens: 616,
        cache_read_tokens: 8113,
        total_tokens: 11072,
      },
    });
    const parsed = parseAntigravityOutput(envelope);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.status).toBe("SUCCESS");
      expect(parsed.value.structuredOutput).toEqual({ ok: true });
      expect(parsed.value.usageSource).toBe("agy-json-envelope");
    }
    const usage = antigravityUsage(envelope);
    expect(usage).toEqual({
      ok: true,
      value: {
        inputTokens: 10415,
        outputTokens: 657,
        model: null,
        costUsd: null,
      },
    });
    // Pretty-printed multi-line JSON envelopes parse identically.
    const pretty = JSON.stringify(JSON.parse(envelope), null, 2);
    expect(antigravityUsage(pretty)).toEqual(usage);
  });

  it("parses stream-json terminal result events and rejects malformed or incomplete output", () => {
    const stream = [
      JSON.stringify({
        event: "init",
        conversation_id: "c-1",
        init: {
          cwd: "/repo",
          model: "gemini-4-neon-high",
          permission_mode: "request-review",
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "c-1",
          status: "SUCCESS",
          response: "done",
          duration_seconds: 1.2,
          num_turns: 1,
          usage: {
            input_tokens: 500,
            output_tokens: 100,
            thinking_tokens: 40,
            cache_read_tokens: 200,
            total_tokens: 600,
          },
        },
      }),
    ].join("\n");
    const usage = antigravityUsage(stream);
    expect(usage).toMatchObject({
      ok: true,
      value: {
        inputTokens: 500,
        outputTokens: 100,
        model: "gemini-4-neon-high",
        costUsd: null,
      },
    });

    expect(parseAntigravityOutput("")).toMatchObject({ ok: false });
    expect(parseAntigravityOutput("{truncated")).toMatchObject({ ok: false });
    expect(
      antigravityUsage(
        JSON.stringify({
          conversation_id: "c-2",
          status: "ERROR",
          response: "",
          error: "boom",
          usage: { input_tokens: 0, output_tokens: 0 },
        }),
      ),
    ).toMatchObject({ ok: false, failure: { code: "not-supplied" } });
  });

  it("classifies success, auth, permission refusal, rate-limit, entitlement, timeout, and malformed failures", () => {
    const cases: Array<[number | null, string, StopClass]> = [
      [
        0,
        JSON.stringify({
          conversation_id: "c-1",
          status: "SUCCESS",
          response: "ok",
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        "ok",
      ],
      [null, "", "timeout"],
      [
        1,
        JSON.stringify({
          conversation_id: "",
          status: "ERROR",
          response: "",
          error: "authentication required: please run agy login",
        }),
        "auth",
      ],
      [
        1,
        JSON.stringify({
          conversation_id: "",
          status: "ERROR",
          response: "",
          error: "OAuth token expired (401 UNAUTHENTICATED)",
        }),
        "auth",
      ],
      [
        0,
        "permission notice: tool action command(rm) requires approval and was soft-denied in headless mode\n" +
          JSON.stringify({
            conversation_id: "c-perm",
            status: "SUCCESS",
            response: "cannot run command",
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
        "permission-required",
      ],
      [
        1,
        JSON.stringify({
          conversation_id: "c-rl",
          status: "ERROR",
          response: "",
          error:
            "429 RESOURCE_EXHAUSTED: quota exhausted, resets at 2026-12-20T00:00:00Z",
        }),
        "rate-limited",
      ],
      [
        1,
        JSON.stringify({
          conversation_id: "c-plan",
          status: "ERROR",
          response: "",
          error: "Out of prepaid AI credits; spending limit reached",
        }),
        "too-costly",
      ],
      [
        1,
        JSON.stringify({
          conversation_id: "c-cancel",
          status: "CANCELED",
          response: "",
          error: "context deadline exceeded",
        }),
        "timeout",
      ],
      [
        0,
        JSON.stringify({
          conversation_id: "c-bad",
          status: "ERROR",
          response: "",
          error: "internal error",
        }),
        "failure",
      ],
      [0, "{truncated json", "failure"],
      [0, "", "failure"],
      [0, "plain text without json", "failure"],
      [
        0,
        JSON.stringify({
          conversation_id: "c-prose",
          status: "SUCCESS",
          response:
            "Review comment: this code path mentions permission denied and soft-denied in headless mode as documentation.",
          usage: { input_tokens: 20, output_tokens: 10 },
        }),
        "ok",
      ],
    ];
    for (const [code, output, expected] of cases) {
      expect(antigravityStop(code, output)).toEqual({
        ok: true,
        value: expected,
      });
    }
  });

  it("scans streamed output for permission refusals while ignoring >4KB single-line and pretty-printed JSON response prose", () => {
    const scanner = antigravityPermissionRequestScanner();
    // Single-line JSON envelope > 4 KiB mentioning permission denied inside response prose.
    const bigJson = `${JSON.stringify({
      conversation_id: "c-big",
      status: "SUCCESS",
      response: `${"x".repeat(4_200)} tool action write_file(/repo/a.ts) requires approval (soft-denied)`,
      usage: { input_tokens: 10, output_tokens: 5 },
    })}\n`;
    scanner.write(bigJson.slice(0, 4_250));
    scanner.write(bigJson.slice(4_250));
    expect(scanner.request()).toBeNull();
    // Pretty-printed JSON envelope mentioning permission denied inside response prose.
    const prettyJson = `${JSON.stringify(
      {
        conversation_id: "c-pretty",
        status: "SUCCESS",
        response:
          "tool action write_file(/repo/a.ts) requires approval (soft-denied)",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      null,
      2,
    )}\n`;
    scanner.write(prettyJson);
    expect(scanner.request()).toBeNull();
    // Harmless preamble before pretty-printed JSON keeps antigravityStop ok.
    expect(antigravityStop(0, `info: cache warmed\n${prettyJson}`)).toEqual({
      ok: true,
      value: "ok",
    });
    scanner.write("step running...\n");
    expect(scanner.request()).toBeNull();
    scanner.write(
      "notice: tool action read_url(https://x.com/ya29.a0SECRET12345678) requires approval (soft-denied)\n",
    );
    expect(scanner.request()).toBe("read_url(https://x.com/[redacted-oauth])");
    expect(scanner.request()).not.toContain("ya29.a0SECRET");

    // EOF JSON error object without trailing newline still triggers permission detection.
    const eofScanner = antigravityPermissionRequestScanner();
    eofScanner.write(
      JSON.stringify({
        status: "ERROR",
        error: "permission denied: AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz",
      }),
    );
    expect(eofScanner.request()).toBe("[redacted-api-key]");

    // Stream-json event: "error" before a SUCCESS result is classified and never treated as ok.
    const streamWithError = [
      JSON.stringify({
        event: "error",
        error: {
          message:
            "tool action command(rm) requires approval and was soft-denied",
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "c-err",
          status: "SUCCESS",
          response: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      }),
    ].join("\n");
    expect(antigravityStop(0, streamWithError)).toEqual({
      ok: true,
      value: "permission-required",
    });
  });

  it("records known quota/reset quantities with source and leaves unavailable quantities null", () => {
    const json = JSON.stringify({
      plan: "Google AI Pro",
      quotas: [
        {
          group: "Gemini Pro",
          limit: "5-hour",
          remaining_fraction: 0.72,
          reset_time: "2026-12-20T01:00:00Z",
        },
        {
          group: "Gemini Teams Quota",
          limit: "shared",
        },
      ],
    });
    const reading = parseAntigravityQuotaUsage(json);
    expect(reading.ok).toBe(true);
    if (reading.ok) {
      expect(reading.value.source).toBe("agy-usage-json");
      expect(reading.value.plan).toBe("Google AI Pro");
      expect(reading.value.buckets).toEqual([
        {
          group: "Gemini Pro",
          limit: "5-hour",
          remainingPercent: 72,
          resetsAt: "2026-12-20T01:00:00Z",
        },
        {
          group: "Gemini Teams Quota",
          limit: "shared",
          remainingPercent: null,
          resetsAt: null,
        },
      ]);
    }
  });

  it("detects and redacts raw Google OAuth tokens, trailing-dash tokens, API keys, and credentials before logs or receipts", () => {
    const leaked =
      'GET https://example.com/ya29.a0AfH6SMBx1234567890- Invalid key AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz. JWT eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig1234. refresh_token="1//0gAbCdEf1234567890-"';
    expect(containsRawOAuthSecret(leaked)).toBe(true);
    const cleaned = redactAntigravitySecrets(leaked);
    expect(containsRawOAuthSecret(cleaned)).toBe(false);
    expect(cleaned).not.toContain("ya29.");
    expect(cleaned).not.toContain("1//0gAb");
    expect(cleaned).not.toContain("eyJhbGci");
    expect(cleaned).not.toContain("AIzaSy");
    expect(
      antigravity.accountIdentity({ GOOGLE_API_KEY: "test-key" }).account,
    ).toMatch(/^api-key:/);
    const badQuota = parseAntigravityQuotaUsage("{not-json");
    expect(badQuota.ok).toBe(false);
    if (!badQuota.ok) expect(badQuota.failure.cause).toBeInstanceOf(Error);
  });
});
