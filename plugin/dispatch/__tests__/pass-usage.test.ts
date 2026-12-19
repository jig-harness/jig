/**
 * The pass-usage row each dispatched launch's end writes: a subscription
 * pass's tokens by kind with no cost, reservation or ledger row; a provider
 * pass's beside its cost; usage that cannot be read kept as unavailable or
 * partial, never as zero; and one row per launch however often it is
 * settled.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ok } from "../../shared/outcome.ts";
import { closeDatabase } from "../../shared/records/db.ts";
import {
  ledgerReport,
  setDefaultLedgerPath,
} from "../../shared/outbound/ledger.ts";
import { launchPass } from "../../shared/outbound/provider-budget.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { removeRecord, type LaunchRecord } from "../lib/launches.ts";
import type { MachineAccount, MachineConfig } from "../lib/machine-config.ts";
import {
  passOutcome,
  passUsageOf,
  passUsageRow,
  recordPassUsage,
} from "../lib/pass-usage.ts";
import {
  providerIdentity,
  setProviderAdmissionHold,
} from "../../shared/machine-file/provider-account.ts";
import { settleProviderEnd } from "../lib/provider-pass-end.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";

const FIXTURES = resolve(
  import.meta.dir,
  "../../shared/__tests__/fixtures/provider-answers",
);
const SESSION = "0b6d8f2e-1c3a-4e5f-9a7b-2d4c6e8f0a1b";
const CODEX_SESSION = "019a0000-0000-7000-8000-000000000001";

let roots: string[] = [];
let ledger = "";
let restoreHold: () => void = () => undefined;

function temp(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

beforeEach(() => {
  ledger = join(temp("pass-usage-ledger-"), "budget.sqlite");
  setDefaultLedgerPath(ledger);
  restoreHold = setProviderAdmissionHold(null);
});
afterEach(() => {
  restoreHold();
  setDefaultLedgerPath(null);
  closeDatabase(ledger);
  for (const root of roots) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
  roots = [];
});

/** A launch on a subscription account of `vendor`, whose configuration directory is `configDir`. */
function subscriptionLaunch(
  vendor: LaunchRecord["vendor"],
  configDir: string,
  sessionId: string | null,
): LaunchRecord {
  return {
    version: 1,
    id: `launch-${vendor}`,
    token: "t",
    action: "pickup",
    repo: "Example-Org/Alpha",
    repoPath: "/repos/alpha",
    pr: null,
    account: `${vendor}-seat`,
    vendor,
    configDir,
    wallBackoffMs: 3_600_000,
    replaces: null,
    facts: "f",
    createdAt: isoFromMs(currentMs() - 60_000),
    workspace: null,
    attempts: [],
    item: "ENG-4",
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    sessionId,
  };
}

/** A pay-per-token OpenCode account on a provider, and a launch on it. */
function providerLaunch(): { account: MachineAccount; record: LaunchRecord } {
  const credential = "op://Jig/router/credential";
  const identity = providerIdentity(
    "openrouter",
    credential,
    "https://openrouter.ai/api",
  );
  const account: MachineAccount = {
    name: "router",
    vendor: "opencode",
    configDir: temp("pass-usage-router-"),
    identity,
    maxPerAccount: 2,
    provider: {
      harness: "opencode",
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api",
      credential,
      billing: "pay-per-token",
      spendCap: { daily: "20.00", perRun: null, timezone: "UTC" },
      models: [{ id: "some-model", price: { input: "3.00", output: "15.00" } }],
    },
  };
  const record: LaunchRecord = {
    ...subscriptionLaunch("opencode", account.configDir, null),
    id: "launch-router",
    account: "router",
    provider: {
      provider: "openrouter",
      harness: "opencode",
      baseUrl: "https://openrouter.ai/api",
      identity,
    },
  };
  return { account, record };
}

function machine(a: MachineAccount) {
  return () =>
    ok({ accounts: [a], wallBackoffMs: 3_600_000 } as unknown as MachineConfig);
}

/** Claude Code's session transcript under `configDir`, and its subagents' beside it. */
function claudeTranscripts(
  configDir: string,
  subagents: { id: string; role?: string; usage: Record<string, number> }[],
): void {
  const project = join(configDir, "projects", "work-tree");
  mkdirSync(project, { recursive: true });
  copyFileSync(
    join(FIXTURES, "claude-code-transcript-usage.jsonl"),
    join(project, `${SESSION}.jsonl`),
  );
  const dir = join(project, SESSION, "subagents");
  mkdirSync(dir, { recursive: true });
  for (const subagent of subagents) {
    const lines = [
      { type: "user", isSidechain: true, agentId: subagent.id },
      {
        type: "assistant",
        isSidechain: true,
        agentId: subagent.id,
        message: {
          id: `msg_${subagent.id}`,
          model: "some-model",
          usage: subagent.usage,
        },
      },
    ];
    writeFileSync(
      join(dir, `agent-${subagent.id}.jsonl`),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    );
    if (subagent.role !== undefined)
      writeFileSync(
        join(dir, `agent-${subagent.id}.meta.json`),
        JSON.stringify({ agentType: subagent.role, description: "a review" }),
      );
  }
}

/** Codex's rollout of `CODEX_SESSION` under `configDir`, filed by today's date. */
function codexRollout(configDir: string): void {
  const [year, month, day] = isoFromMs(currentMs()).slice(0, 10).split("-") as [
    string,
    string,
    string,
  ];
  const dir = join(configDir, "sessions", year, month, day);
  mkdirSync(dir, { recursive: true });
  copyFileSync(
    join(FIXTURES, "codex-rollout-usage.jsonl"),
    join(dir, `rollout-2026-01-01T00-00-00-${CODEX_SESSION}.jsonl`),
  );
}

function usageRows(root: string): number {
  return (
    stateDb(root).query("SELECT COUNT(*) AS n FROM pass_usage").get() as {
      n: number;
    }
  ).n;
}

describe("a Claude Code subscription pass's usage", () => {
  it("records a Claude Code pass's tokens by kind, its subagents' apart, and no cost, reservation or ledger row", () => {
    const configDir = temp("pass-usage-claude-");
    claudeTranscripts(configDir, [
      {
        id: "a1",
        role: "general-purpose",
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 1_000,
          cache_read_input_tokens: 2_000,
          output_tokens: 90,
        },
      },
      {
        id: "a2",
        usage: {
          input_tokens: 5,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 5,
        },
      },
    ]);
    const root = temp("pass-usage-state-");
    const record = subscriptionLaunch("claude", configDir, SESSION);
    const end = settleProviderEnd(
      record,
      { code: 0, output: "done", started: currentMs() - 5_000 },
      { root },
    );
    expect(end).toEqual({ refused: false, parked: true });
    const row = passUsageOf(record.id, root);
    expect(row).toMatchObject({
      repo: "example-org/alpha",
      stage: "pickup",
      account: "claude-seat",
      accountKind: "subscription",
      harness: "claude",
      model: "some-model",
      usage: "complete",
      // The session's own requests and both subagents', each once.
      inputTokens: 250_000 + 10 + 5,
      cacheWriteTokens: 50_000 + 1_000,
      cacheReadTokens: 100_000 + 2_000,
      outputTokens: 40_000 + 90 + 5,
      subagentTokens: 3_100 + 10,
      subagentRoles: { "general-purpose": 3_100, unknown: 10 },
      billing: "subscription",
      costMicros: null,
      outcome: "succeeded",
      exitCode: 0,
    });
    expect(row?.durationMs).toBeGreaterThanOrEqual(5_000);
    expect(launchPass(record.id)).toBeNull();
    expect(ledgerReport({}).rows).toHaveLength(0);
  });
});

describe("a Codex subscription pass's usage", () => {
  it("records a Codex pass's tokens from its rollout, the session its program printed", () => {
    const configDir = temp("pass-usage-codex-");
    codexRollout(configDir);
    const root = temp("pass-usage-state-");
    const record = subscriptionLaunch("codex", configDir, null);
    settleProviderEnd(
      record,
      { code: 1, head: `session id: ${CODEX_SESSION}\n` },
      { root },
    );
    expect(passUsageOf(record.id, root)).toMatchObject({
      accountKind: "subscription",
      harness: "codex",
      model: "some-codex-model",
      usage: "complete",
      inputTokens: 200_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 200_000,
      outputTokens: 40_000,
      subagentTokens: null,
      billing: "subscription",
      costMicros: null,
      outcome: "failed",
      exitCode: 1,
    });
    expect(ledgerReport({}).rows).toHaveLength(0);
  });
});

describe("usage that cannot be read", () => {
  it("keeps a pass whose transcript is missing or unreadable as unavailable, never zero, and its end unchanged", () => {
    const root = temp("pass-usage-state-");
    const missing = subscriptionLaunch(
      "claude",
      temp("pass-usage-none-"),
      SESSION,
    );
    expect(
      settleProviderEnd(missing, { code: 0, output: "done" }, { root }),
    ).toEqual({ refused: false, parked: true });
    const torn = temp("pass-usage-torn-");
    mkdirSync(join(torn, "projects", "work-tree"), { recursive: true });
    writeFileSync(
      join(torn, "projects", "work-tree", `${SESSION}.jsonl`),
      '{"type":"assistant","message":{"usage":',
    );
    const unreadable = {
      ...subscriptionLaunch("claude", torn, SESSION),
      id: "launch-torn",
    };
    settleProviderEnd(
      unreadable,
      { code: null, signal: "SIGTERM", output: "" },
      { root },
    );
    for (const id of [missing.id, unreadable.id])
      expect(passUsageOf(id, root)).toMatchObject({
        usage: "unavailable",
        inputTokens: null,
        cacheWriteTokens: null,
        cacheReadTokens: null,
        outputTokens: null,
        subagentTokens: null,
        billing: "subscription",
      });
    expect(passUsageOf(unreadable.id, root)?.outcome).toBe("signalled");
  });
});

describe("usage that cannot be read whole", () => {
  it("is unavailable when a Codex pass's rollout is missing", () => {
    const root = temp("pass-usage-state-");
    const record = subscriptionLaunch(
      "codex",
      temp("pass-usage-codex-none-"),
      null,
    );
    settleProviderEnd(
      record,
      { code: 0, head: `session id: ${CODEX_SESSION}\n` },
      { root },
    );
    expect(passUsageOf(record.id, root)).toMatchObject({
      harness: "codex",
      usage: "unavailable",
      inputTokens: null,
      outputTokens: null,
    });
  });

  it("is unavailable when a session's subagents cannot all be listed, never counted from some of them", () => {
    const configDir = temp("pass-usage-claude-many-");
    claudeTranscripts(configDir, []);
    const dir = join(configDir, "projects", "work-tree", SESSION, "subagents");
    for (let i = 0; i <= 1000; i++)
      writeFileSync(join(dir, `agent-${i}.meta.json`), "{}");
    const root = temp("pass-usage-state-");
    const record = subscriptionLaunch("claude", configDir, SESSION);
    settleProviderEnd(record, { code: 0, output: "" }, { root });
    expect(passUsageOf(record.id, root)).toMatchObject({
      usage: "unavailable",
      inputTokens: null,
      subagentTokens: null,
    });
  });
});

describe("a provider pass's usage", () => {
  it("records an OpenCode pass's tokens by kind beside its cost", () => {
    const { account, record } = providerLaunch();
    const root = temp("pass-usage-state-");
    settleProviderEnd(
      record,
      {
        code: 0,
        output: "",
        usage: {
          inputTokens: 105,
          outputTokens: 25,
          model: null,
          costUsd: 1.25,
          tokens: { input: 100, cacheWrite: 0, cacheRead: 5, output: 25 },
        },
      },
      { readMachine: machine(account), root },
    );
    expect(passUsageOf(record.id, root)).toMatchObject({
      accountKind: "provider",
      harness: "opencode",
      usage: "complete",
      inputTokens: 100,
      cacheWriteTokens: 0,
      cacheReadTokens: 5,
      outputTokens: 25,
      billing: "pay-per-token",
      costMicros: 1_250_000,
    });
  });
});

describe("an unfinished provider pass's usage", () => {
  it("keeps an unfinished OpenCode pass's usage as partial and its cost unknown", () => {
    const { account, record } = providerLaunch();
    const root = temp("pass-usage-state-");
    settleProviderEnd(
      record,
      {
        code: 1,
        output: "",
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          model: null,
          costUsd: 0.5,
          tokens: { input: 10, cacheWrite: 0, cacheRead: 0, output: 2 },
        },
      },
      { readMachine: machine(account), root },
    );
    expect(passUsageOf(record.id, root)).toMatchObject({
      usage: "partial",
      inputTokens: 10,
      costMicros: null,
      outcome: "failed",
    });
  });
});

describe("settling a provider launch again", () => {
  it("is recorded once when the same launch is settled again: one usage row, one ledger request", () => {
    const { account, record } = providerLaunch();
    const root = temp("pass-usage-state-");
    const ran = {
      code: 0,
      output: "",
      usage: {
        inputTokens: 105,
        outputTokens: 25,
        model: null,
        costUsd: 1.25,
        tokens: { input: 100, cacheWrite: 0, cacheRead: 5, output: 25 },
      },
    };
    settleProviderEnd(record, ran, { readMachine: machine(account), root });
    settleProviderEnd(record, ran, { readMachine: machine(account), root });
    expect(usageRows(root)).toBe(1);
    const rows = ledgerReport({}).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requests: 1, cost: 1_250_000 });
  });
});

describe("a request two subagent transcripts hold", () => {
  it("is counted once, in the whole and in the roles' shares", () => {
    const configDir = temp("pass-usage-claude-shared-");
    const usage = {
      input_tokens: 3,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 4,
    };
    claudeTranscripts(configDir, [
      { id: "d1", role: "reviewer", usage },
      { id: "d2", role: "explorer", usage },
    ]);
    // The second subagent's transcript repeats the first one's request.
    const dir = join(configDir, "projects", "work-tree", SESSION, "subagents");
    copyFileSync(join(dir, "agent-d1.jsonl"), join(dir, "agent-d2.jsonl"));
    const root = temp("pass-usage-state-");
    const record = subscriptionLaunch("claude", configDir, SESSION);
    settleProviderEnd(record, { code: 0, output: "" }, { root });
    const row = passUsageOf(record.id, root);
    expect(row?.subagentTokens).toBe(7);
    expect(Object.values(row?.subagentRoles ?? {})).toEqual([7]);
    expect(row?.inputTokens).toBe(250_000 + 3);
  });
});

describe("settling a launch whose ledger write was lost", () => {
  it("adds the pass to the ledger though its usage row is already there", () => {
    const { account, record } = providerLaunch();
    const root = temp("pass-usage-state-");
    recordPassUsage(
      passUsageRow({
        record,
        ran: { code: 0 },
        usage: null,
        subagents: null,
        billing: "pay-per-token",
        costMicros: null,
        nowMs: currentMs(),
      }),
      root,
    );
    settleProviderEnd(
      record,
      { code: 0, output: "" },
      { readMachine: machine(account), root },
    );
    expect(ledgerReport({}).rows).toMatchObject([{ requests: 1 }]);
  });
});

describe("a pass-usage row", () => {
  it("is settled once for a subscription launch too, and goes with its launch's record", () => {
    const configDir = temp("pass-usage-claude-");
    claudeTranscripts(configDir, []);
    const root = temp("pass-usage-state-");
    const record = subscriptionLaunch("claude", configDir, SESSION);
    settleProviderEnd(record, { code: 0, output: "" }, { root });
    settleProviderEnd(record, { code: 1, output: "" }, { root });
    expect(usageRows(root)).toBe(1);
    expect(passUsageOf(record.id, root)?.outcome).toBe("succeeded");
    removeRecord(record.id, root);
    expect(usageRows(root)).toBe(0);
  });

  it("keeps a subagent role named like an object's own property as any other role", () => {
    const configDir = temp("pass-usage-claude-role-");
    claudeTranscripts(configDir, [
      {
        id: "c1",
        role: "__proto__",
        usage: {
          input_tokens: 3,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 4,
        },
      },
    ]);
    const root = temp("pass-usage-state-");
    const record = subscriptionLaunch("claude", configDir, SESSION);
    settleProviderEnd(record, { code: 0, output: "" }, { root });
    expect(passUsageOf(record.id, root)?.subagentTokens).toBe(7);
    const roles = passUsageOf(record.id, root)?.subagentRoles ?? {};
    expect(Object.entries(roles)).toEqual([["__proto__", 7]]);
  });

  it("classes how a pass ended", () => {
    expect(passOutcome({ code: 0 })).toBe("succeeded");
    expect(passOutcome({ code: 2, signal: null })).toBe("failed");
    expect(passOutcome({ code: null, signal: "SIGKILL" })).toBe("signalled");
    expect(passOutcome({ code: null, timedOut: true })).toBe("timed-out");
    expect(passOutcome({ code: 0, interrupted: true })).toBe("interrupted");
  });

  it("classes a pass the wrapper stopped at its deadline as timed out, though stopping it also marks it interrupted", () => {
    // The deadline's stop runs through the same path as a forwarded signal, so a pass stopped at its deadline carries both marks.
    expect(
      passOutcome({
        code: 143,
        signal: null,
        interrupted: true,
        timedOut: true,
      }),
    ).toBe("timed-out");
  });
});
