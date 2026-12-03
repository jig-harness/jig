/**
 * `jig dispatch capacity` and its exported collector over fixture state: a
 * state database with launch records and a startup row, tick receipts with
 * account weights, a machine file, Claude Code and Codex session files, an
 * account whose harness keeps no session files, and review-usage exports.
 * The report is a valid `capacity-snapshot/v1` object, joins every export
 * given, refuses a path that is not one, and carries no credential or
 * prompt text from a transcript.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { validateSnapshot } from "../../shared/capacity/validate.ts";
import { isoFromMs } from "../../shared/time.ts";
import { renderSimulator } from "../../skills/capacity/scripts/lib/render.ts";
import { loadCatalog } from "../../skills/capacity/scripts/lib/catalog.ts";
import { capacityMain } from "../capacity-command.ts";
import { collectCapacity } from "../lib/capacity-collect.ts";
import { forEachLine } from "../lib/capacity-sessions.ts";
import type { UnreadItem } from "../lib/capacity-unread.ts";
import { stateDb } from "../lib/state.ts";
import { newRunId } from "../receipts.ts";
import {
  HOUR,
  DAY,
  NOW,
  S_CODEX,
  SECRET,
  PROMPT,
  roots,
  removeWorlds,
  write,
  record,
  receipt,
  world,
  machineOf,
  collect,
  CHILD,
} from "./capacity-fixtures.ts";

afterEach(removeWorlds);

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
