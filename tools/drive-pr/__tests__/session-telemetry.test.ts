/**
 * The harnesses' `telemetry`: each session file's tokens by model and by
 * what they bill as, in a window, its newest quota reading, and where each
 * program keeps the files.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  type Dirent,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  harnesses,
  harnessNamed,
} from "../../../plugin/shared/agent-harness/index.ts";
import { fakeHarness } from "../../../plugin/shared/__tests__/fake-harness.ts";
import {
  claudeCodeSessionFiles,
  codexSessionFiles,
} from "../../../plugin/shared/agent-harness/session-files.ts";
import {
  claudeCodeTelemetryReader,
  codexTelemetryReader,
  openCodeTelemetryReader,
} from "../../../plugin/shared/agent-harness/session-telemetry.ts";
import { modelLabel } from "../../../plugin/shared/agent-harness/token-anatomy.ts";
import { byPlatform } from "../../../lib/test-helpers/windows-skip.ts";
import { forEachDirEntry } from "../../../packages/harness/src/skills/drive-pr/lib/quota/types.ts";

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
      timed: expect.any(Array),
      partial: false,
      requests: 2,
      quota: null,
      parentSession: null,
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
      timed: expect.any(Array),
      partial: false,
      requests: 1,
      quota: null,
      parentSession: null,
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

describe("Codex's totals across a session_meta record", () => {
  const meta = { type: "session_meta", timestamp: at(1_500), payload: {} };
  const after = (last: Record<string, number> | null) => {
    const next = tokenCount(2_000, { input_tokens: 80 });
    const info = next.payload.info as Record<string, unknown>;
    if (last !== null) info.last_token_usage = last;
    const reader = codexTelemetryReader(WINDOW);
    for (const record of [tokenCount(1_000, { input_tokens: 50 }), meta, next])
      reader.line(JSON.stringify(record));
    const result = reader.result();
    return [result.byModel.unknown?.uncached, result.partial];
  };

  it("counts a new counter whole, a continuing one by its difference, and says when it cannot tell", () => {
    expect(after({ input_tokens: 80, output_tokens: 0 })).toEqual([130, false]);
    expect(after({ input_tokens: 30, output_tokens: 0 })).toEqual([80, false]);
    expect(after({ input_tokens: 30 })).toEqual([80, true]);
    expect(after({})).toEqual([80, true]);
    expect(after(null)).toEqual([80, true]);
  });
});

describe("a Codex subagent's rollout", () => {
  const CHILD = "01a23b98-0000-4000-8000-000000000001";
  const PARENT = "01a23b96-0000-4000-8000-000000000002";
  it("names the session it was started from, by its root or by the parent's record after its own", () => {
    const byRoot = read(codexTelemetryReader(WINDOW), [
      {
        type: "session_meta",
        timestamp: at(0),
        payload: { id: CHILD, session_id: PARENT },
      },
    ]) as { parentSession: string | null };
    expect(byRoot.parentSession).toBe(PARENT);
    const byLater = read(codexTelemetryReader(WINDOW), [
      {
        type: "session_meta",
        timestamp: at(0),
        payload: { id: CHILD, session_id: CHILD },
      },
      {
        type: "session_meta",
        timestamp: at(0),
        payload: { id: PARENT, session_id: PARENT },
      },
    ]) as { parentSession: string | null };
    expect(byLater.parentSession).toBe(PARENT);
    const own = read(codexTelemetryReader(WINDOW), [
      {
        type: "session_meta",
        timestamp: at(0),
        payload: { id: PARENT, session_id: PARENT },
      },
    ]) as { parentSession: string | null };
    expect(own.parentSession).toBeNull();
    const bySpawn = read(codexTelemetryReader(WINDOW), [
      {
        type: "session_meta",
        timestamp: at(0),
        payload: {
          id: CHILD,
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: PARENT,
                depth: 1,
                agent_role: "explorer",
              },
            },
          },
        },
      },
    ]) as { parentSession: string | null };
    expect(bySpawn.parentSession).toBe(PARENT);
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
      timed: [],
      partial: false,
      requests: 1,
      quota: null,
      parentSession: null,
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
    expect(modelLabel("sk-proj-abc123")).toBe("unrecognised");
    expect(modelLabel("AKIAIOSFODNN7EXAMPLE")).toBe("unrecognised");
    expect(modelLabel("ghp_0123456789abcdef")).toBe("unrecognised");
    expect(modelLabel("a8f5f167f44f4964e6c998dee827110c")).toBe("unrecognised");
    expect(modelLabel("claude-sonnet-5-5-20261001")).toBe(
      "claude-sonnet-5-5-20261001",
    );
    expect(modelLabel("gpt-6.2-sol")).toBe("gpt-6.2-sol");
    // A provider's dated form; an address is still not a model.
    expect(modelLabel("vertex/claude-sonnet-5-5@20261001")).toBe(
      "vertex/claude-sonnet-5-5@20261001",
    );
    expect(modelLabel("someone@example.com")).toBe("unrecognised");
  });
});

describe("where the session files are", () => {
  const roots: string[] = [];
  const locked: string[] = [];
  afterEach(() => {
    for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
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
    expect(
      listed.ok && listed.value.files.map((f) => f.session).sort(),
    ).toEqual([S1, S1]);
  });

  it("lists Codex's rollouts of every day, a resumed older one among them, and archived", () => {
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
    const listed = codexSessionFiles(dir, T0, forEachDirEntry);
    expect(
      listed.ok && listed.value.files.map((f) => f.session).sort(),
    ).toEqual([S1, S2, S2]);
  });

  it("goes on past a directory or file that does not read, and says so, and says when it reached its bound", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-partial-"));
    roots.push(dir);
    const projects = join(dir, "projects");
    file(join(projects, "a-broken", `${S1}.jsonl`), T0 + 1_000);
    file(join(projects, "b-locked", `${S1}.jsonl`), T0 + 1_000);
    file(join(projects, "c-fine", `${S2}.jsonl`), T0 + 1_000);
    // Listed but not searchable: each file's time does not read.
    chmodSync(join(projects, "b-locked"), 0o600);
    locked.push(join(projects, "b-locked"));
    const walk: Parameters<typeof claudeCodeSessionFiles>[2] = (
      path,
      onEntry,
    ) => {
      if (path.endsWith("a-broken")) return false;
      // In name order, so the broken project comes before the others.
      const entries: Dirent[] = [];
      const read = forEachDirEntry(path, (entry) => entries.push(entry) > 0);
      entries.sort((x, y) => x.name.localeCompare(y.name));
      for (const entry of entries) if (!onEntry(entry)) break;
      return read;
    };
    const listed = claudeCodeSessionFiles(dir, T0, walk);
    if (!listed.ok) throw new Error("not listed");
    const reason =
      "a directory's mode does not deny reading a file's time on Windows";
    expect(listed.value.files.map((f) => f.session).sort()).toEqual(
      byPlatform(reason, { windows: [S1, S2], posix: [S2] }),
    );
    expect(listed.value.unread.map((u) => u.path).sort()).toEqual(
      byPlatform(reason, {
        windows: [join(projects, "a-broken")],
        posix: [
          join(projects, "a-broken"),
          join(projects, "b-locked", `${S1}.jsonl`),
        ],
      }),
    );
    expect(listed.value.unread.every((u) => u.cause.length > 0)).toBe(true);
    expect(listed.value.truncated).toBe(false);
    const bounded = claudeCodeSessionFiles(dir, T0, forEachDirEntry, 2);
    expect(bounded.ok && bounded.value.truncated).toBe(true);
  });

  it("is supplied by Claude Code and Codex, and refused by OpenCode, which keeps its sessions in a database", () => {
    // A harness declares the operation in its capabilities exactly when it has the member.
    for (const harness of harnesses())
      expect(harness.capabilities.telemetry).toBe(
        harness.telemetry !== undefined,
      );
    expect(fakeHarness.capabilities.telemetry).toBe(false);
    expect(harnessNamed("claude")?.capabilities.telemetry).toBe(true);
    expect(harnessNamed("codex")?.capabilities.telemetry).toBe(true);
    const opencode = harnessNamed("opencode")?.telemetry;
    expect(
      opencode?.sessionFiles("/nowhere", 0, forEachDirEntry),
    ).toMatchObject({
      ok: false,
      failure: { code: "not-supplied" },
    });
  });
});

describe("a usage record that does not read", () => {
  const partial = (lines: string[]) => {
    const reader = claudeCodeTelemetryReader(WINDOW);
    for (const line of lines) reader.line(line);
    return reader.result().partial;
  };
  const good = JSON.stringify(assistant("a", 10, { input_tokens: 1 }));

  it("marks the file partial, but for a torn last line", () => {
    const torn = good.slice(0, -5);
    expect(partial([good, torn])).toBe(false);
    expect(partial([torn, good])).toBe(true);
    expect(
      partial([
        JSON.stringify(assistant("b", 10, { input_tokens: "7" as never })),
      ]),
    ).toBe(true);
  });
});
