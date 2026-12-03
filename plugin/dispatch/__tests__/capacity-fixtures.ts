/**
 * The capacity tests' host: a state database, receipts, a machine file,
 * Claude Code and Codex session files and review-usage exports in a
 * temporary home.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isoFromMs } from "../../shared/time.ts";
import { dump } from "../../shared/vendor/js-yaml.mjs";
import { collectCapacity } from "../lib/capacity-collect.ts";
import type { UnreadItem } from "../lib/capacity-unread.ts";
import { type LaunchRecord, writeRecord } from "../lib/launches.ts";
import { readMachineConfig } from "../lib/machine-config.ts";
import { REVIEW_USAGE_DDL } from "../lib/review-usage-db.ts";
import { stateDb } from "../lib/state.ts";
import { newRunId, type TickReceipt, writeReceipt } from "../receipts.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const S_PICKUP = "aaaaaaaa-1111-4111-8111-111111111111";
const S_ROUND = "bbbbbbbb-2222-4222-8222-222222222222";
const S_MINE = "cccccccc-3333-4333-8333-333333333333";
export const S_CODEX = "dddddddd-4444-4444-8444-444444444444";
/** What a transcript holds that must never reach a report. */
export const SECRET = "sk-ant-api03-FIXTURESECRETVALUE0123456789";
export const PROMPT = "please refactor the billing module for ACME";

export interface World {
  home: string;
  root: string;
  claude: string;
  codex: string;
}

export const roots: string[] = [];
/** Remove every world a test made; each test file runs it after each test. */
export function removeWorlds(): void {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
}

export function write(
  path: string,
  lines: unknown[],
  mtimeMs = NOW - HOUR,
): void {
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

export function record(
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

export function receipt(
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
export function writeUsageReading(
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
export function world(): World {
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

export function machineOf(w: World) {
  const read = readMachineConfig(join(w.home, ".jig", "dispatch.yaml"));
  if (!read.ok) throw new Error(read.failure.reason);
  return read.value;
}

export function reviewDb(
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

export const collect = (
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

export const CHILD = "eeeeeeee-5555-4555-8555-555555555555";
