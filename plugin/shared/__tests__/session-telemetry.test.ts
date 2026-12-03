/**
 * The harnesses' `telemetry`: each session file's tokens by model and by
 * what they bill as, in a window, its newest quota reading, and where each
 * program keeps the files.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessNamed } from "../agent-harness/index.ts";
import {
  claudeCodeSessionFiles,
  codexSessionFiles,
} from "../agent-harness/session-files.ts";
import {
  claudeCodeTelemetryReader,
  codexTelemetryReader,
  openCodeTelemetryReader,
} from "../agent-harness/session-telemetry.ts";
import { modelLabel } from "../agent-harness/token-anatomy.ts";
import { forEachDirEntry } from "../../skills/drive-pr/scripts/lib/quota/types.ts";

const T0 = Date.parse("2026-11-20T10:00:00.000Z");
const WINDOW = { sinceMs: T0, untilMs: T0 + 3_600_000 };
const at = (ms: number) => new Date(T0 + ms).toISOString();

function read(
  reader: { line(text: string): void; result(): unknown },
  lines: unknown[],
) {
  for (const line of lines) reader.line(JSON.stringify(line));
  return reader.result();
}

function assistant(
  id: string,
  ms: number,
  usage: Record<string, unknown>,
  model = "claude-sonnet-5-5",
) {
  return {
    type: "assistant",
    timestamp: at(ms),
    message: { id, model, usage, content: [{ type: "text", text: "hidden" }] },
  };
}

describe("Claude Code's telemetry reader", () => {
  it("splits each request's tokens and counts a request once, at its last record", () => {
    const result = read(claudeCodeTelemetryReader(WINDOW), [
      { type: "user", timestamp: at(0), message: { content: "a prompt" } },
      assistant("m1", 1_000, { input_tokens: 1, output_tokens: 2 }),
      assistant("m1", 2_000, {
        input_tokens: 10,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 3_000,
        output_tokens: 50,
        output_tokens_details: { thinking_tokens: 20 },
      }),
      assistant(
        "m2",
        3_000,
        { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 },
        "claude-opus-5-5",
      ),
      assistant("m3", 4_000, { input_tokens: 9 }, "<synthetic>"),
    ]);
    expect(result).toEqual({
      byModel: {
        "claude-sonnet-5-5": {
          uncached: 10,
          cacheWrite: 200,
          cacheRead: 3_000,
          output: 30,
          reasoning: 20,
        },
        "claude-opus-5-5": {
          uncached: 5,
          cacheWrite: 0,
          cacheRead: 100,
          output: 7,
          reasoning: 0,
        },
      },
      requests: 2,
      quota: null,
    });
  });

  it("counts only the requests made in the window", () => {
    const result = read(claudeCodeTelemetryReader(WINDOW), [
      assistant("before", -1, { input_tokens: 1 }),
      assistant("inside", 10, { input_tokens: 2 }),
      assistant("after", 3_600_000, { input_tokens: 4 }),
    ]) as { requests: number };
    expect(result.requests).toBe(1);
  });
});

function tokenCount(
  ms: number,
  total: Record<string, number>,
  limits?: unknown,
) {
  return {
    type: "event_msg",
    timestamp: at(ms),
    payload: {
      type: "token_count",
      info: { total_token_usage: total, last_usage_includes_reasoning: true },
      ...(limits === undefined ? {} : { rate_limits: limits }),
    },
  };
}

describe("Codex's telemetry reader", () => {
  it("counts what each running total adds, under the model the turn named", () => {
    const result = read(codexTelemetryReader(WINDOW), [
      { type: "session_meta", timestamp: at(0), payload: { id: "x" } },
      {
        type: "turn_context",
        timestamp: at(0),
        payload: { model: "gpt-6.2-sol" },
      },
      // Before the window: its total is the base the next one adds to.
      tokenCount(-5_000, {
        input_tokens: 100,
        cached_input_tokens: 80,
        output_tokens: 10,
        reasoning_output_tokens: 4,
      }),
      tokenCount(1_000, {
        input_tokens: 1_100,
        cached_input_tokens: 880,
        cache_write_input_tokens: 20,
        output_tokens: 60,
        reasoning_output_tokens: 24,
      }),
      // The same total again adds nothing.
      tokenCount(2_000, {
        input_tokens: 1_100,
        cached_input_tokens: 880,
        cache_write_input_tokens: 20,
        output_tokens: 60,
        reasoning_output_tokens: 24,
      }),
    ]);
    expect(result).toEqual({
      byModel: {
        "gpt-6.2-sol": {
          uncached: 180,
          cacheWrite: 20,
          cacheRead: 800,
          output: 30,
          reasoning: 20,
        },
      },
      requests: 1,
      quota: null,
    });
  });

  it("keeps the newest quota reading, its windows and plan", () => {
    const result = read(codexTelemetryReader(WINDOW), [
      tokenCount(
        1_000,
        { input_tokens: 1 },
        {
          primary: {
            used_percent: 10,
            window_minutes: 300,
            resets_at: 1_796_000_000,
          },
          plan_type: "pro",
        },
      ),
      tokenCount(
        2_000,
        { input_tokens: 2 },
        {
          primary: {
            used_percent: 30,
            window_minutes: 10_080,
            resets_at: 1_796_000_100,
          },
          secondary: null,
          plan_type: "<b>pro</b>",
        },
      ),
    ]) as { quota: unknown };
    expect(result.quota).toEqual({
      observedAt: at(2_000),
      plan: null,
      windows: [
        {
          name: "primary",
          usedPercent: 30,
          windowMinutes: 10_080,
          resetsAt: new Date(1_796_000_100_000).toISOString(),
        },
      ],
    });
  });

  it("starts a new session's totals from zero", () => {
    const result = read(codexTelemetryReader(WINDOW), [
      tokenCount(1_000, { input_tokens: 50, output_tokens: 5 }),
      { type: "session_meta", timestamp: at(1_500), payload: {} },
      tokenCount(2_000, { input_tokens: 30, output_tokens: 3 }),
    ]) as { byModel: Record<string, { uncached: number; output: number }> };
    expect(result.byModel.unknown).toMatchObject({ uncached: 80, output: 8 });
  });
});

describe("Codex's running total going down", () => {
  it("reads a total that went down as a total that started again", () => {
    const result = read(codexTelemetryReader(WINDOW), [
      tokenCount(1_000, { input_tokens: 500, output_tokens: 50 }),
      tokenCount(2_000, { input_tokens: 40, output_tokens: 4 }),
    ]) as { byModel: Record<string, { uncached: number; output: number }> };
    expect(result.byModel.unknown).toMatchObject({ uncached: 540, output: 54 });
  });
});

describe("OpenCode's telemetry reader", () => {
  it("reads each finished step's own split", () => {
    const result = read(openCodeTelemetryReader(WINDOW), [
      { type: "text", part: { text: "hidden" } },
      {
        type: "step_finish",
        part: {
          modelID: "glm-5.3",
          tokens: {
            input: 10,
            output: 4,
            reasoning: 2,
            cache: { read: 90, write: 5 },
          },
        },
      },
    ]);
    expect(result).toEqual({
      byModel: {
        "glm-5.3": {
          uncached: 10,
          cacheWrite: 5,
          cacheRead: 90,
          output: 4,
          reasoning: 2,
        },
      },
      requests: 1,
      quota: null,
    });
  });
});

describe("model labels", () => {
  it("keeps a model identifier and nothing else", () => {
    expect(modelLabel("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(modelLabel("openrouter/glm-5.3:free")).toBe(
      "openrouter/glm-5.3:free",
    );
    expect(modelLabel(null)).toBe("unknown");
    expect(modelLabel("<script>alert(1)</script>")).toBe("unrecognised");
    expect(modelLabel("sk-ant-api03 secret value")).toBe("unrecognised");
  });
});

describe("where the session files are", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });
  const S1 = "11111111-1111-4111-8111-111111111111";
  const S2 = "22222222-2222-4222-8222-222222222222";

  function file(path: string, mtimeMs: number): void {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "{}\n");
    utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  }

  it("lists Claude Code's sessions and their subagents' files written since the window's start", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-files-"));
    roots.push(dir);
    const project = join(dir, "projects", "-home-me-web");
    file(join(project, `${S1}.jsonl`), T0 + 1_000);
    file(join(project, S1, "subagents", "agent-abc.jsonl"), T0 + 2_000);
    file(join(project, `${S2}.jsonl`), T0 - 1_000);
    file(join(project, "notes.jsonl"), T0 + 1_000);
    const listed = claudeCodeSessionFiles(dir, T0, forEachDirEntry);
    expect(listed.ok && listed.value.map((f) => f.session).sort()).toEqual([
      S1,
      S1,
    ]);
  });

  it("lists Codex's rollouts by day and archived", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-files-"));
    roots.push(dir);
    file(
      join(
        dir,
        "sessions",
        "2026",
        "11",
        "20",
        `rollout-2026-11-20T10-00-00-${S1}.jsonl`,
      ),
      T0 + 1_000,
    );
    file(
      join(dir, "archived_sessions", `rollout-2026-11-19T10-00-00-${S2}.jsonl`),
      T0 + 1_000,
    );
    file(
      join(
        dir,
        "sessions",
        "2026",
        "11",
        "01",
        `rollout-2026-11-01T10-00-00-${S2}.jsonl`,
      ),
      T0 + 1_000,
    );
    const listed = codexSessionFiles(dir, T0, forEachDirEntry, T0 + 3_600_000);
    expect(listed.ok && listed.value.map((f) => f.session).sort()).toEqual([
      S1,
      S2,
    ]);
  });

  it("is supplied by Claude Code and Codex, and refused by OpenCode, which keeps its sessions in a database", () => {
    expect(harnessNamed("claude")?.telemetry).toBeDefined();
    expect(harnessNamed("codex")?.telemetry).toBeDefined();
    const opencode = harnessNamed("opencode")?.telemetry;
    expect(
      opencode?.sessionFiles("/nowhere", 0, forEachDirEntry),
    ).toMatchObject({
      ok: false,
      failure: { code: "not-supplied" },
    });
  });
});
