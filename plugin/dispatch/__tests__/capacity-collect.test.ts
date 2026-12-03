/**
 * `jig dispatch capacity` and its exported collector over fixture state: a
 * state database with launch records and a startup row, tick receipts with
 * account weights, a machine file, Claude Code and Codex session files, an
 * account whose harness keeps no session files, and review-usage exports.
 * The report is a valid `capacity-snapshot/v1` object, joins every export
 * given, refuses a path that is not one, and carries no credential or
 * prompt text from a transcript.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { validateSnapshot } from "../../shared/capacity/validate.ts";
import { isoFromMs } from "../../shared/time.ts";
import { dump } from "../../shared/vendor/js-yaml.mjs";
import { renderSimulator } from "../../skills/capacity/scripts/lib/render.ts";
import { loadCatalog } from "../../skills/capacity/scripts/lib/catalog.ts";
import { capacityMain } from "../capacity-command.ts";
import { collectCapacity } from "../lib/capacity-collect.ts";
import { forEachLine } from "../lib/capacity-sessions.ts";
import type { UnreadItem } from "../lib/capacity-unread.ts";
import { type LaunchRecord, writeRecord } from "../lib/launches.ts";
import { readMachineConfig } from "../lib/machine-config.ts";
import { REVIEW_USAGE_DDL } from "../lib/review-usage-db.ts";
import { stateDb } from "../lib/state.ts";
import { newRunId, type TickReceipt, writeReceipt } from "../receipts.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const S_PICKUP = "aaaaaaaa-1111-4111-8111-111111111111";
const S_ROUND = "bbbbbbbb-2222-4222-8222-222222222222";
const S_MINE = "cccccccc-3333-4333-8333-333333333333";
const S_CODEX = "dddddddd-4444-4444-8444-444444444444";
/** What a transcript holds that must never reach a report. */
const SECRET = "sk-ant-api03-FIXTURESECRETVALUE0123456789";
const PROMPT = "please refactor the billing module for ACME";

interface World {
  home: string;
  root: string;
  claude: string;
  codex: string;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function write(path: string, lines: unknown[], mtimeMs = NOW - HOUR): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

function assistant(
  id: string,
  ms: number,
  model: string,
  usage: Record<string, unknown>,
) {
  return {
    type: "assistant",
    timestamp: isoFromMs(ms),
    message: {
      id,
      model,
      usage,
      content: [{ type: "text", text: `${PROMPT} ${SECRET}` }],
    },
  };
}

function record(
  w: World,
  fields: Partial<LaunchRecord> & Pick<LaunchRecord, "id">,
): void {
  writeRecord(
    {
      version: 1,
      token: "token",
      action: "pickup",
      repo: "example/web",
      repoPath: "/home/me/web",
      pr: null,
      item: "#1",
      account: "claude-a",
      vendor: "claude",
      configDir: w.claude,
      wallBackoffMs: HOUR,
      replaces: null,
      facts: "",
      createdAt: isoFromMs(NOW - 5 * HOUR),
      workspace: null,
      attempts: [],
      agentId: null,
      model: null,
      effort: null,
      released: false,
      command: null,
      marker: null,
      ...fields,
    } as LaunchRecord,
    w.root,
  );
}

function receipt(
  w: World,
  at: number,
  weights: NonNullable<TickReceipt["accountWeights"]>,
): void {
  writeReceipt(
    {
      version: 1,
      runId: newRunId(Temporal.Instant.fromEpochMilliseconds(at)),
      startedAt: isoFromMs(at),
      finishedAt: isoFromMs(at + 1_000),
      completed: true,
      apply: true,
      exitStatus: 0,
      repos: [],
      accountWeights: weights,
    },
    w.root,
  );
}

/** The usage windows the dispatcher keeps for a provider account's identity. */
function writeUsageReading(
  w: World,
  identity: string,
  readAt: string,
  windows: Record<string, unknown>,
): void {
  const hash = createHash("sha256").update(identity).digest("hex");
  mkdirSync(join(w.root, "usage-windows"), { recursive: true });
  writeFileSync(
    join(w.root, "usage-windows", `${hash.slice(0, 16)}.json`),
    JSON.stringify({
      account: "go",
      identity,
      askedAt: readAt,
      readAt,
      windows,
      failure: null,
    }),
  );
}

/** A host with two Claude Code accounts' worth of work on one, a Codex account and an OpenCode account. */
function world(): World {
  const home = mkdtempSync(join(tmpdir(), "capacity-"));
  roots.push(home);
  const w: World = {
    home,
    root: join(home, ".local", "state", "jig", "dispatch"),
    claude: join(home, "claude-a"),
    codex: join(home, "codex-b"),
  };
  mkdirSync(join(home, ".jig"), { recursive: true });
  writeFileSync(
    join(home, ".jig", "dispatch.yaml"),
    dump({
      repositories: [{ path: join(home, "web"), stages: ["rearm"] }],
      accounts: [
        {
          name: "claude-a",
          vendor: "claude",
          config_dir: w.claude,
          identity: "a@example.com",
        },
        {
          name: "codex-b",
          vendor: "codex",
          config_dir: w.codex,
          identity: "b-account",
        },
      ],
    }),
  );
  const project = join(w.claude, "projects", "-home-me-web");
  write(join(project, `${S_PICKUP}.jsonl`), [
    {
      type: "user",
      timestamp: isoFromMs(NOW - 5 * HOUR),
      message: { content: `${PROMPT} ${SECRET}` },
    },
    assistant("m1", NOW - 5 * HOUR, "claude-opus-5-5", {
      input_tokens: 100,
      cache_creation_input_tokens: 1_000,
      cache_read_input_tokens: 9_000,
      output_tokens: 300,
      output_tokens_details: { thinking_tokens: 100 },
    }),
  ]);
  write(join(project, S_PICKUP, "subagents", "agent-1.jsonl"), [
    assistant("m2", NOW - 4 * HOUR, "claude-haiku-5-5", {
      input_tokens: 10,
      output_tokens: 5,
    }),
  ]);
  write(join(project, `${S_ROUND}.jsonl`), [
    assistant("m3", NOW - 3 * HOUR, "claude-opus-5-5", {
      input_tokens: 20,
      cache_read_input_tokens: 80,
      output_tokens: 10,
    }),
  ]);
  write(join(project, `${S_MINE}.jsonl`), [
    assistant("m4", NOW - 2 * HOUR, 'x" onerror=alert(1) <b>', {
      input_tokens: 7,
      output_tokens: 1,
    }),
  ]);
  write(
    join(
      w.codex,
      "sessions",
      "2026",
      "11",
      "30",
      `rollout-2026-11-30T08-00-00-${S_CODEX}.jsonl`,
    ),
    [
      {
        type: "session_meta",
        timestamp: isoFromMs(NOW - 4 * HOUR),
        payload: { base_instructions: SECRET },
      },
      {
        type: "turn_context",
        timestamp: isoFromMs(NOW - 4 * HOUR),
        payload: { model: "gpt-6.2-sol" },
      },
      {
        type: "response_item",
        timestamp: isoFromMs(NOW - 4 * HOUR),
        payload: { content: PROMPT },
      },
      {
        type: "event_msg",
        timestamp: isoFromMs(NOW - 4 * HOUR),
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 5_000,
              cached_input_tokens: 4_000,
              output_tokens: 200,
              reasoning_output_tokens: 50,
            },
          },
          rate_limits: {
            primary: {
              used_percent: 42,
              window_minutes: 10_080,
              resets_at: 1_796_000_000,
            },
            plan_type: "pro",
          },
        },
      },
    ],
  );
  record(w, {
    id: "pickup-1",
    sessionId: S_PICKUP,
    endedAt: isoFromMs(NOW - 3 * HOUR),
  });
  record(w, {
    id: "rearm-1",
    action: "rearm",
    pr: 4,
    item: null,
    createdAt: isoFromMs(NOW - 4 * HOUR),
    endedAt: isoFromMs(NOW - 2 * HOUR),
  });
  stateDb(w.root)
    .query("UPDATE launches SET sessions = ? WHERE id = ?")
    .run(
      JSON.stringify([
        { round: 1, session: S_ROUND, at: isoFromMs(NOW - 3 * HOUR) },
      ]),
      "rearm-1",
    );
  record(w, {
    id: "followup-1",
    action: "followup",
    pr: 4,
    item: null,
    account: "codex-b",
    vendor: "codex",
    configDir: w.codex,
    createdAt: isoFromMs(NOW - 4 * HOUR),
    endedAt: isoFromMs(NOW - 3 * HOUR),
  });
  stateDb(w.root)
    .query("UPDATE launches SET exit = ? WHERE id = ?")
    .run(
      JSON.stringify({
        at: isoFromMs(NOW - 3 * HOUR),
        code: 0,
        signal: null,
        session: S_CODEX,
      }),
      "followup-1",
    );
  stateDb(w.root)
    .query(
      "INSERT INTO account_startup (vendor, config_dir, problem, since, death_history) VALUES (?, ?, ?, ?, ?)",
    )
    .run(
      "codex",
      w.codex,
      "breaker",
      isoFromMs(NOW - HOUR),
      JSON.stringify([{ at: isoFromMs(NOW - 2 * HOUR), kind: "quick" }]),
    );
  receipt(w, NOW - 6 * HOUR, [
    {
      account: "claude-a",
      configured: 100,
      effective: 0,
      reason: "at safety ceiling; default 100",
    },
    {
      account: "codex-b",
      configured: 0,
      effective: 0,
      reason: "accounts.codex-b",
    },
  ]);
  receipt(w, NOW - 5 * HOUR, [
    {
      account: "claude-a",
      configured: 100,
      effective: 100,
      reason: "default 100",
    },
    {
      account: "codex-b",
      configured: 50,
      effective: 0,
      reason: "walled until 2026-11-30T20:00:00.000Z; x",
    },
  ]);
  return w;
}

function machineOf(w: World) {
  const read = readMachineConfig(join(w.home, ".jig", "dispatch.yaml"));
  if (!read.ok) throw new Error(read.failure.reason);
  return read.value;
}

function reviewDb(
  path: string,
  rows: unknown[][],
  meta: [string, string][] = [
    ["schema", "jig-review-usage"],
    ["version", "1"],
  ],
): string {
  const db = new Database(path, { create: true });
  db.exec(REVIEW_USAGE_DDL);
  for (const [key, value] of meta)
    db.query(
      "INSERT INTO jig_review_usage_meta (key, value) VALUES (?, ?)",
    ).run(key, value);
  for (const row of rows)
    db.query(
      "INSERT INTO jig_review_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(...(row as never[]));
  db.close();
  return path;
}

const collect = (
  w: World,
  reviewDatabases: string[] = [],
  onUnread?: (item: UnreadItem) => void,
) =>
  collectCapacity({
    days: 1,
    root: w.root,
    machine: machineOf(w),
    nowMs: NOW,
    reviewDatabases,
    ...(onUnread === undefined ? {} : { onUnread }),
  });

const CHILD = "eeeeeeee-5555-4555-8555-555555555555";

describe("the capacity collector", () => {
  it("reads the state, receipts, machine file and session files into a valid report", () => {
    const w = world();
    const read = collect(w);
    if (!read.ok) throw new Error(read.failure.reason);
    const report = read.value;
    expect(validateSnapshot(report).ok).toBe(true);
    const [claude, codex] = report.accounts;
    expect(claude).toMatchObject({
      name: "claude-a",
      harness: "claude",
      launches: 2,
      // Two hours each, over one day.
      agentHoursPerDay: 4,
      ticks: 2,
      safetyCeilingPct: 50,
      wallHitPct: 0,
      manualZeroPct: 0,
      startup: null,
      telemetryGap: null,
    });
    expect(codex).toMatchObject({
      launches: 1,
      agentHoursPerDay: 1,
      safetyCeilingPct: 0,
      wallHitPct: 50,
      manualZeroPct: 50,
      startup: {
        problem: "breaker",
        since: isoFromMs(NOW - HOUR),
        quickDeaths: 1,
      },
    });
    expect(codex?.quota.reading).toMatchObject({
      plan: "pro",
      windows: [{ name: "primary", usedPercent: 42, windowMinutes: 10_080 }],
    });
    const stage = (name: string) => report.stages.find((s) => s.stage === name);
    expect(stage("pickup")?.tokens).toEqual({
      uncached: 110,
      cacheWrite: 1_000,
      cacheRead: 9_000,
      output: 205,
      reasoning: 100,
    });
    expect(stage("pickup")?.models.map((m) => m.model)).toEqual([
      "claude-opus-5-5",
      "claude-haiku-5-5",
    ]);
    expect(stage("rearm")?.tokens).toEqual({
      uncached: 20,
      cacheWrite: 0,
      cacheRead: 80,
      output: 10,
      reasoning: 0,
    });
    expect(stage("followup")?.tokens).toEqual({
      uncached: 1_000,
      cacheWrite: 0,
      cacheRead: 4_000,
      output: 150,
      reasoning: 50,
    });
    expect(stage("interactive")?.models.map((m) => m.model)).toEqual([
      "unrecognised",
    ]);
    expect(report.coupling).toMatchObject({
      pickups: 1,
      rearmPerPickup: 1,
      followupPerPickup: 1,
      reviewPerPickup: null,
    });
    expect(report.findings.map((f) => [f.kind, f.subject])).toContainEqual([
      "frontier-on-mechanical-stage",
      "followup",
    ]);
  });

  it("counts an account whose harness keeps no session files without its tokens, and says why", () => {
    const w = world();
    const machine = machineOf(w);
    if (machine === null) throw new Error("no machine file");
    const opencode = {
      ...machine.accounts[0],
      name: "opencode-c",
      vendor: "opencode",
      configDir: join(w.home, "oc"),
    };
    const read = collectCapacity({
      days: 1,
      root: w.root,
      nowMs: NOW,
      machine: {
        ...machine,
        accounts: [
          ...machine.accounts,
          opencode as (typeof machine.accounts)[number],
        ],
      },
    });
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.accounts[2]).toMatchObject({
      name: "opencode-c",
      harness: "opencode",
      telemetryGap: "not-supplied",
      launches: 0,
    });
  });

  it("carries the usage windows the dispatcher kept for a provider account, and no weekly estimate without its sessions", () => {
    const w = world();
    const machine = machineOf(w);
    if (machine === null) throw new Error("no machine file");
    const identity = "provider:opencode-go:fingerprint";
    const go = {
      ...machine.accounts[0],
      name: "go",
      vendor: "opencode",
      identity,
      configDir: join(w.home, "go"),
      provider: { provider: "opencode-go" },
    } as unknown as (typeof machine.accounts)[number];
    const window = (percent: number, hours: number) => ({
      status: "ok",
      percent,
      resetsAt: isoFromMs(NOW + hours * HOUR),
    });
    writeUsageReading(w, identity, isoFromMs(NOW - HOUR), {
      rolling: window(20, 3),
      weekly: window(30, 150),
      monthly: window(40, 400),
    });
    const read = collectCapacity({
      days: 14,
      root: w.root,
      nowMs: NOW,
      machine: { ...machine, accounts: [...machine.accounts, go] },
    });
    if (!read.ok) throw new Error(read.failure.reason);
    const quota = read.value.accounts[2]?.quota;
    expect(quota?.reading?.observedAt).toBe(isoFromMs(NOW - HOUR));
    expect(
      quota?.reading?.windows.map((x) => [
        x.name,
        x.usedPercent,
        x.windowMinutes,
      ]),
    ).toEqual([
      ["rolling", 20, 300],
      ["weekly", 30, 10_080],
      ["monthly", 40, null],
    ]);
    expect(quota?.spentInWindow).toBeNull();
    expect(quota?.spendGap).toBe("no-sessions");
  });

  it("takes no kept usage window that has reset, predates the report or has no readable time", () => {
    const w = world();
    const machine = machineOf(w);
    if (machine === null) throw new Error("no machine file");
    const identity = "provider:opencode-go:fingerprint";
    const go = {
      ...machine.accounts[0],
      name: "go",
      vendor: "opencode",
      identity,
      configDir: join(w.home, "go"),
      provider: { provider: "opencode-go" },
    } as unknown as (typeof machine.accounts)[number];
    const reading = (readAt: string, resets: number[]) => {
      const [rolling, weekly, monthly] = resets.map((hours) => ({
        status: "ok",
        percent: 100,
        resetsAt: isoFromMs(NOW + hours * HOUR),
      }));
      writeUsageReading(w, identity, readAt, { rolling, weekly, monthly });
      const read = collectCapacity({
        days: 14,
        root: w.root,
        nowMs: NOW,
        machine: { ...machine, accounts: [...machine.accounts, go] },
      });
      if (!read.ok) throw new Error(read.failure.reason);
      return read.value.accounts[2]?.quota.reading ?? null;
    };
    expect(reading("garbage", [3, 50, 400])).toBeNull();
    expect(reading("", [3, 50, 400])).toBeNull();
    expect(reading(isoFromMs(NOW - 20 * DAY), [3, 50, 400])).toBeNull();
    expect(reading(isoFromMs(NOW - HOUR), [-3, -2, -1])).toBeNull();
    expect(
      reading(isoFromMs(NOW - HOUR), [-3, 50, 400])?.windows.map((x) => x.name),
    ).toEqual(["weekly", "monthly"]);
  });

  it("joins every review-usage export given as the ai-review stage, a review counted once", () => {
    const w = world();
    const first = reviewDb(
      join(w.home, "first.db"),
      [
        [
          "r1",
          isoFromMs(NOW - HOUR),
          "base",
          "claude-sonnet-5-5",
          10,
          0,
          90,
          5,
          0,
        ],
        ["r1", isoFromMs(NOW - HOUR), "base", "gpt-5.6-terra", 10, 0, 0, 5, 2],
        [
          "r2",
          isoFromMs(NOW - HOUR),
          "high_risk",
          "claude-opus-5-5",
          1,
          1,
          1,
          1,
          1,
        ],
        // Outside the window.
        [
          "r0",
          isoFromMs(NOW - 2 * DAY),
          "base",
          "claude-sonnet-5-5",
          1,
          1,
          1,
          1,
          1,
        ],
      ],
      [
        ["schema", "jig-review-usage"],
        ["version", "1"],
        ["source", "reviewer-one"],
      ],
    );
    const second = reviewDb(join(w.home, "second.db"), [
      ["r1", isoFromMs(NOW - HOUR), "base", "claude-sonnet-5-5", 4, 0, 0, 1, 0],
    ]);
    const read = collect(w, [first, second]);
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.reviewSources).toEqual([
      { source: "reviewer-one", reviews: 2, rowsLeftOut: 0 },
      { source: "review-2", reviews: 1, rowsLeftOut: 0 },
    ]);
    const review = read.value.stages.filter((s) => s.stage === "ai-review");
    expect(review.map((s) => [s.tier, s.launches])).toEqual([
      ["base", 2],
      ["high_risk", 1],
    ]);
    expect(review[0]?.tokens).toEqual({
      uncached: 24,
      cacheWrite: 0,
      cacheRead: 90,
      output: 11,
      reasoning: 2,
    });
    // Three reviews (r1 in each export, r2) for one pickup.
    expect(read.value.coupling.reviewPerPickup).toBe(3);
    expect(JSON.stringify(read.value)).not.toContain(w.home);
  });

  it("refuses an export it cannot open, one in another schema and one of an unknown version, naming the path", () => {
    const w = world();
    const missing = join(w.home, "nowhere", "review.db");
    const unreadable = collect(w, [missing]);
    expect(unreadable).toMatchObject({
      ok: false,
      failure: { code: "unreadable" },
    });
    expect(!unreadable.ok && unreadable.failure.reason).toContain(missing);
    const other = join(w.home, "other.db");
    const db = new Database(other, { create: true });
    db.exec("CREATE TABLE reviews (id TEXT)");
    db.close();
    const wrong = collect(w, [other]);
    expect(wrong).toMatchObject({
      ok: false,
      failure: { code: "wrong-schema" },
    });
    expect(!wrong.ok && wrong.failure.reason).toContain(other);
    const future = reviewDb(
      join(w.home, "future.db"),
      [],
      [
        ["schema", "jig-review-usage"],
        ["version", "2"],
      ],
    );
    const unknown = collect(w, [future]);
    expect(unknown).toMatchObject({
      ok: false,
      failure: { code: "unknown-version" },
    });
    expect(!unknown.ok && unknown.failure.reason).toContain(future);
    const text = join(w.home, "notes.db");
    writeFileSync(
      text,
      "not a database at all, just some text that is long enough",
    );
    const garbage = collect(w, [text]);
    expect(garbage).toMatchObject({ ok: false });
    expect(!garbage.ok && garbage.failure.reason).toContain(text);
  });

  it("leaves out a review row without the export's shape, and counts it", () => {
    const w = world();
    const bad = reviewDb(
      join(w.home, "times.db"),
      [
        [
          "ok",
          isoFromMs(NOW - HOUR),
          "base",
          "claude-sonnet-5-5",
          1,
          0,
          0,
          1,
          0,
        ],
        ["late", "last tuesday", "base", "claude-sonnet-5-5", 1, 0, 0, 1, 0],
        ["unix", 1_796_000_000, "base", "claude-sonnet-5-5", 1, 0, 0, 1, 0],
      ],
      [
        ["schema", "jig-review-usage"],
        ["version", "1"],
        ["source", "reviewer@example.com"],
      ],
    );
    const times = collect(w, [bad]);
    expect(times.ok && times.value.reviewSources[0]).toEqual({
      source: "review-1",
      reviews: 1,
      rowsLeftOut: 2,
    });
    const path = reviewDb(join(w.home, "rows.db"), [
      ["ok", isoFromMs(NOW - HOUR), "base", "claude-sonnet-5-5", 1, 0, 0, 1, 0],
      ["bad id with spaces", isoFromMs(NOW - HOUR), "base", "m", 1, 0, 0, 1, 0],
    ]);
    const read = collect(w, [path]);
    expect(read.ok && read.value.reviewSources[0]).toEqual({
      source: "review-1",
      reviews: 1,
      rowsLeftOut: 1,
    });
  });

  it("never takes a key-shaped source name from an export", () => {
    const w = world();
    const path = reviewDb(
      join(w.home, "keyed.db"),
      [["ok", isoFromMs(NOW - HOUR), "base", "m", 1, 0, 0, 1, 0]],
      [
        ["schema", "jig-review-usage"],
        ["version", "1"],
        ["source", "AKIAIOSFODNN7EXAMPLE"],
      ],
    );
    const read = collect(w, [path]);
    expect(read.ok && read.value.reviewSources[0]?.source).toBe("review-1");
    if (!read.ok) return;
    (read.value.reviewSources[0] as { source: string }).source =
      "AKIAIOSFODNN7EXAMPLE";
    expect(validateSnapshot(read.value).ok).toBe(false);
  });

  it("counts a Codex subagent's tokens toward the launch of the session it was started from", () => {
    const w = world();
    write(
      join(
        w.codex,
        "sessions",
        "2026",
        "11",
        "30",
        `rollout-2026-11-30T09-00-00-${CHILD}.jsonl`,
      ),
      [
        {
          type: "session_meta",
          timestamp: isoFromMs(NOW - 3 * HOUR),
          payload: { id: CHILD, session_id: S_CODEX },
        },
        {
          type: "session_meta",
          timestamp: isoFromMs(NOW - 3 * HOUR),
          payload: { id: S_CODEX, session_id: S_CODEX },
        },
        {
          type: "turn_context",
          timestamp: isoFromMs(NOW - 3 * HOUR),
          payload: { model: "gpt-5.6-terra" },
        },
        {
          type: "event_msg",
          timestamp: isoFromMs(NOW - 3 * HOUR),
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 70, output_tokens: 7 } },
          },
        },
      ],
    );
    const read = collect(w);
    if (!read.ok) throw new Error(read.failure.reason);
    const followup = read.value.stages.find((s) => s.stage === "followup");
    expect(followup?.sessions).toBe(1);
    expect(followup?.models.map((m) => m.model).sort()).toEqual([
      "gpt-5.6-terra",
      "gpt-6.2-sol",
    ]);
    expect(
      read.value.stages
        .find((s) => s.stage === "interactive")
        ?.models.map((m) => m.model),
    ).not.toContain("gpt-5.6-terra");
  });

  it("leaves out what does not read, counts it and hands on its path and cause, and makes the report", () => {
    const w = world();
    // A receipt whose weights are not a list, one whose weight has no reason, one with no readable start.
    receipt(w, NOW - 3 * HOUR, "broken" as never);
    receipt(w, NOW - 2 * HOUR, [
      { account: "claude-a", configured: 1, effective: 1 } as never,
    ]);
    const odd = join(w.root, "receipts", isoFromMs(NOW).slice(0, 10));
    const name = `${newRunId(Temporal.Instant.fromEpochMilliseconds(NOW - HOUR))}.json`;
    writeFileSync(
      join(odd, name),
      JSON.stringify({
        version: 1,
        runId: name.slice(0, -5),
        startedAt: "yesterday",
        finishedAt: "x",
        completed: true,
        apply: true,
        exitStatus: 0,
        repos: [],
        accountWeights: [],
      }),
    );
    record(w, { id: "torn-exit", createdAt: isoFromMs(NOW - 2 * HOUR) });
    record(w, { id: "torn-sessions", createdAt: isoFromMs(NOW - 2 * HOUR) });
    const db = stateDb(w.root);
    db.query("UPDATE launches SET exit = ? WHERE id = ?").run(
      "{torn",
      "torn-exit",
    );
    db.query("UPDATE launches SET sessions = ? WHERE id = ?").run(
      "[{",
      "torn-sessions",
    );
    db.query(
      "UPDATE account_startup SET death_history = ? WHERE vendor = 'codex'",
    ).run("not json");
    const items: UnreadItem[] = [];
    const read = collect(w, [], (item) => items.push(item));
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.unread).toEqual({
      receipts: 3,
      launchRecords: 2,
      startupRows: 1,
      sessionFiles: 0,
    });
    expect(read.value.accounts[1]?.startup).toBeNull();
    expect(items.map((i) => i.kind).sort()).toEqual([
      "launchRecords",
      "launchRecords",
      "receipts",
      "receipts",
      "receipts",
      "startupRows",
    ]);
    expect(items.every((i) => i.path.length > 0 && i.cause.length > 0)).toBe(
      true,
    );
    expect(items.map((i) => i.cause).join(" ")).toContain("torn-exit");
    // The launches that read still count; the torn ones do not.
    expect(read.value.coupling.pickups).toBe(1);
    expect(JSON.stringify(read.value)).not.toContain(w.home);
  });

  it("keeps the cause when the state does not read", () => {
    const w = world();
    rmSync(join(w.root, "state.sqlite"), { force: true });
    mkdirSync(join(w.root, "state.sqlite"), { recursive: true });
    const read = collect(w);
    expect(read.ok).toBe(false);
    expect(!read.ok && read.failure.cause).toBeDefined();
  });

  it("carries no credential, prompt text or markup from a transcript into the JSON or the page", () => {
    const w = world();
    const read = collect(w);
    if (!read.ok) throw new Error(read.failure.reason);
    const catalog = loadCatalog(null);
    if (!catalog.ok) throw new Error(catalog.failure.reason);
    for (const output of [
      JSON.stringify(read.value),
      renderSimulator(read.value, catalog.value),
    ]) {
      expect(output).not.toContain(SECRET);
      expect(output).not.toContain("FIXTURESECRET");
      expect(output).not.toContain(PROMPT);
      expect(output).not.toContain("refactor the billing");
      expect(output).not.toContain("onerror");
      expect(output).not.toContain("a@example.com");
    }
  });
});

describe("reading a session file", () => {
  it("reports a file that does not read, and lets a reader's throw through as the defect it is", () => {
    const dir = mkdtempSync(join(tmpdir(), "lines-"));
    roots.push(dir);
    const missing = forEachLine(join(dir, "gone.jsonl"), () => undefined);
    expect(missing).toMatchObject({
      ok: false,
      failure: { code: "unreadable" },
    });
    const path = join(dir, "s.jsonl");
    writeFileSync(path, "a\nb\nc\n");
    const seen: string[] = [];
    expect(forEachLine(path, (line) => seen.push(line)).ok).toBe(true);
    expect(seen).toEqual(["a", "b", "c"]);
    expect(() =>
      forEachLine(path, () => {
        throw new Error("a reader bug");
      }),
    ).toThrow("a reader bug");
  });
});

describe("jig dispatch capacity", () => {
  it("prints the report as JSON, or as lines, and exits 1 naming an unreadable export", () => {
    const w = world();
    const json: string[] = [];
    expect(
      capacityMain(
        { json: true, reviewDatabases: [] },
        (o) =>
          collectCapacity({
            ...o,
            root: w.root,
            machine: machineOf(w),
            nowMs: NOW,
          }),
        (l) => json.push(l),
      ),
    ).toBe(0);
    expect(validateSnapshot(JSON.parse(json.join("\n"))).ok).toBe(true);
    const lines: string[] = [];
    expect(
      capacityMain(
        { json: false, days: 1, reviewDatabases: [] },
        (o) =>
          collectCapacity({
            ...o,
            root: w.root,
            machine: machineOf(w),
            nowMs: NOW,
          }),
        (l) => lines.push(l),
      ),
    ).toBe(0);
    expect(lines[0]).toStartWith("capacity over the 1 days");
    expect(lines.some((l) => l.startsWith("  pickup: 1 launches"))).toBe(true);
    expect(
      capacityMain(
        { json: true, reviewDatabases: [join(w.home, "missing.db")] },
        (o) =>
          collectCapacity({
            ...o,
            root: w.root,
            machine: machineOf(w),
            nowMs: NOW,
          }),
        () => undefined,
      ),
    ).toBe(1);
  });

  it("runs from the jig command over the home's state, read-only", () => {
    const w = world();
    const env = {
      ...process.env,
      HOME: w.home,
      JIG_HOME: join(w.home, ".jig"),
    };
    const run = (...args: string[]) =>
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "..", "..", "jig.ts"),
          "dispatch",
          "capacity",
          ...args,
        ],
        {
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    const db = join(w.root, "state.sqlite");
    const bytes = readFileSync(db);
    const mtime = statSync(db).mtimeMs;
    // A wall whose reset has passed: a tick would remove it; the report leaves it.
    const expired = join(w.root, "walls", "claude-a", "1-expired.json");
    mkdirSync(join(expired, ".."), { recursive: true });
    writeFileSync(
      expired,
      JSON.stringify({
        account: "claude-a",
        resetAt: isoFromMs(NOW - DAY),
        source: "test",
      }),
    );
    const ok = run("--days", "30", "--json");
    expectSpawnExit(ok, 0);
    expect(readFileSync(db).equals(bytes)).toBe(true);
    expect(statSync(db).mtimeMs).toBe(mtime);
    expect(existsSync(expired)).toBe(true);
    const report = JSON.parse(ok.stdout.toString());
    expect(validateSnapshot(report).ok).toBe(true);
    expect(report.accounts.map((a: { name: string }) => a.name)).toEqual([
      "claude-a",
      "codex-b",
    ]);
    expectSpawnExit(run("--days", "0"), 2);
    const missing = run("--ai-review-db", join(w.home, "missing.db"));
    expectSpawnExit(missing, 1);
    expect(missing.stderr.toString()).toContain(join(w.home, "missing.db"));
  });
});
