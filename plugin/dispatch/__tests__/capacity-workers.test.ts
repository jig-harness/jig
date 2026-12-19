/**
 * The capacity report's worker section: `jig worker` briefs read from the
 * worker telemetry file beside the dispatcher's state, grouped by role and
 * by account, provider and model, beside the stages and never in them.
 * Unknown counts stay `null`; an absent or empty file leaves the report as
 * it was; a file that does not read makes the section `unreadable`; a
 * `pass_usage` row the worker also wrote is not counted again.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  CapacitySnapshot,
  WorkerSpend,
} from "../../shared/capacity/snapshot.ts";
import { validateSnapshot } from "../../shared/capacity/validate.ts";
import { isoFromMs } from "../../shared/time.ts";
import { defaultWorkerStateRoot } from "../../shared/worker-leases.ts";
import { capacityLines } from "../lib/capacity-lines.ts";
import type { UnreadItem } from "../lib/capacity-unread.ts";
import { workerTelemetryPath } from "../lib/capacity-workers.ts";
import { recordPassUsage } from "../lib/pass-usage.ts";
import { closeStateDb } from "../lib/state.ts";
import { stateRoot } from "../receipts.ts";
import {
  collect,
  HOUR,
  NOW,
  removeWorlds,
  type World,
  world,
} from "./capacity-fixtures.ts";

afterEach(removeWorlds);

function telemetryFile(w: World): string {
  return workerTelemetryPath(join(dirname(w.root), "workers"));
}

function writeTelemetry(w: World, lines: readonly string[]): void {
  const file = telemetryFile(w);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.length === 0 ? "" : `${lines.join("\n")}\n`);
}

/** A `jig worker` telemetry record as the worker writes one. */
function brief(fields: Record<string, unknown>): string {
  return JSON.stringify({
    ts: isoFromMs(NOW - 2 * HOUR),
    run_id: "20261130T100000Z-0a1b2c3d",
    brief_id: "01-brief",
    role: "scout",
    mode: "ro",
    account: "flat-a",
    provider: "example-gateway",
    harness: "opencode",
    model: "deepseek/deepseek-v4.1-flash",
    repo: "example/web",
    status: "ok",
    latency_ms: 1_000,
    wall_ms: 60_000,
    run_wall_ms: 60_000,
    parent_cache_ttl_exceeded: false,
    parent_session: null,
    rework_tag: null,
    parallel: 1,
    exit_code: 0,
    num_turns: 3,
    tree_clean: true,
    cited_paths: [],
    usage: "complete",
    input_tokens: 1_000,
    cache_write_tokens: 0,
    cache_read_tokens: 4_000,
    output_tokens: 200,
    cost_micros: 1_500,
    ...fields,
  });
}

const MIXED = [
  brief({}),
  brief({ status: "blocked", cost_micros: 500 }),
  // Partial usage: input and output only, no cache counts.
  brief({
    role: "review",
    model: "kimi-k3",
    status: "timeout",
    usage: "partial",
    input_tokens: 300,
    cache_write_tokens: null,
    cache_read_tokens: null,
    output_tokens: 50,
    cost_micros: null,
    wall_ms: 240_000,
  }),
  brief({
    role: "implement",
    account: "codex-b",
    provider: null,
    harness: "codex",
    model: "gpt-6.2",
    status: "failed",
    exit_code: 1,
    input_tokens: 2_000,
    cache_read_tokens: 8_000,
    output_tokens: 900,
    cost_micros: null,
  }),
  // Refused before it ran: no usage, no model, no account.
  brief({
    role: "lint-fixer",
    account: null,
    provider: null,
    harness: null,
    model: null,
    status: "refused",
    usage: "unavailable",
    input_tokens: null,
    cache_write_tokens: null,
    cache_read_tokens: null,
    output_tokens: null,
    cost_micros: null,
    wall_ms: 0,
  }),
  // Outside the one-day window, whatever its shape: passed over.
  brief({ ts: isoFromMs(NOW - 3 * 24 * HOUR), input_tokens: 9e9 }),
  JSON.stringify({ ts: isoFromMs(NOW - 5 * 24 * HOUR), other: true }),
  // In the window but not a worker record, and not JSON: left out.
  JSON.stringify({ ts: isoFromMs(NOW - HOUR), role: "scout", status: "ok" }),
  "{not json",
  // No wall time: its agent-hours would be a false zero, so it is left out.
  brief({ wall_ms: null }),
];

function collected(w: World, onUnread?: (item: UnreadItem) => void) {
  const read = collect(w, [], onUnread);
  if (!read.ok) throw new Error(read.failure.reason);
  return read.value;
}

function withoutWorkers(report: CapacitySnapshot): CapacitySnapshot {
  const { workers: _workers, ...rest } = report;
  return rest;
}

describe("the capacity report's worker section", () => {
  it("reads beside the dispatcher's state directory, where the worker writes", () => {
    expect(join(dirname(stateRoot()), "workers")).toBe(
      defaultWorkerStateRoot(),
    );
  });

  it("totals mixed roles, models, outcomes and partial usage, never counting a brief twice", () => {
    const w = world();
    const before = collected(w);
    writeTelemetry(w, MIXED);
    // The worker's own pass_usage row for a brief: the section does not count it again.
    recordPassUsage(
      {
        launch: "worker-launch-1",
        repo: "example/web",
        stage: "worker:scout",
        account: "flat-a",
        accountKind: "provider",
        harness: "opencode",
        model: "deepseek/deepseek-v4.1-flash",
        usage: "complete",
        inputTokens: 1_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 4_000,
        outputTokens: 200,
        subagentTokens: null,
        subagentRoles: null,
        billing: "pay-per-token",
        costMicros: 1_500,
        durationMs: 60_000,
        outcome: "succeeded",
        exitCode: 0,
        recordedAt: isoFromMs(NOW - 2 * HOUR),
        release: null,
        skillVariant: null,
        routeAgent: null,
        routeTier: null,
        routeModel: null,
        routeEffort: null,
        delegation: null,
        delegatedRole: null,
      },
      w.root,
    );
    closeStateDb(w.root);
    const unread: UnreadItem[] = [];
    const report = collected(w, (item) => unread.push(item));
    expect(validateSnapshot(report).ok).toBe(true);
    // The stages, accounts and the rest read as they did without workers.
    expect(withoutWorkers(report)).toEqual(before);
    expect(unread.map((u) => [u.kind, u.cause])).toEqual([
      ["workerTelemetry", "a line does not say how its usage was read"],
      ["workerTelemetry", expect.stringMatching(/^a line is not JSON/)],
      ["workerTelemetry", "a line has no wall time"],
    ]);
    const workers = report.workers;
    if (workers?.telemetry !== "read") throw new Error("no worker section");
    expect(workers.recordsLeftOut).toBe(3);
    expect(workers.total).toEqual({
      briefs: 5,
      outcomes: { ok: 1, blocked: 1, failed: 1, timeout: 1, refused: 1 },
      usage: { complete: 3, partial: 1, unavailable: 1 },
      tokens: {
        input: 4_300,
        cacheWrite: 0,
        cacheRead: 16_000,
        output: 1_350,
      },
      costMicros: 2_000,
      pricedBriefs: 2,
      wallMs: 420_000,
    } satisfies WorkerSpend);
    expect(workers.roles.map((r) => [r.role, r.briefs])).toEqual([
      ["scout", 2],
      ["implement", 1],
      ["lint-fixer", 1],
      ["review", 1],
    ]);
    const role = (name: string) => workers.roles.find((r) => r.role === name);
    expect(role("review")?.tokens).toEqual({
      input: 300,
      cacheWrite: null,
      cacheRead: null,
      output: 50,
    });
    expect(role("review")?.costMicros).toBeNull();
    expect(role("lint-fixer")?.tokens).toEqual({
      input: null,
      cacheWrite: null,
      cacheRead: null,
      output: null,
    });
    expect(
      workers.models.map((m) => [m.model, m.account, m.provider, m.briefs]),
    ).toEqual([
      ["deepseek/deepseek-v4.1-flash", "flat-a", "example-gateway", 2],
      ["gpt-6.2", "codex-b", null, 1],
      ["kimi-k3", "flat-a", "example-gateway", 1],
      ["unknown", null, null, 1],
    ]);
    expect(workers.models[0]?.costMicros).toBe(2_000);
    const lines = capacityLines(report);
    expect(lines).toContainEqual(
      expect.stringContaining(
        "workers (jig worker briefs, counted beside the stages, not in them): at least 5 briefs",
      ),
    );
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^ {2}role review: at least 1 briefs .*input 300, cache write -, cache read -, output 50/,
      ),
    );
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^ {2}role lint-fixer: .*tokens unknown.*cost unknown/,
      ),
    );
  });

  it("never reads a nonzero cost as zero, and rounds a floor down", () => {
    const tiny = world();
    writeTelemetry(tiny, [brief({ cost_micros: 1 })]);
    const tinyLine = capacityLines(collected(tiny)).find((l) =>
      l.startsWith("workers ("),
    );
    if (tinyLine === undefined) throw new Error("no worker line");
    // One micro-dollar: rounding to four places would read `$0.0000`.
    expect(tinyLine).toContain("$0.000001 over 1 priced");

    const floorWorld = world();
    writeTelemetry(floorWorld, [
      brief({ cost_micros: 1_235_000 }),
      brief({ cost_micros: null }),
      brief({ cost_micros: null }),
    ]);
    const floorLine = capacityLines(collected(floorWorld)).find((l) =>
      l.startsWith("workers ("),
    );
    if (floorLine === undefined) throw new Error("no worker line");
    // A floor of $1.235: rounding up would read `at least $1.24`, more than known.
    expect(floorLine).toContain("at least $1.23 over 1 priced");
    expect(floorLine).not.toContain("$1.24");
  });

  it("leaves out a line whose token count is not a whole number", () => {
    const w = world();
    writeTelemetry(w, [brief({ input_tokens: 0.5 })]);
    const unread: UnreadItem[] = [];
    const report = collected(w, (item) => unread.push(item));
    const workers = report.workers;
    if (workers?.telemetry !== "read") throw new Error("no worker section");
    expect(workers.recordsLeftOut).toBe(1);
    expect(workers.total.briefs).toBe(0);
    expect(unread.map((u) => u.cause)).toEqual([
      "a line holds a count that is not a count",
    ]);
  });

  it("leaves the report as it was for an absent or empty file", () => {
    const w = world();
    const absent = collected(w);
    expect("workers" in absent).toBe(false);
    writeTelemetry(w, []);
    expect(collected(w)).toEqual(absent);
    // Only records outside the window: nothing to report either.
    writeTelemetry(w, [brief({ ts: isoFromMs(NOW - 3 * 24 * HOUR) })]);
    const outside = collected(w);
    expect(outside).toEqual(absent);
    expect(capacityLines(outside)).toEqual(capacityLines(absent));
  });

  it("says the worker spend is unknown when the file does not read", () => {
    const w = world();
    // A directory where the file should be: it opens, but does not read.
    mkdirSync(telemetryFile(w), { recursive: true });
    const unread: UnreadItem[] = [];
    const report = collected(w, (item) => unread.push(item));
    expect(report.workers).toEqual({ telemetry: "unreadable" });
    expect(validateSnapshot(report).ok).toBe(true);
    expect(unread.map((u) => [u.kind, u.path])).toEqual([
      ["workerTelemetry", telemetryFile(w)],
    ]);
    expect(capacityLines(report)).toContain(
      "workers: the jig worker telemetry did not read; worker spend unknown",
    );
  });
});

describe("validating the worker section", () => {
  function reportWith(w: World): CapacitySnapshot {
    writeTelemetry(w, MIXED);
    return collected(w);
  }

  it("accepts a report without the section, as every earlier report is", () => {
    const report = collected(world());
    expect(validateSnapshot(report).ok).toBe(true);
  });

  it("refuses a section whose tallies do not add up, or with a field the schema does not name", () => {
    const w = world();
    const report = reportWith(w);
    const workers = report.workers;
    if (workers?.telemetry !== "read") throw new Error("no worker section");
    const broken = structuredClone(report);
    if (broken.workers?.telemetry !== "read") throw new Error("unreachable");
    broken.workers.total.outcomes.ok += 1;
    expect(validateSnapshot(broken)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("workers.total.outcomes") },
    });
    const priced = structuredClone(report);
    if (priced.workers?.telemetry !== "read") throw new Error("unreachable");
    priced.workers.total.pricedBriefs = 0;
    expect(validateSnapshot(priced).ok).toBe(false);
    const extra = structuredClone(report) as unknown as {
      workers: Record<string, unknown>;
    };
    extra.workers.note = "free text";
    expect(validateSnapshot(extra)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("workers.note") },
    });
    expect(
      validateSnapshot({
        ...report,
        workers: { telemetry: "unreadable", recordsLeftOut: 0 },
      }).ok,
    ).toBe(false);
    const secret = structuredClone(report);
    if (secret.workers?.telemetry !== "read") throw new Error("unreachable");
    (secret.workers.models[0] as { model: string }).model =
      "sk-ant-api03-FIXTURESECRETVALUE0123456789";
    expect(validateSnapshot(secret).ok).toBe(false);
  });

  it("refuses a partition that misses the total, a repeated key, or more priced briefs than briefs", () => {
    const report = reportWith(world());
    if (report.workers?.telemetry !== "read") throw new Error("no section");
    // A role partition that drops a brief the total still counts.
    const missingRole = structuredClone(report);
    if (missingRole.workers?.telemetry !== "read")
      throw new Error("unreachable");
    missingRole.workers.roles = missingRole.workers.roles.slice(1);
    expect(validateSnapshot(missingRole)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("workers.roles") },
    });
    // A repeated model key: two groups for one account, provider and model.
    const repeated = structuredClone(report);
    if (repeated.workers?.telemetry !== "read") throw new Error("unreachable");
    const firstModel = repeated.workers.models[0];
    if (firstModel === undefined) throw new Error("unreachable");
    repeated.workers.models.push(structuredClone(firstModel));
    expect(validateSnapshot(repeated)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("workers.models") },
    });
    // More priced briefs than briefs in one group.
    const overPriced = structuredClone(report);
    if (overPriced.workers?.telemetry !== "read")
      throw new Error("unreachable");
    const role = overPriced.workers.roles[0];
    if (role === undefined) throw new Error("unreachable");
    role.pricedBriefs = role.briefs + 1;
    role.costMicros = 1;
    expect(validateSnapshot(overPriced)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("pricedBriefs") },
    });
  });
});
