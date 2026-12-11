/**
 * Shared accounts stay held, and their notices stay suppressed, when usage
 * telemetry or outside-consumer reports are incomplete or unreadable; and a
 * quota incident is one urgent notice.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCodexQuotaWindows } from "../../shared/agent-harness/codex-quota-windows.ts";
import {
  sessionMeta,
  writeCodexLogin,
} from "../../shared/__tests__/codex-login-fixtures.ts";
import { parseMs } from "../../shared/time.ts";
import { evaluateReserve } from "../lib/account-reserve.ts";
import { isLasting, isUrgent } from "../lib/actions/notify-channel-faults.ts";
import type { Cause } from "../lib/actions/notify.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import {
  outsideQuotaWall,
  writeOutsideQuotaReport,
} from "../lib/outside-quota.ts";
import {
  sharedAccountQuotaActions,
  sharedAccountQuotaNeeds,
  standingSharedAccountQuotaKeys,
} from "../lib/shared-account-needs.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";

const NOW_ISO = "2026-12-08T13:27:00.000Z";
const NOW_MS = parseMs(NOW_ISO);
const RESET_ISO = "2026-12-10T07:27:00.000Z";
const BACKOFF_MS = 3_600_000;
/** Mode bits do not stop root, and Windows has none to take away. */
const canDenyReads = process.platform !== "win32" && process.getuid?.() !== 0;

const roots: string[] = [];
const locked: string[] = [];
afterEach(() => {
  for (const path of locked.splice(0)) chmodSync(path, 0o700);
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "shared-fail-closed-"));
  roots.push(dir);
  return dir;
}

function deny(path: string): void {
  chmodSync(path, 0o000);
  locked.push(path);
}

function account(
  configDir: string,
  overrides: Partial<MachineAccount> = {},
): MachineAccount {
  return {
    name: "codex-shared",
    vendor: "codex",
    configDir,
    identity: "shared@example.com",
    maxPerAccount: 2,
    outsideConsumers: ["review-service"],
    reserve: { weekly: 20 },
    ...overrides,
  };
}

function record(timestamp: string, usedPercent: number, minutes = 10080) {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        limit_id: "codex",
        primary: {
          used_percent: usedPercent,
          window_minutes: minutes,
          resets_at: parseMs(RESET_ISO) / 1000,
        },
        secondary: null,
      },
    },
  });
}

function rollout(
  configDir: string,
  name: string,
  body: string,
  mtimeIso: string,
): string {
  writeCodexLogin(configDir);
  const dir = join(configDir, "sessions", "2026", "12", "08");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, `${JSON.stringify(sessionMeta())}\n${body}\n`);
  const seconds = parseMs(mtimeIso) / 1000;
  utimesSync(file, seconds, seconds);
  return file;
}

function report(
  root: string,
  shared: MachineAccount,
  consumer: string,
  resetAt: string | null,
  reportedAt = NOW_ISO,
): void {
  writeOutsideQuotaReport(
    {
      account: shared.name,
      vendor: shared.vendor,
      configDir: shared.configDir,
      consumer,
      window: "weekly",
      resetAt,
      reportedAt,
      reason: "usage limit exceeded",
    },
    root,
  );
}

describe("incomplete Codex telemetry", () => {
  it("holds a shared account whose reading lacks a reserved window", () => {
    const home = temp();
    rollout(home, "a.jsonl", record(NOW_ISO, 10, 300), NOW_ISO);
    const reading = readCodexQuotaWindows(home);
    const evaluated = evaluateReserve(
      account(home),
      reading,
      NOW_MS,
      BACKOFF_MS,
    );
    expect(evaluated.unreadHold).toContain("no weekly window");
    expect(evaluated.wall?.refusal).toBe("reserve");
  });

  it("holds a reserved account with no outside consumers on an unread reading", () => {
    const home = temp();
    const { outsideConsumers: _, ...reserved } = account(home);
    const evaluated = evaluateReserve(
      reserved,
      { ok: false, reason: "no creating login could be matched" },
      NOW_MS,
      BACKOFF_MS,
    );
    expect(evaluated.unreadHold).toContain(
      "no creating login could be matched",
    );
    expect(evaluated.wall?.refusal).toBe("reserve");
  });

  it.skipIf(!canDenyReads)(
    "does not answer with an older reading when a newer rollout is unreadable",
    () => {
      const home = temp();
      rollout(
        home,
        "old.jsonl",
        record("2026-12-08T12:00:00.000Z", 10),
        "2026-12-08T12:00:00.000Z",
      );
      deny(rollout(home, "new.jsonl", record(NOW_ISO, 99), NOW_ISO));
      const reading = readCodexQuotaWindows(home);
      expect(reading.ok).toBe(false);
      if (!reading.ok) expect(reading.reason).toContain("could not be read");
    },
  );

  it("reports the file cap when an unexamined rollout could be newer than the best", () => {
    const home = temp();
    rollout(
      home,
      "best.jsonl",
      record("2026-12-08T12:00:00.000Z", 10),
      "2026-12-08T13:26:00.000Z",
    );
    for (let i = 0; i < 64; i++)
      rollout(home, `quiet-${i}.jsonl`, "{}", "2026-12-08T13:00:00.000Z");
    const reading = readCodexQuotaWindows(home);
    expect(reading.ok).toBe(false);
    if (!reading.ok) expect(reading.reason).toContain("64 newest");
  });

  it("reads the newest record of a long-lived sessions tree", () => {
    const home = temp();
    for (let i = 0; i < 5100; i++)
      rollout(home, `old-${i}.jsonl`, "{}", "2026-11-01T00:00:00.000Z");
    rollout(home, "new.jsonl", record(NOW_ISO, 30), NOW_ISO);
    const reading = readCodexQuotaWindows(home);
    expect(reading.ok).toBe(true);
  });
});

describe("unreadable outside-consumer reports", () => {
  it.skipIf(!canDenyReads)("holds a shared account only", () => {
    const root = temp();
    const shared = account(join(root, "home"));
    report(root, shared, "review-service", RESET_ISO);
    deny(join(root, "outside-quota", shared.name));
    const wall = outsideQuotaWall(shared, NOW_MS, BACKOFF_MS, root);
    expect(wall?.source).toContain("unread");
    const { outsideConsumers: _, ...unshared } = shared;
    expect(outsideQuotaWall(unshared, NOW_MS, BACKOFF_MS, root)).toBeNull();
  });
});

describe("outside-consumer report paths that hold no valid report", () => {
  const invalid = [
    "{not json",
    "[]",
    JSON.stringify({ account: "codex-shared", reportedAt: NOW_ISO }),
  ];

  it.each(invalid)("holds a shared account on the report %s", (body) => {
    const root = temp();
    const shared = account(join(root, "home"));
    const dir = join(root, "outside-quota", shared.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bad.json"), body);
    const wall = outsideQuotaWall(shared, NOW_MS, BACKOFF_MS, root);
    expect(wall?.source).toContain("not a valid");
    const { outsideConsumers: _, ...unshared } = shared;
    expect(outsideQuotaWall(unshared, NOW_MS, BACKOFF_MS, root)).toBeNull();
  });

  it.each(["outside-quota", "outside-quota/codex-shared"])(
    "holds a shared account when %s is a file",
    (path) => {
      const root = temp();
      const shared = account(join(root, "home"));
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), "");
      const wall = outsideQuotaWall(shared, NOW_MS, BACKOFF_MS, root);
      expect(wall?.source).toContain("unread");
    },
  );

  it("ignores a file beside the report directories", () => {
    const root = temp();
    mkdirSync(join(root, "outside-quota"));
    writeFileSync(join(root, "outside-quota", "notes"), "");
    const shared = account(join(root, "home"));
    expect(outsideQuotaWall(shared, NOW_MS, BACKOFF_MS, root)).toBeNull();
  });
});

describe("one quota incident, one notice", () => {
  it("joins a breach and the reports of the same reset", () => {
    const root = temp();
    const home = join(root, "home");
    rollout(home, "a.jsonl", record(NOW_ISO, 90), NOW_ISO);
    const shared = account(home);
    report(root, shared, "review-service", RESET_ISO);
    report(root, shared, "batch-service", RESET_ISO);
    const needs = sharedAccountQuotaNeeds([shared], NOW_MS, BACKOFF_MS, root);
    expect(needs).toHaveLength(1);
    expect(needs[0]?.reason).toContain("reached its weekly reserve");
    expect(needs[0]?.reason).toContain("review-service reported");
    expect(needs[0]?.reason).toContain("batch-service reported");
  });

  it("keeps one key across repeated reports that give no reset", () => {
    const root = temp();
    const { reserve: _, ...shared } = account(join(root, "home"));
    report(root, shared, "review-service", null);
    const first = standingSharedAccountQuotaKeys(
      [shared],
      NOW_MS,
      BACKOFF_MS,
      root,
    );
    report(root, shared, "batch-service", null, "2026-12-08T13:30:00.000Z");
    expect(
      standingSharedAccountQuotaKeys([shared], NOW_MS, BACKOFF_MS, root),
    ).toEqual(first);
  });

  it("keeps a told key standing while the telemetry is unread", () => {
    const root = temp();
    const shared = account(join(root, "no-sessions"));
    const key = `host shared-account-quota ${shared.name} resets ${RESET_ISO}`;
    stateDb(root)
      .query(
        "INSERT INTO notices (channel, key, repo, target, workspace, at, sent_at, lasting) VALUES ('alerts', ?, 'o/r', 't', 'w', ?, ?, 1)",
      )
      .run(`alerts:${key}`, NOW_ISO, NOW_ISO);
    expect(
      standingSharedAccountQuotaKeys([shared], NOW_MS, BACKOFF_MS, root),
    ).toEqual([key]);
  });

  it("is urgent and sent once for its key", () => {
    const root = temp();
    const home = join(root, "home");
    rollout(home, "a.jsonl", record(NOW_ISO, 90), NOW_ISO);
    const [action] = sharedAccountQuotaActions(
      [account(home)],
      NOW_MS,
      BACKOFF_MS,
      root,
    );
    expect(isUrgent(action as Cause)).toBe(true);
    expect(isLasting(action as Cause)).toBe(true);
  });
});
