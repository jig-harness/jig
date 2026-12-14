/**
 * Shared accounts with outside consumers and per-window quota reserves:
 * - Codex rollout telemetry read per account's configured `config_dir` (`CODEX_HOME`)
 * - Admission stops at `100% - reserve`, resumes after reset, and holds unreadable shared accounts
 * - Urgent, notified need (`shared-account-quota`) per account and window, clearing after reset
 * - Outside-consumer quota-failure reports (`jig send account@host#<name> quota-failure` and state files)
 * - `jig dispatch line --json` reporting `usage`, `reserve`, and `outsideConsumers`
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  sessionMeta,
  writeCodexLogin,
} from "../../shared/__tests__/codex-login-fixtures.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { sendWorld } from "../../send/__tests__/send-fixtures.ts";
import { admitRearm, type LaunchKind, slotTable } from "../lib/accounts.ts";
import { applyNotices } from "../lib/actions/notify.ts";
import {
  type MachineAccount,
  readMachineConfig,
} from "../lib/machine-config.ts";
import {
  scanOutsideQuotaReports,
  writeOutsideQuotaReport,
} from "../lib/outside-quota.ts";
import {
  retireStaleSharedAccountQuotaRecords,
  sharedAccountQuotaActions,
  sharedAccountQuotaNeeds,
  standingSharedAccountQuotaKeys,
} from "../lib/shared-account-needs.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";
import { accountsOf } from "../lib/tick-line.ts";
import { writeLine } from "../lib/line-store.ts";
import { lineUsage } from "../lib/usage-windows.ts";
import { writeWall } from "../lib/walls.ts";
import type { Delivery, NotificationChannel } from "../../chat/channel.ts";
import type { Cause } from "../lib/actions/notify.ts";
import type { RepoReport } from "../lib/types.ts";

const NOW_ISO = "2026-12-08T13:27:00.000Z";
const NOW_MS = parseMs(NOW_ISO);
const WEEKLY_RESET_ISO = "2026-12-10T07:27:00.000Z";
const WEEKLY_RESET_SEC = Math.trunc(parseMs(WEEKLY_RESET_ISO) / 1000);
const SHORT_RESET_ISO = "2026-12-08T18:00:00.000Z";
const SHORT_RESET_SEC = Math.trunc(parseMs(SHORT_RESET_ISO) / 1000);
const WALL_BACKOFF_MS = 3_600_000;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function temp(prefix = "shared-reserve-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writeCodexRollout(
  configDir: string,
  fileName: string,
  lines: unknown[],
): string {
  writeCodexLogin(configDir);
  const dir = join(configDir, "sessions", "2026", "12", "08");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, fileName);
  const records = [sessionMeta(), ...lines];
  writeFileSync(file, `${records.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return file;
}

function tokenCountEvent(opts: {
  timestamp: string;
  primary: Record<string, unknown> | null;
  secondary?: Record<string, unknown> | null;
  reached?: string | null;
}): Record<string, unknown> {
  return {
    timestamp: opts.timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {},
      rate_limits: {
        limit_id: "codex",
        primary: opts.primary,
        secondary: opts.secondary ?? null,
        rate_limit_reached_type: opts.reached ?? null,
        plan_type: "pro",
      },
    },
  };
}

function codexAccount(
  configDir: string,
  overrides: Partial<MachineAccount> = {},
): MachineAccount {
  return {
    name: "codex-shared",
    vendor: "codex",
    configDir,
    identity: "shared@example.com",
    maxPerAccount: 2,
    ...overrides,
  };
}

function pass(): LaunchKind {
  return { kind: "pass", deadlineSec: 1800, codex: { on: true } };
}

describe("shared-account reserve configuration", () => {
  it("parses outside_consumers and reserve in dispatch.yaml and dispatch.local.yaml", () => {
    const dir = mkdtempSync(join(homedir(), ".jig-reserve-test-"));
    roots.push(dir);
    const codexA = join(dir, "codex-a");
    const codexB = join(dir, "codex-b");
    const baseFile = join(dir, "dispatch.yaml");
    writeFileSync(
      baseFile,
      `repositories: []
accounts:
  - name: codex-a
    vendor: codex
    config_dir: ${codexA}
    identity: a@example.com
    outside_consumers: [automated-reviewer]
    reserve:
      weekly: 20
      short: 15
  - name: codex-b
    vendor: codex
    config_dir: ${codexB}
    identity: b@example.com
`,
    );
    const base = readMachineConfig(baseFile);
    expect(base.ok).toBe(true);
    if (!base.ok || base.value === null) return;
    expect(base.value.accounts[0]?.outsideConsumers).toEqual([
      "automated-reviewer",
    ]);
    expect(base.value.accounts[0]?.reserve).toEqual({ weekly: 20, short: 15 });
    expect(base.value.accounts[1]?.outsideConsumers).toBeUndefined();
    expect(base.value.accounts[1]?.reserve).toBeUndefined();

    // Rotate the outside consumer dynamically via dispatch.local.yaml from codex-a to codex-b.
    writeFileSync(
      join(dir, "dispatch.local.yaml"),
      `accounts:
  codex-a:
    outside_consumers: null
    reserve: null
  codex-b:
    outside_consumers: [automated-reviewer]
    reserve:
      weekly: 25
`,
      { mode: 0o600 },
    );
    const rotated = readMachineConfig(baseFile);
    expect(rotated.ok).toBe(true);
    if (!rotated.ok || rotated.value === null) return;
    expect(rotated.value.localProblem).toBeUndefined();
    expect(rotated.value.accounts[0]?.outsideConsumers).toBeUndefined();
    expect(rotated.value.accounts[0]?.reserve).toBeUndefined();
    expect(rotated.value.accounts[1]?.outsideConsumers).toEqual([
      "automated-reviewer",
    ]);
    expect(rotated.value.accounts[1]?.reserve).toEqual({ weekly: 25 });
  });
});

describe("Codex rollout reserve admission", () => {
  it("admits a shared account with 20% weekly reserve at 79% and refuses at 80% naming reserve, window and reset", () => {
    const root = temp();
    const configDir = join(root, "codex-home");
    const shared = codexAccount(configDir, {
      outsideConsumers: ["review-service"],
      reserve: { weekly: 20 },
    });

    writeCodexRollout(configDir, "rollout-1.jsonl", [
      tokenCountEvent({
        timestamp: "2026-12-08T13:20:00.000Z",
        primary: {
          used_percent: 30,
          window_minutes: 299,
          resets_at: SHORT_RESET_SEC,
        },
        secondary: {
          used_percent: 79,
          window_minutes: 10079,
          resets_at: WEEKLY_RESET_SEC,
        },
      }),
    ]);

    const at79 = admitRearm(
      slotTable([shared], [], NOW_MS, root, undefined, [], WALL_BACKOFF_MS),
      null,
      pass(),
    );
    expect("admitted" in at79).toBe(true);

    writeCodexRollout(configDir, "rollout-2.jsonl", [
      tokenCountEvent({
        timestamp: "2026-12-08T13:26:00.000Z",
        primary: {
          used_percent: 80,
          window_minutes: 10080,
          resets_at: WEEKLY_RESET_SEC,
        },
        secondary: null,
      }),
    ]);

    const at80 = admitRearm(
      slotTable([shared], [], NOW_MS, root, undefined, [], WALL_BACKOFF_MS),
      null,
      pass(),
    );
    expect("waits" in at80).toBe(true);
    if ("waits" in at80) {
      expect(at80.waits).toContain("20%");
      expect(at80.waits).toContain("weekly");
      expect(at80.waits).toContain(WEEKLY_RESET_ISO);
      expect(at80.waits).toContain("review-service");
    }

    // Resumes automatically after the window resets.
    const afterResetMs = parseMs(WEEKLY_RESET_ISO) + 1000;
    const afterReset = admitRearm(
      slotTable(
        [shared],
        [],
        afterResetMs,
        root,
        undefined,
        [],
        WALL_BACKOFF_MS,
      ),
      null,
      pass(),
    );
    expect("admitted" in afterReset).toBe(true);
  });

  it("admits the same account without a reserve declaration at 80% (today's behaviour)", () => {
    const root = temp();
    const configDir = join(root, "codex-plain");
    const plain = codexAccount(configDir, { name: "codex-plain" });

    writeCodexRollout(configDir, "rollout-1.jsonl", [
      tokenCountEvent({
        timestamp: "2026-12-08T13:26:00.000Z",
        primary: {
          used_percent: 80,
          window_minutes: 10080,
          resets_at: WEEKLY_RESET_SEC,
        },
      }),
    ]);

    const decision = admitRearm(
      slotTable([plain], [], NOW_MS, root, undefined, [], WALL_BACKOFF_MS),
      null,
      pass(),
    );
    expect("admitted" in decision).toBe(true);
  });

  it("holds a shared Codex account whose usage cannot be read at its reserve and marks it unread", () => {
    const root = temp();
    const configDir = join(root, "codex-empty");
    mkdirSync(configDir, { recursive: true });
    const shared = codexAccount(configDir, {
      name: "codex-unread",
      outsideConsumers: ["review-service"],
      reserve: { weekly: 20 },
    });

    const table = slotTable(
      [shared],
      [],
      NOW_MS,
      root,
      undefined,
      [],
      WALL_BACKOFF_MS,
    );
    const decision = admitRearm(table, null, pass());
    expect("waits" in decision).toBe(true);
    if ("waits" in decision) {
      expect(decision.waits).toContain("unread");
      expect(decision.waits).toContain("reserve");
    }

    const usage = lineUsage(shared, root, NOW_MS);
    expect(usage).not.toBeNull();
    expect(usage?.readAt).toBeNull();
    expect(usage?.unread).toBeTruthy();
    expect(usage?.failure?.code).toBe("unread");
  });

  it("admits a shared Claude account up to its cap and flags it as unread", () => {
    const root = temp();
    const claudeShared: MachineAccount = {
      name: "claude-shared",
      vendor: "claude",
      configDir: join(root, "claude-home"),
      identity: "claude@example.com",
      maxPerAccount: 2,
      outsideConsumers: ["review-service"],
      reserve: { weekly: 20 },
    };

    const decision = admitRearm(
      slotTable(
        [claudeShared],
        [],
        NOW_MS,
        root,
        undefined,
        [],
        WALL_BACKOFF_MS,
      ),
      null,
      pass(),
    );
    expect("admitted" in decision).toBe(true);

    const usage = lineUsage(claudeShared, root, NOW_MS);
    expect(usage).not.toBeNull();
    expect(usage?.unread).toBeTruthy();
  });
});

describe("urgent notified shared-account-quota need", () => {
  it("raises exactly one urgent notified need per account and window, suppresses repeats, and clears after reset", async () => {
    const root = temp();
    const configDir = join(root, "codex-home");
    const shared = codexAccount(configDir, {
      outsideConsumers: ["review-service"],
      reserve: { weekly: 20 },
    });

    writeCodexRollout(configDir, "rollout-1.jsonl", [
      tokenCountEvent({
        timestamp: "2026-12-08T13:26:00.000Z",
        primary: {
          used_percent: 82,
          window_minutes: 10080,
          resets_at: WEEKLY_RESET_SEC,
        },
      }),
    ]);

    const needs = sharedAccountQuotaNeeds(
      [shared],
      NOW_MS,
      WALL_BACKOFF_MS,
      root,
    );
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({
      cause: "shared-account-quota",
      urgent: true,
      repo: "host",
    });
    expect(needs[0]?.reason).toContain("codex-shared");
    expect(needs[0]?.reason).toContain("review-service");
    expect(needs[0]?.reason).toContain("weekly");
    expect(needs[0]?.reason).toContain("82%");
    expect(needs[0]?.reason).toContain(WEEKLY_RESET_ISO);

    // Deliver notification through applyNotices: first tick sends once, second tick suppresses.
    const actions = sharedAccountQuotaActions(
      [shared],
      NOW_MS,
      WALL_BACKOFF_MS,
      root,
    );
    expect(actions).toHaveLength(1);

    const delivered: Cause[] = [];
    const channel: NotificationChannel<Cause> = {
      name: "alerts",
      unreachable: () => null,
      async deliver(causes): Promise<Delivery[]> {
        delivered.push(...causes);
        return causes.map((c) => ({
          key: c.notice.key,
          outcome: "sent",
          place: "alerts-channel",
          detail: "sent",
        }));
      },
    };
    const makeReport = (a: typeof actions): RepoReport => ({
      path: join(root, "repo"),
      slug: "example-org/example-repo",
      refused: null,
      section: null,
      followupSince: null,
      records: [{ record: "runtime", source: "test", ok: true, detail: "ok" }],
      unplaced: [],
      running: [],
      actions: [...a],
      quiet: [],
      launches: [],
      notifications: [],
      steers: [],
      releases: [],
      prOpenMoves: [],
    });
    const repoTarget = {
      path: join(root, "repo"),
      slug: "example-org/example-repo",
      defaultBranch: "main",
    };
    const applyState = {
      machine: {
        workspaceTimeoutMs: 60_000,
        runtimeTimeoutMs: 60_000,
        accounts: [shared],
        repositories: [],
      },
      root,
    } as unknown as Parameters<typeof applyNotices>[0];
    const sessions = {
      ok: true as const,
      source: "test",
      workspaces: [],
    };

    const standing = standingSharedAccountQuotaKeys(
      [shared],
      NOW_MS,
      WALL_BACKOFF_MS,
      root,
    );
    const report1 = makeReport(actions);
    await applyNotices(applyState, repoTarget, report1, sessions, {
      lingerMs: 0,
      renotifyAfterMs: 0,
      branch: null,
      orcaCard: false,
      channels: [channel],
      hostStanding: standing,
    });
    expect(report1.unplaced).toEqual([]);
    expect(report1.notifications).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    expect(report1.notifications[0]?.outcome).toBe("sent");

    // Second tick at 85% in same window: still one need, notification suppressed (not spammed).
    writeCodexRollout(configDir, "rollout-2.jsonl", [
      tokenCountEvent({
        timestamp: "2026-12-08T13:35:00.000Z",
        primary: {
          used_percent: 85,
          window_minutes: 10080,
          resets_at: WEEKLY_RESET_SEC,
        },
      }),
    ]);
    const actions2 = sharedAccountQuotaActions(
      [shared],
      NOW_MS + 600_000,
      WALL_BACKOFF_MS,
      root,
    );
    const report2 = makeReport(actions2);
    await applyNotices(applyState, repoTarget, report2, sessions, {
      lingerMs: 0,
      renotifyAfterMs: 0,
      branch: null,
      orcaCard: false,
      channels: [channel],
      hostStanding: standingSharedAccountQuotaKeys(
        [shared],
        NOW_MS + 600_000,
        WALL_BACKOFF_MS,
        root,
      ),
    });
    expect(report2.unplaced).toEqual([]);
    expect(report2.notifications).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    expect(report2.notifications[0]?.outcome).toBe("suppressed");

    // After the window resets: need clears and suppression record retires.
    const afterResetMs = parseMs(WEEKLY_RESET_ISO) + 1000;
    expect(
      sharedAccountQuotaNeeds([shared], afterResetMs, WALL_BACKOFF_MS, root),
    ).toEqual([]);
    const standingAfter = standingSharedAccountQuotaKeys(
      [shared],
      afterResetMs,
      WALL_BACKOFF_MS,
      root,
    );
    expect(standingAfter).toEqual([]);
    retireStaleSharedAccountQuotaRecords(standingAfter, root);
    const remaining = stateDb(root)
      .query("SELECT key FROM notices WHERE key LIKE '%shared-account-quota%'")
      .all();
    expect(remaining).toEqual([]);
  });

  it("raises an urgent need when an explicit usage-limit wall lands on a shared account", () => {
    const root = temp();
    const configDir = join(root, "claude-shared");
    const shared: MachineAccount = {
      name: "claude-shared",
      vendor: "claude",
      configDir,
      identity: "shared@example.com",
      maxPerAccount: 2,
      outsideConsumers: ["review-service"],
    };
    writeWall(
      {
        account: shared.name,
        vendor: shared.vendor,
        configDir: shared.configDir,
        resetAt: WEEKLY_RESET_ISO,
        source: "the drive's quota park on PR #42",
      },
      root,
    );
    const needs = sharedAccountQuotaNeeds(
      [shared],
      NOW_MS,
      WALL_BACKOFF_MS,
      root,
    );
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({
      cause: "shared-account-quota",
      urgent: true,
      repo: "host",
    });
    expect(needs[0]?.reason).toContain("review-service");
    expect(needs[0]?.reason).toContain(WEEKLY_RESET_ISO);
  });
});

describe("outside-consumer quota-failure channel", () => {
  it("walls the account until reported reset (or wall_backoff when omitted) and raises urgent need with no dispatcher pass", () => {
    const root = temp();
    const configDir = join(root, "codex-shared");
    const shared = codexAccount(configDir, {
      outsideConsumers: ["review-service"],
      reserve: { weekly: 20 },
    });
    // Rollout shows healthy 40% usage, no dispatcher pass ran on this account.
    writeCodexRollout(configDir, "rollout-1.jsonl", [
      tokenCountEvent({
        timestamp: "2026-12-08T13:20:00.000Z",
        primary: {
          used_percent: 40,
          window_minutes: 10080,
          resets_at: WEEKLY_RESET_SEC,
        },
      }),
    ]);

    // Case 1: report with explicit resetAt.
    writeOutsideQuotaReport(
      {
        account: shared.name,
        vendor: shared.vendor,
        configDir: shared.configDir,
        consumer: "review-service",
        window: "weekly",
        resetAt: WEEKLY_RESET_ISO,
        reportedAt: NOW_ISO,
        reason: "Codex returned usage limit exceeded",
      },
      root,
    );
    const tableWithReset = slotTable(
      [shared],
      [],
      NOW_MS,
      root,
      undefined,
      [],
      WALL_BACKOFF_MS,
    );
    const refused = admitRearm(tableWithReset, null, pass());
    expect("waits" in refused).toBe(true);
    if ("waits" in refused) {
      expect(refused.waits).toContain(WEEKLY_RESET_ISO);
      expect(refused.waits).toContain("review-service");
    }
    const needs = sharedAccountQuotaNeeds(
      [shared],
      NOW_MS,
      WALL_BACKOFF_MS,
      root,
    );
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({
      cause: "shared-account-quota",
      urgent: true,
    });
    expect(needs[0]?.reason).toContain("review-service");
    expect(needs[0]?.reason).toContain(WEEKLY_RESET_ISO);

    // Lifts after reported reset.
    const afterReset = parseMs(WEEKLY_RESET_ISO) + 1000;
    const admittedAfter = admitRearm(
      slotTable([shared], [], afterReset, root, undefined, [], WALL_BACKOFF_MS),
      null,
      pass(),
    );
    expect("admitted" in admittedAfter).toBe(true);
    expect(
      sharedAccountQuotaNeeds([shared], afterReset, WALL_BACKOFF_MS, root),
    ).toEqual([]);

    // Case 2: report with NO resetAt falls back to wall_backoff.
    const root2 = temp();
    const configDir2 = join(root2, "codex-shared");
    const shared2 = codexAccount(configDir2, {
      outsideConsumers: ["review-service"],
      reserve: { weekly: 20 },
    });
    writeCodexRollout(configDir2, "rollout-1.jsonl", [
      tokenCountEvent({
        timestamp: "2026-12-08T13:20:00.000Z",
        primary: {
          used_percent: 40,
          window_minutes: 10080,
          resets_at: WEEKLY_RESET_SEC,
        },
      }),
    ]);
    writeOutsideQuotaReport(
      {
        account: shared2.name,
        vendor: shared2.vendor,
        configDir: shared2.configDir,
        consumer: "review-service",
        window: null,
        resetAt: null,
        reportedAt: NOW_ISO,
        reason: "quota limit hit with no reset timestamp",
      },
      root2,
    );
    const expectedBackoffIso = isoFromMs(NOW_MS + WALL_BACKOFF_MS);
    const tableBackoff = slotTable(
      [shared2],
      [],
      NOW_MS,
      root2,
      undefined,
      [],
      WALL_BACKOFF_MS,
    );
    expect(tableBackoff[0]?.wall?.resetAt).toBe(expectedBackoffIso);
    expect("waits" in admitRearm(tableBackoff, null, pass())).toBe(true);
    const afterBackoff = admitRearm(
      slotTable(
        [shared2],
        [],
        NOW_MS + WALL_BACKOFF_MS + 1000,
        root2,
        undefined,
        [],
        WALL_BACKOFF_MS,
      ),
      null,
      pass(),
    );
    expect("admitted" in afterBackoff).toBe(true);
  });

  it("accepts outside-consumer reports through jig send account@host#<name> quota-failure", async () => {
    const w = sendWorld();
    try {
      const codexDir = join(w.home, ".codex-shared");
      mkdirSync(join(w.home, ".jig"), { recursive: true });
      writeFileSync(
        join(w.home, ".jig", "dispatch.yaml"),
        `repositories: []
accounts:
  - name: codex-shared
    vendor: codex
    config_dir: ${codexDir}
    identity: shared@example.com
    outside_consumers: [review-service]
    reserve:
      weekly: 20
`,
      );
      const dry = await w.send(
        [
          "account@host#codex-shared",
          "quota-failure",
          "--consumer",
          "review-service",
          "--window",
          "weekly",
          "--reset-at",
          WEEKLY_RESET_ISO,
          "--reason",
          "quota exhausted during review",
          "--dry-run",
        ],
        w.home,
      );
      expectSpawnExit(dry, 0);
      expect(dry.stdout).toContain("outside-quota");

      const sent = await w.send(
        [
          "account@host#codex-shared",
          "quota-failure",
          "--consumer",
          "review-service",
          "--window",
          "weekly",
          "--reset-at",
          WEEKLY_RESET_ISO,
          "--reason",
          "quota exhausted during review",
        ],
        w.home,
      );
      expectSpawnExit(sent, 0);

      const account = codexAccount(codexDir, {
        outsideConsumers: ["review-service"],
        reserve: { weekly: 20 },
      });
      const { reports } = scanOutsideQuotaReports(
        account,
        NOW_MS,
        WALL_BACKOFF_MS,
        w.state,
        false,
      );
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        account: "codex-shared",
        consumer: "review-service",
        window: "weekly",
        resetAt: WEEKLY_RESET_ISO,
      });
    } finally {
      closeStateDb(w.state);
      w.close();
    }
  });
});

describe("jig dispatch line --json output for Codex usage and reserve", () => {
  it("reports Codex usage windows and declared reserve on LineAccount and jig dispatch line --json", () => {
    const root = temp();
    const codexDir = join(root, "codex-shared");
    const shared = codexAccount(codexDir, {
      outsideConsumers: ["review-service"],
      reserve: { weekly: 20 },
    });
    writeCodexRollout(codexDir, "rollout-1.jsonl", [
      tokenCountEvent({
        timestamp: "2026-12-08T13:25:00.000Z",
        primary: {
          used_percent: 45,
          window_minutes: 300,
          resets_at: SHORT_RESET_SEC,
        },
        secondary: {
          used_percent: 72,
          window_minutes: 10080,
          resets_at: WEEKLY_RESET_SEC,
        },
      }),
    ]);

    const accounts = accountsOf(
      {
        accounts: [shared],
        wallBackoffMs: WALL_BACKOFF_MS,
      } as Parameters<typeof accountsOf>[0],
      [],
      NOW_MS,
      { on: true },
      undefined,
      [],
      root,
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.outsideConsumers).toEqual(["review-service"]);
    expect(accounts[0]?.reserve).toEqual({ weekly: 20 });
    expect(accounts[0]?.usage?.readAt).toBe("2026-12-08T13:25:00.000Z");
    expect(accounts[0]?.usage?.windows).toEqual([
      {
        name: "short",
        status: "ok",
        percent: 45,
        resetsAt: SHORT_RESET_ISO,
        durationSec: 18_000,
      },
      {
        name: "weekly",
        status: "ok",
        percent: 72,
        resetsAt: WEEKLY_RESET_ISO,
        durationSec: 604_800,
        reserve: 20,
      },
    ]);

    // Verify jig dispatch line --json returns the persisted snapshot with usage and reserve.
    const dispatchRoot = join(root, ".local", "state", "jig", "dispatch");
    writeLine(
      {
        version: 1,
        runId: "2026-12-08T13-27-00-000Z-1-aaaaaaaa",
        startedAt: NOW_ISO,
        finishedAt: NOW_ISO,
        exitStatus: 0,
        apply: true,
        applyWithheld: null,
        intervalMs: 300_000,
        longestTickMs: 10_000,
        plugin: "0.390.1",
        accounts,
        lastAccount: null,
        sessions: [],
        needs: [],
        queue: [],
        repos: [],
      },
      "{}",
      dispatchRoot,
    );
    closeStateDb(dispatchRoot);
    const jig = join(import.meta.dir, "..", "..", "jig.ts");
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", jig, "dispatch", "line", "--json"],
      {
        env: { ...process.env, HOME: root },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(result, 0);
    const parsed = JSON.parse(result.stdout.toString());
    expect(parsed.ok).toBe(true);
    expect(parsed.value.line.accounts[0].reserve).toEqual({ weekly: 20 });
    expect(parsed.value.line.accounts[0].usage.windows).toHaveLength(2);
  });
});
