/**
 * Extended pass-usage telemetry (#3070, #3062):
 * - plugin release and skill variant on `pass_usage`;
 * - assigned route fields beside the pass's own session transcript model (never filled in from the route or a subagent);
 * - pickup delegation (`delegated` + role, `in-session`, `unknown`, `null` for non-pickups);
 * - Codex subagent rollouts counted once in totals and `subagent_tokens`, split by role;
 * - bounded, printable, stable role keys for Claude Code and Codex subagents;
 * - additive migration preserving pre-existing `pass_usage` rows.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setDefaultLedgerPath } from "../../shared/outbound/ledger.ts";
import { closeDatabase, openDatabase } from "../../shared/records/db.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { recordReport } from "../lib/closing-report-store.ts";
import { writeRecord, type LaunchRecord } from "../lib/launches.ts";
import {
  passUsageOf,
  passUsageRow,
  recordPassUsage,
} from "../lib/pass-usage.ts";
import { setProviderAdmissionHold } from "../lib/provider-account.ts";
import { settleProviderEnd } from "../lib/provider-pass-end.ts";
import { releaseOf } from "../lib/release.ts";
import {
  closeStateDb,
  MIGRATIONS,
  SCHEMA_VERSION,
  stateDb,
  statePath,
} from "../lib/state.ts";

const SESSION = "1b6d8f2e-1c3a-4e5f-9a7b-2d4c6e8f0a1b";
const CODEX_PARENT = "019a0000-0000-7000-8000-000000000101";
const CODEX_CHILD_A = "019a0000-0000-7000-8000-000000000102";
const CODEX_CHILD_B = "019a0000-0000-7000-8000-000000000103";
const CODEX_GRANDCHILD = "019a0000-0000-7000-8000-000000000104";
const CODEX_OTHER = "019a0000-0000-7000-8000-000000000199";
const DAY_MS = 86_400_000;

const roots: string[] = [];
let ledger = "";
let restoreHold: () => void = () => undefined;

function temp(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

beforeEach(() => {
  ledger = join(temp("pass-telemetry-ledger-"), "budget.sqlite");
  setDefaultLedgerPath(ledger);
  restoreHold = setProviderAdmissionHold(null);
});

afterEach(() => {
  restoreHold();
  setDefaultLedgerPath(null);
  closeDatabase(ledger);
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function baseLaunch(
  overrides: Partial<LaunchRecord> & {
    vendor: LaunchRecord["vendor"];
    configDir: string;
  },
): LaunchRecord {
  return {
    version: 1,
    id: `launch-${overrides.vendor}-1`,
    token: "tok",
    action: "pickup",
    repo: "Example-Org/Alpha",
    repoPath: "/repos/alpha",
    pr: null,
    item: "ENG-42",
    account: `${overrides.vendor}-seat`,
    wallBackoffMs: 3_600_000,
    replaces: null,
    facts: "f",
    createdAt: isoFromMs(currentMs() - 60_000),
    workspace: null,
    attempts: [],
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    sessionId: overrides.vendor === "claude" ? SESSION : null,
    ...overrides,
  };
}

function writeClaudeSession(
  configDir: string,
  options: {
    sessionModel?: string | null;
    subagents?: {
      id: string;
      role?: unknown;
      rawMeta?: string;
      model?: string;
      input: number;
      output: number;
    }[];
  } = {},
): void {
  const project = join(configDir, "projects", "work-tree");
  mkdirSync(project, { recursive: true });
  const message: Record<string, unknown> = {
    id: "msg_main_1",
    role: "assistant",
    usage: {
      input_tokens: 1000,
      cache_creation_input_tokens: 200,
      cache_read_input_tokens: 300,
      output_tokens: 500,
    },
  };
  if (options.sessionModel !== undefined && options.sessionModel !== null)
    message.model = options.sessionModel;
  writeFileSync(
    join(project, `${SESSION}.jsonl`),
    `${JSON.stringify({ type: "assistant", requestId: "req_main_1", message })}\n`,
  );
  const subs = options.subagents ?? [];
  if (subs.length === 0) return;
  const dir = join(project, SESSION, "subagents");
  mkdirSync(dir, { recursive: true });
  for (const sub of subs) {
    const line = {
      type: "assistant",
      isSidechain: true,
      agentId: sub.id,
      message: {
        id: `msg_${sub.id}`,
        model: sub.model ?? "subagent-model",
        usage: {
          input_tokens: sub.input,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: sub.output,
        },
      },
    };
    writeFileSync(
      join(dir, `agent-${sub.id}.jsonl`),
      `${JSON.stringify(line)}\n`,
    );
    if (sub.rawMeta !== undefined)
      writeFileSync(join(dir, `agent-${sub.id}.meta.json`), sub.rawMeta);
    else if (sub.role !== undefined)
      writeFileSync(
        join(dir, `agent-${sub.id}.meta.json`),
        JSON.stringify({ agentType: sub.role }),
      );
  }
}

function writeCodexRollout(
  configDir: string,
  dayOffset: number,
  sessionId: string,
  records: unknown[],
  baseMs = currentMs(),
): string {
  const [year, month, day] = isoFromMs(baseMs + dayOffset * DAY_MS)
    .slice(0, 10)
    .split("-") as [string, string, string];
  const dir = join(configDir, "sessions", year, month, day);
  mkdirSync(dir, { recursive: true });
  const file = join(
    dir,
    `rollout-${year}-${month}-${day}T00-00-00-${sessionId}.jsonl`,
  );
  writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return file;
}

describe("plugin release and skill variant on pass_usage", () => {
  it("records the plugin release and an empty variant by default, and reads back a set variant", () => {
    const configDir = temp("pass-telemetry-release-");
    writeClaudeSession(configDir, { sessionModel: "claude-sonnet-4-6" });
    const root = temp("pass-telemetry-state-");

    const plain = baseLaunch({ vendor: "claude", configDir });
    settleProviderEnd(plain, { code: 0, output: "" }, { root });
    expect(passUsageOf(plain.id, root)).toMatchObject({
      release: releaseOf() ?? null,
      skillVariant: null,
    });

    const variantRecord = baseLaunch({
      id: "launch-claude-variant",
      vendor: "claude",
      configDir,
      release: "0.999.0",
      skillVariant: "do-item-slim-v2",
    });
    settleProviderEnd(variantRecord, { code: 0, output: "" }, { root });
    expect(passUsageOf(variantRecord.id, root)).toMatchObject({
      release: "0.999.0",
      skillVariant: "do-item-slim-v2",
    });
  });
});

describe("assigned route vs ran-on session model", () => {
  it("records assigned route fields beside the pass's own session model, ignoring subagent models", () => {
    const configDir = temp("pass-telemetry-route-");
    writeClaudeSession(configDir, {
      sessionModel: "claude-sonnet-4-6",
      subagents: [
        {
          id: "impl",
          role: "Backend Agent",
          model: "claude-opus-4-6",
          // Larger output than the main session so a naive whole-launch mainModel would pick the subagent's model.
          input: 100_000,
          output: 50_000,
        },
      ],
    });
    const root = temp("pass-telemetry-state-");
    const record = baseLaunch({
      vendor: "claude",
      configDir,
      routeAgent: "Backend Agent",
      tier: "complex",
      model: "claude-opus-4-6",
      effort: "max",
    });
    settleProviderEnd(
      record,
      { code: 0, output: "", model: "claude-opus-4-6" },
      { root },
    );
    expect(passUsageOf(record.id, root)).toMatchObject({
      routeAgent: "Backend Agent",
      routeTier: "complex",
      routeModel: "claude-opus-4-6",
      routeEffort: "max",
      model: "claude-sonnet-4-6",
    });
  });

  it("keeps the ran-on model null when the session transcript names no model, never copying the route or ran.model", () => {
    const configDir = temp("pass-telemetry-nomodel-");
    writeClaudeSession(configDir, {
      sessionModel: null,
      subagents: [
        {
          id: "sub1",
          role: "reviewer",
          model: "claude-haiku-4-5",
          input: 500,
          output: 100,
        },
      ],
    });
    const root = temp("pass-telemetry-state-");
    const record = baseLaunch({
      vendor: "claude",
      configDir,
      routeAgent: "general-purpose",
      tier: "standard",
      model: "claude-sonnet-4-6",
      effort: "high",
    });
    settleProviderEnd(
      record,
      { code: 0, output: "", model: "claude-sonnet-4-6" },
      { root },
    );
    expect(passUsageOf(record.id, root)).toMatchObject({
      routeAgent: "general-purpose",
      routeTier: "standard",
      routeModel: "claude-sonnet-4-6",
      routeEffort: "high",
      model: null,
    });
  });

  it("keeps every route field empty when stage settings exist without a derived route", () => {
    const configDir = temp("pass-telemetry-unrouted-");
    writeClaudeSession(configDir, { sessionModel: "claude-sonnet-4-6" });
    const root = temp("pass-telemetry-state-");
    const record = baseLaunch({
      vendor: "claude",
      configDir,
      tier: "standard",
      model: "claude-sonnet-4-6",
      effort: "high",
    });
    settleProviderEnd(record, { code: 0, output: "" }, { root });
    expect(passUsageOf(record.id, root)).toMatchObject({
      routeAgent: null,
      routeTier: null,
      routeModel: null,
      routeEffort: null,
    });
  });
});

describe("pickup delegation recording", () => {
  it("records delegated + role, in-session (even with subagents), unknown when unreported, and null for non-pickups", () => {
    const configDir = temp("pass-telemetry-deleg-");
    writeClaudeSession(configDir, {
      sessionModel: "claude-sonnet-4-6",
      subagents: [{ id: "lens", role: "reviewer", input: 10, output: 10 }],
    });
    const root = temp("pass-telemetry-state-");

    const delegated = baseLaunch({
      id: "launch-delegated",
      vendor: "claude",
      configDir,
    });
    writeRecord(delegated, root);
    recordReport(
      delegated.id,
      {
        schema: "closing-report/v1",
        concluded: "Delegated implementation and opened PR.",
        suggested_next: { step: "Drive PR.", owner: "line" },
        delegation: { mode: "delegated", role: "Backend Agent" },
      },
      "agent",
      root,
    );
    settleProviderEnd(delegated, { code: 0, output: "" }, { root });
    expect(passUsageOf(delegated.id, root)).toMatchObject({
      delegation: "delegated",
      delegatedRole: "Backend Agent",
    });

    const inSession = baseLaunch({
      id: "launch-insession",
      vendor: "claude",
      configDir,
    });
    writeRecord(inSession, root);
    recordReport(
      inSession.id,
      {
        schema: "closing-report/v1",
        concluded: "Implemented in session and opened PR.",
        suggested_next: { step: "Drive PR.", owner: "line" },
        delegation: { mode: "in-session" },
      },
      "agent",
      root,
    );
    settleProviderEnd(inSession, { code: 0, output: "" }, { root });
    expect(passUsageOf(inSession.id, root)).toMatchObject({
      delegation: "in-session",
      delegatedRole: null,
    });

    const unreported = baseLaunch({
      id: "launch-unknown-deleg",
      vendor: "claude",
      configDir,
    });
    writeRecord(unreported, root);
    settleProviderEnd(unreported, { code: 1, output: "" }, { root });
    expect(passUsageOf(unreported.id, root)).toMatchObject({
      delegation: "unknown",
      delegatedRole: null,
    });

    const followup = baseLaunch({
      id: "launch-followup",
      action: "followup",
      pr: 77,
      item: null,
      vendor: "claude",
      configDir,
    });
    settleProviderEnd(followup, { code: 0, output: "" }, { root });
    expect(passUsageOf(followup.id, root)).toMatchObject({
      delegation: null,
      delegatedRole: null,
    });

    // A non-agent closing report (e.g. written by wrapper) never establishes delegation.
    const wrapperReported = baseLaunch({
      id: "launch-wrapper-report",
      vendor: "claude",
      configDir,
    });
    writeRecord(wrapperReported, root);
    recordReport(
      wrapperReported.id,
      {
        schema: "closing-report/v1",
        concluded: "Wrapper closed the launch.",
        suggested_next: {
          step: "Investigate.",
          owner: "person",
          act: "Investigate",
        },
        delegation: { mode: "in-session" },
      },
      "wrapper",
      root,
    );
    settleProviderEnd(wrapperReported, { code: 1, output: "" }, { root });
    expect(passUsageOf(wrapperReported.id, root)).toMatchObject({
      delegation: "unknown",
      delegatedRole: null,
    });
  });

  it("records unknown delegation after every closing-report read retry fails", () => {
    const configDir = temp("pass-telemetry-deleg-read-failure-");
    writeClaudeSession(configDir, { sessionModel: "claude-sonnet-4-6" });
    const root = temp("pass-telemetry-state-");
    const record = baseLaunch({
      id: "launch-delegation-read-failure",
      vendor: "claude",
      configDir,
    });
    writeRecord(record, root);
    stateDb(root).run("DROP TABLE launches");

    settleProviderEnd(record, { code: 1, output: "" }, { root });

    expect(passUsageOf(record.id, root)).toMatchObject({
      delegation: "unknown",
      delegatedRole: null,
    });
  });
});

describe("Codex subagent spend by role", () => {
  it("counts Codex subagent rollouts once in totals and subagent share, split by role, across midnight and nested depth", () => {
    const configDir = temp("pass-telemetry-codex-");
    const root = temp("pass-telemetry-state-");
    const baseMs = currentMs();

    // Parent rollout on day 0
    writeCodexRollout(
      configDir,
      0,
      CODEX_PARENT,
      [
        {
          timestamp: isoFromMs(baseMs),
          type: "session_meta",
          payload: { id: CODEX_PARENT, cwd: "/work/tree" },
        },
        {
          timestamp: isoFromMs(baseMs + 1000),
          type: "turn_context",
          payload: { model: "gpt-6.2-parent" },
        },
        {
          timestamp: isoFromMs(baseMs + 2000),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 400,
                output_tokens: 200,
              },
            },
          },
        },
      ],
      baseMs,
    );

    // Child A (thread_spawn with role containing space) on day 0
    writeCodexRollout(
      configDir,
      0,
      CODEX_CHILD_A,
      [
        {
          timestamp: isoFromMs(baseMs + 3000),
          type: "session_meta",
          payload: {
            id: CODEX_CHILD_A,
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: CODEX_PARENT,
                  depth: 1,
                  agent_role: "Backend Worker",
                },
              },
            },
          },
        },
        {
          timestamp: isoFromMs(baseMs + 3500),
          type: "turn_context",
          payload: { model: "gpt-6.2-subagent" },
        },
        {
          timestamp: isoFromMs(baseMs + 4000),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 500,
                cached_input_tokens: 100,
                output_tokens: 50,
              },
            },
          },
        },
      ],
      baseMs,
    );

    // Child B (legacy session_id link, no role -> unknown) on day +1 (UTC midnight crossing)
    writeCodexRollout(
      configDir,
      1,
      CODEX_CHILD_B,
      [
        {
          timestamp: isoFromMs(baseMs + DAY_MS),
          type: "session_meta",
          payload: { id: CODEX_CHILD_B, session_id: CODEX_PARENT },
        },
        {
          timestamp: isoFromMs(baseMs + DAY_MS + 1000),
          type: "turn_context",
          payload: { model: "gpt-6.2-mini" },
        },
        {
          timestamp: isoFromMs(baseMs + DAY_MS + 2000),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 300,
                cached_input_tokens: 50,
                output_tokens: 25,
              },
            },
          },
        },
      ],
      baseMs,
    );

    // Grandchild (parent is CODEX_CHILD_A, role "explorer") on day +1
    writeCodexRollout(
      configDir,
      1,
      CODEX_GRANDCHILD,
      [
        {
          timestamp: isoFromMs(baseMs + DAY_MS + 3000),
          type: "session_meta",
          payload: {
            id: CODEX_GRANDCHILD,
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: CODEX_CHILD_A,
                  depth: 2,
                  agent_role: "explorer",
                },
              },
            },
          },
        },
        {
          timestamp: isoFromMs(baseMs + DAY_MS + 4000),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 0,
                output_tokens: 20,
              },
            },
          },
        },
      ],
      baseMs,
    );

    // Unrelated session on day 0 — must NOT be counted
    writeCodexRollout(
      configDir,
      0,
      CODEX_OTHER,
      [
        {
          timestamp: isoFromMs(baseMs),
          type: "session_meta",
          payload: { id: CODEX_OTHER, cwd: "/other/tree" },
        },
        {
          timestamp: isoFromMs(baseMs + 5000),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 999_999,
                cached_input_tokens: 0,
                output_tokens: 999_999,
              },
            },
          },
        },
      ],
      baseMs,
    );

    const record = baseLaunch({
      vendor: "codex",
      configDir,
      sessionId: null,
      createdAt: isoFromMs(baseMs),
    });
    settleProviderEnd(
      record,
      { code: 0, head: `session id: ${CODEX_PARENT}\n` },
      { root },
    );

    const row = passUsageOf(record.id, root);
    expect(row).toMatchObject({
      harness: "codex",
      // Own session model, NOT the subagent's model.
      model: "gpt-6.2-parent",
      usage: "complete",
      // Uncached input: (1000-400) + (500-100) + (300-50) + (100-0) = 600 + 400 + 250 + 100 = 1350
      inputTokens: 1350,
      cacheWriteTokens: 0,
      // Cached input: 400 + 100 + 50 + 0 = 550
      cacheReadTokens: 550,
      // Output: 200 + 50 + 25 + 20 = 295
      outputTokens: 295,
      // Subagents: (500+50) + (300+25) + (100+20) = 550 + 325 + 120 = 995
      subagentTokens: 995,
      subagentRoles: {
        "Backend Worker": 550,
        unknown: 325,
        explorer: 120,
      },
    });
  });

  it("reads a Codex subagent with a large opening session_meta and counts archived duplicates only once", () => {
    const configDir = temp("pass-telemetry-codex-large-");
    const root = temp("pass-telemetry-state-");
    const baseMs = currentMs();

    writeCodexRollout(
      configDir,
      0,
      CODEX_PARENT,
      [
        {
          timestamp: isoFromMs(baseMs),
          type: "session_meta",
          payload: { id: CODEX_PARENT, cwd: "/work/tree" },
        },
        {
          timestamp: isoFromMs(baseMs + 1000),
          type: "turn_context",
          payload: { model: "gpt-6.2-parent" },
        },
        {
          timestamp: isoFromMs(baseMs + 2000),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 0,
                output_tokens: 10,
              },
            },
          },
        },
      ],
      baseMs,
    );

    const childRecords = [
      {
        timestamp: isoFromMs(baseMs + 3000),
        type: "session_meta",
        payload: {
          id: CODEX_CHILD_A,
          base_instructions: { text: "z".repeat(48 * 1024) },
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: CODEX_PARENT,
                depth: 1,
                agent_role: "reviewer",
              },
            },
          },
        },
      },
      {
        timestamp: isoFromMs(baseMs + 4000),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 200,
              cached_input_tokens: 50,
              output_tokens: 40,
            },
          },
        },
      },
    ];
    writeCodexRollout(configDir, 0, CODEX_CHILD_A, childRecords, baseMs);
    // Duplicate of the same child session in archived_sessions must not double-count.
    const archived = join(configDir, "archived_sessions");
    mkdirSync(archived, { recursive: true });
    writeFileSync(
      join(archived, `rollout-2026-12-12T00-00-00-${CODEX_CHILD_A}.jsonl`),
      `${childRecords.map((r) => JSON.stringify(r)).join("\n")}\n`,
    );

    const record = baseLaunch({
      vendor: "codex",
      configDir,
      sessionId: null,
      createdAt: isoFromMs(baseMs),
    });
    settleProviderEnd(
      record,
      { code: 0, head: `session id: ${CODEX_PARENT}\n` },
      { root },
    );
    expect(passUsageOf(record.id, root)).toMatchObject({
      usage: "complete",
      inputTokens: 100 + 150,
      cacheReadTokens: 50,
      outputTokens: 10 + 40,
      subagentTokens: 240,
      subagentRoles: { reviewer: 240 },
    });
  });

  it("marks usage unavailable when a sibling Codex rollout cannot be read rather than undercounting", () => {
    if (process.getuid?.() === 0) return;
    const configDir = temp("pass-telemetry-codex-eacces-");
    const root = temp("pass-telemetry-state-");
    const baseMs = currentMs();

    writeCodexRollout(
      configDir,
      0,
      CODEX_PARENT,
      [
        {
          timestamp: isoFromMs(baseMs),
          type: "session_meta",
          payload: { id: CODEX_PARENT },
        },
        {
          timestamp: isoFromMs(baseMs + 1000),
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 0,
                output_tokens: 10,
              },
            },
          },
        },
      ],
      baseMs,
    );
    const locked = writeCodexRollout(
      configDir,
      0,
      CODEX_CHILD_A,
      [
        {
          type: "session_meta",
          payload: { id: CODEX_CHILD_A, session_id: CODEX_PARENT },
        },
      ],
      baseMs,
    );
    chmodSync(locked, 0o000);
    try {
      const record = baseLaunch({
        vendor: "codex",
        configDir,
        sessionId: null,
        createdAt: isoFromMs(baseMs),
      });
      settleProviderEnd(
        record,
        { code: 0, head: `session id: ${CODEX_PARENT}\n` },
        { root },
      );
      expect(passUsageOf(record.id, root)).toMatchObject({
        usage: "unavailable",
        inputTokens: null,
        subagentTokens: null,
      });
    } finally {
      chmodSync(locked, 0o600);
    }
  });
});

describe("bounded, printable, stable subagent role keys (#3062)", () => {
  it("attributes space, over-length and control-character agentTypes to distinct bounded printable keys, keeping missing/unreadable under unknown", () => {
    const configDir = temp("pass-telemetry-roles-");
    const longPrefix = "a".repeat(105);
    const longA = `${longPrefix}-alpha`;
    const longB = `${longPrefix}-beta`;
    writeClaudeSession(configDir, {
      sessionModel: "claude-sonnet-4-6",
      subagents: [
        { id: "space", role: "Backend Agent", input: 100, output: 10 },
        { id: "underscore", role: "Backend_Agent", input: 200, output: 20 },
        { id: "longa", role: longA, input: 300, output: 30 },
        { id: "longb", role: longB, input: 400, output: 40 },
        { id: "ctrl", role: "bad\nrole\x07", input: 500, output: 50 },
        { id: "ctrlonly", role: "\x01\x02", input: 600, output: 60 },
        { id: "missing", input: 70, output: 7 },
        { id: "unreadable", rawMeta: "{not json", input: 80, output: 8 },
        { id: "empty", role: "", input: 90, output: 9 },
      ],
    });
    const root = temp("pass-telemetry-state-");
    const record = baseLaunch({ vendor: "claude", configDir });
    settleProviderEnd(record, { code: 0, output: "" }, { root });
    const row = passUsageOf(record.id, root);
    const roles = row?.subagentRoles ?? {};
    const entries = Object.entries(roles);

    // 6 valid roles + 1 unknown bucket (missing + unreadable + empty = 77 + 88 + 99 = 264)
    expect(entries).toHaveLength(7);
    expect(roles["Backend Agent"]).toBe(110);
    expect(roles.Backend_Agent).toBe(220);
    expect(roles.unknown).toBe(77 + 88 + 99);

    // Every role key is printable ASCII (0x20..0x7E) and <= 100 chars.
    for (const [key] of entries) {
      expect(key.length).toBeGreaterThan(0);
      expect(key.length).toBeLessThanOrEqual(100);
      expect(/^[\x20-\x7e]+$/.test(key)).toBe(true);
    }

    // Distinct over-length and control-character roles stay separate from each other and from unknown.
    const totals = Object.values(roles).sort((a, b) => a - b);
    expect(totals).toEqual([110, 220, 264, 330, 440, 550, 660]);
  });
});

describe("additive migration of pass_usage", () => {
  it("migrates an existing state database additively and reads a pre-migration row back unchanged", () => {
    const root = temp("pass-telemetry-migrate-");
    const path = statePath(root);
    const before = openDatabase({
      path,
      migrations: MIGRATIONS.slice(0, -1),
    });
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    before.value
      .query(
        `INSERT INTO pass_usage (
          launch, repo, stage, account, account_kind, harness, model, usage,
          input_tokens, cache_write_tokens, cache_read_tokens, output_tokens,
          subagent_tokens, subagent_roles, billing, cost_micros, duration_ms,
          outcome, exit_code, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "old-launch-1",
        "example-org/alpha",
        "pickup",
        "claude-seat",
        "subscription",
        "claude",
        "claude-sonnet-4-6",
        "complete",
        100,
        20,
        30,
        40,
        15,
        JSON.stringify({ reviewer: 15 }),
        "subscription",
        null,
        5000,
        "succeeded",
        0,
        "2026-12-01T00:00:00.000Z",
      );
    closeDatabase(path);

    const db = stateDb(root);
    const version = (
      db.query("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    expect(version).toBe(SCHEMA_VERSION);

    expect(passUsageOf("old-launch-1", root)).toEqual({
      launch: "old-launch-1",
      repo: "example-org/alpha",
      stage: "pickup",
      account: "claude-seat",
      accountKind: "subscription",
      harness: "claude",
      model: "claude-sonnet-4-6",
      usage: "complete",
      inputTokens: 100,
      cacheWriteTokens: 20,
      cacheReadTokens: 30,
      outputTokens: 40,
      subagentTokens: 15,
      subagentRoles: { reviewer: 15 },
      billing: "subscription",
      costMicros: null,
      durationMs: 5000,
      outcome: "succeeded",
      exitCode: 0,
      recordedAt: "2026-12-01T00:00:00.000Z",
      release: null,
      skillVariant: null,
      routeAgent: null,
      routeTier: null,
      routeModel: null,
      routeEffort: null,
      delegation: null,
      delegatedRole: null,
    });

    // A fresh row with skillVariant written via passUsageRow reads back cleanly too.
    const fresh = passUsageRow({
      record: baseLaunch({
        id: "new-launch-1",
        vendor: "opencode",
        configDir: root,
        release: "0.409.0",
        skillVariant: "variant-a",
      }),
      ran: { code: 0 },
      usage: null,
      subagents: null,
      billing: "subscription",
      costMicros: null,
      nowMs: currentMs(),
    });
    expect(recordPassUsage(fresh, root)).toBe("recorded");
    expect(passUsageOf("new-launch-1", root)).toMatchObject({
      release: "0.409.0",
      skillVariant: "variant-a",
      subagentTokens: null,
      subagentRoles: null,
      delegation: "unknown",
      delegatedRole: null,
    });
  });
});
