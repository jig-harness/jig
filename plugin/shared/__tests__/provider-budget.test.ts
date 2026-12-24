/** A provider account's budget record, its money and its day, and the ledger row of each pass. */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCode } from "../agent-harness/claude-code.ts";
import { codex } from "../agent-harness/codex.ts";
import { opencode } from "../agent-harness/opencode.ts";
import { openCodeUsageCollector } from "../agent-harness/opencode-events.ts";
import { closeDatabase } from "../records/db.ts";
import { ledgerReport } from "../outbound/ledger.ts";
import {
  daySpend,
  givePassBack,
  launchPass,
  meanPassCost,
  reservePass,
  settlePass,
  usedMicros,
} from "../../../packages/harness/src/shared/outbound/provider-budget.ts";
import {
  passCost,
  recordPassLedger,
  stageOperation,
} from "../../../packages/harness/src/shared/outbound/provider-cost.ts";
import {
  capDay,
  dollarsText,
  microsOf,
  nextDayStartMs,
  pricedMicros,
} from "../../../packages/harness/src/shared/outbound/provider-money.ts";
import { parseMs } from "../time.ts";

const roots: string[] = [];
const paths: string[] = [];
function store(): string {
  const root = mkdtempSync(join(tmpdir(), "jig-provider-budget-"));
  roots.push(root);
  const path = join(root, "budget.sqlite");
  paths.push(path);
  return path;
}
afterEach(() => {
  for (const p of paths.splice(0)) closeDatabase(p);
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const PRICE = { input: "3.00", output: "15.00" };
const ACCOUNT = "provider:example:0123456789ab";

function fixture(name: string): string {
  return readFileSync(
    join(import.meta.dir, "fixtures", "provider-answers", name),
    "utf8",
  );
}

describe("money", () => {
  test("dollars read as whole micro-dollars", () => {
    expect(microsOf("20.00")).toBe(20_000_000);
    expect(microsOf("2.5")).toBe(2_500_000);
    expect(microsOf("0.000001")).toBe(1);
    expect(microsOf("1.0000001")).toBeNull();
    expect(dollarsText(1_800_000)).toBe("$1.80");
  });

  test("400,000 input and 40,000 output tokens at $3 and $15 a million are $1.80", () => {
    expect(pricedMicros({ input: 400_000, output: 40_000 }, PRICE)).toBe(
      1_800_000,
    );
  });

  test("a cap's day runs midnight to midnight in its time zone", () => {
    const at = parseMs("2026-11-29T23:30:00Z");
    expect(capDay(at, "UTC")).toBe("2026-11-29");
    expect(capDay(at, "Europe/Amsterdam")).toBe("2026-11-30");
    expect(nextDayStartMs(at, "UTC")).toBe(parseMs("2026-11-30T00:00:00Z"));
    expect(nextDayStartMs(at, "Europe/Amsterdam")).toBe(
      parseMs("2026-11-30T23:00:00Z"),
    );
    // A zone whose offset is not a whole hour needs nothing special.
    expect(nextDayStartMs(at, "Asia/Kolkata")).toBe(
      parseMs("2026-11-30T18:30:00Z"),
    );
  });
});

describe("a pass's cost", () => {
  test("a pass with no provider-reported cost is costed from the configured price, as an estimate", () => {
    const usage = claudeCode.usage(
      fixture("claude-code-transcript-usage.jsonl"),
    );
    expect(usage).toEqual({
      ok: true,
      value: {
        inputTokens: 400_000,
        outputTokens: 40_000,
        model: "some-model",
        costUsd: null,
        tokens: {
          input: 250_000,
          cacheWrite: 50_000,
          cacheRead: 100_000,
          output: 40_000,
        },
      },
    });
    if (!usage.ok) return;
    expect(
      passCost(usage.value, "pay-per-token", [
        { id: "some-model", price: PRICE },
      ]),
    ).toEqual({ costMicros: 1_800_000, source: "priced", estimated: true });
  });

  test("a request with nothing to count it under makes the whole transcript unavailable", () => {
    const usage = {
      input_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 1,
    };
    const read = claudeCode.usage(
      [
        { type: "assistant", message: { id: "a", usage } },
        { type: "assistant", message: { usage } },
      ]
        .map((record) => JSON.stringify(record))
        .join("\n"),
    );
    expect(read.ok).toBe(false);
  });

  test("Codex rollouts carry no running total or model into one another", () => {
    const total = (input: number) =>
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: input,
              cached_input_tokens: 0,
              output_tokens: 0,
            },
          },
        },
      });
    const context = JSON.stringify({
      type: "turn_context",
      payload: { model: "a" },
    });
    expect(
      codex.usageBySource?.([`${context}\n${total(100)}`, total(200)]),
    ).toMatchObject({
      ok: true,
      value: {
        usage: {
          inputTokens: 300,
          byModel: [
            { model: "a", inputTokens: 100, outputTokens: 0 },
            { model: null, inputTokens: 200, outputTokens: 0 },
          ],
        },
        shares: [100, 200],
      },
    });
  });

  test("a model that used no tokens does not name the usage", () => {
    const context = (model: string) =>
      JSON.stringify({ type: "turn_context", payload: { model } });
    const total = (input_tokens: number) =>
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens,
              cached_input_tokens: 0,
              output_tokens: 0,
            },
          },
        },
      });
    const rollout = [context("a"), total(100), context("b"), total(100)].join(
      "\n",
    );
    for (const read of [
      codex.usage(rollout),
      codex.usage([context("a"), total(100), context("b")].join("\n")),
    ])
      expect(read).toMatchObject({ ok: true, value: { model: "a" } });
    expect(
      codex.usageBySource?.([rollout, `${context("c")}\n${total(0)}`]),
    ).toMatchObject({ ok: true, value: { usage: { model: "a" } } });
    // Tokens no turn named stay unnamed.
    expect(codex.usage(`${total(100)}\n${context("b")}`)).toMatchObject({
      ok: true,
      value: { model: null },
    });

    const request = (id: string, model: string, input_tokens: number) =>
      JSON.stringify({
        type: "assistant",
        message: {
          id,
          model,
          usage: {
            input_tokens,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
        },
      });
    expect(
      claudeCode.usage(
        [
          request("1", "a", 100),
          request("2", "b", 0),
          request("3", "b", 0),
        ].join("\n"),
      ),
    ).toMatchObject({ ok: true, value: { model: "a" } });
  });

  test("a Claude Code transcript with no requests makes its launch's usage unavailable", () => {
    const whole = fixture("claude-code-transcript-usage.jsonl");
    const none = JSON.stringify({ type: "user", message: { content: "Hi" } });
    expect(claudeCode.usageBySource?.([whole, none])).toMatchObject({
      ok: false,
      failure: { code: "not-supplied" },
    });
    expect(claudeCode.usageBySource?.([whole, whole])).toMatchObject({
      ok: true,
      value: {
        usage: { inputTokens: 400_000, outputTokens: 40_000 },
        shares: [440_000, 0],
      },
    });
  });

  test("a Codex rollout with no total makes its launch's usage unavailable", () => {
    const whole = fixture("codex-rollout-usage.jsonl");
    const none = JSON.stringify({ type: "session_meta", payload: {} });
    expect(codex.usageBySource?.([whole, none]).ok).toBe(false);
    expect(codex.usageBySource?.([whole, whole])).toMatchObject({
      ok: true,
      value: {
        usage: { inputTokens: 800_000, outputTokens: 80_000 },
        shares: [440_000, 440_000],
      },
    });
  });

  test("a Codex rollout's running total is its usage", () => {
    const usage = codex.usage(fixture("codex-rollout-usage.jsonl"));
    expect(usage).toMatchObject({
      ok: true,
      value: {
        inputTokens: 400_000,
        outputTokens: 40_000,
        model: "some-codex-model",
        tokens: {
          input: 200_000,
          cacheWrite: 0,
          cacheRead: 200_000,
          output: 40_000,
        },
      },
    });
  });

  test("a Codex rollout continues its counters across a repeated metadata record", () => {
    const meta = JSON.stringify({ type: "session_meta", payload: {} });
    const total = (input: number, last?: Record<string, number>) =>
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: input,
              cached_input_tokens: 0,
              output_tokens: 0,
            },
            ...(last === undefined ? {} : { last_token_usage: last }),
          },
        },
      });
    const used = (...lines: string[]) => codex.usage(lines.join("\n"));
    // The metadata record's own request differs from the total: it continues.
    expect(
      used(total(50), meta, total(80, { input_tokens: 30, output_tokens: 0 })),
    ).toMatchObject({
      ok: true,
      value: { inputTokens: 80 },
    });
    // Its own request is the whole total: the counter started again.
    expect(
      used(total(50), meta, total(80, { input_tokens: 80, output_tokens: 0 })),
    ).toMatchObject({
      ok: true,
      value: { inputTokens: 130 },
    });
    // With nothing to tell by, 80 is only a floor: it is not priced as the usage.
    const unclear = used(total(50), meta, total(80));
    expect(unclear).toMatchObject({
      ok: false,
      failure: { code: "not-supplied" },
    });
    expect(used(total(50), meta, total(50)).ok).toBe(false);
    const incomplete: Record<string, number>[] = [
      {},
      { input_tokens: 30 },
      { output_tokens: 0 },
      { input_tokens: 30, output_tokens: -1 },
      { input_tokens: 90, output_tokens: 0 },
    ];
    for (const last of incomplete) {
      expect(used(total(50), meta, total(80, last)).ok).toBe(false);
    }
    expect(
      passCost(unclear.ok ? unclear.value : null, "pay-per-token", [
        { id: "m", price: PRICE },
      ]),
    ).toMatchObject({ costMicros: null, source: "unknown" });
    // A total that went down, or had nothing before it, reads either way.
    expect(used(total(50), meta, total(30))).toMatchObject({
      ok: true,
      value: { inputTokens: 80 },
    });
    expect(used(total(0), meta, total(80))).toMatchObject({
      ok: true,
      value: { inputTokens: 80 },
    });
  });

  test("an invalid Claude request makes the whole transcript unavailable", () => {
    const transcript = [
      {
        type: "assistant",
        message: {
          id: "valid",
          model: "some-model",
          usage: {
            input_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 1,
          },
        },
      },
      {
        type: "assistant",
        message: {
          id: "invalid",
          model: "some-model",
          usage: {
            input_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n");

    expect(claudeCode.usage(transcript)).toEqual({
      ok: false,
      failure: {
        code: "not-supplied",
        reason: "the transcript has invalid token counts",
      },
    });
  });

  test("an assistant request with unreadable usage makes the whole transcript unavailable", () => {
    const valid = {
      type: "assistant",
      message: {
        id: "valid",
        model: "some-model",
        usage: {
          input_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 1,
        },
      },
    };
    for (const usage of [undefined, null, "unreadable"]) {
      const transcript = [
        valid,
        {
          type: "assistant",
          message: { id: "unreadable", model: "some-model", usage },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join("\n");
      expect(claudeCode.usage(transcript)).toEqual({
        ok: false,
        failure: {
          code: "not-supplied",
          reason: "the transcript has invalid token counts",
        },
      });
    }
  });

  test("a reported cost comes first; with neither a cost nor a price it is unknown; a flat-rate plan's is flat", () => {
    const usage = {
      inputTokens: 1,
      outputTokens: 1,
      model: "m",
      costUsd: 0.42,
    };
    expect(
      passCost(usage, "pay-per-token", [{ id: "m", price: PRICE }]),
    ).toEqual({
      costMicros: 420_000,
      source: "reported",
      estimated: false,
    });
    expect(
      passCost({ ...usage, costUsd: null }, "pay-per-token", [
        { id: "other" },
        { id: "m" },
      ]),
    ).toEqual({ costMicros: null, source: "unknown", estimated: false });
    expect(passCost(null, "pay-per-token", null).source).toBe("unknown");
    expect(passCost(usage, "flat-rate", null)).toEqual({
      costMicros: 0,
      source: "flat",
      estimated: false,
    });
  });

  test("a pass two models ran is priced model by model, and unknown when one has no price", () => {
    const request = (id: string, model: string, input: number) =>
      JSON.stringify({
        type: "assistant",
        message: {
          id,
          model,
          usage: {
            input_tokens: input,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
        },
      });
    const read = claudeCode.usage(
      [request("a", "cheap", 1_000_000), request("b", "dear", 2_000_000)].join(
        "\n",
      ),
    );
    if (!read.ok) throw new Error(read.failure.reason);
    const cheap = { id: "cheap", price: { input: "1.00", output: "1.00" } };
    const dear = { id: "dear", price: { input: "10.00", output: "10.00" } };
    expect(
      passCost(read.value, "pay-per-token", [cheap, dear]).costMicros,
    ).toBe(21_000_000);
    expect(passCost(read.value, "pay-per-token", [cheap]).source).toBe(
      "unknown",
    );
  });

  test("a Codex session that changed models keeps each one's tokens apart", () => {
    const context = (model: string) =>
      JSON.stringify({ type: "turn_context", payload: { model } });
    const total = (input: number, output: number) =>
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: input,
              cached_input_tokens: 0,
              output_tokens: output,
            },
          },
        },
      });
    const read = codex.usage(
      [context("a"), total(10, 1), context("b"), total(30, 5)].join("\n"),
    );
    expect(read).toMatchObject({
      ok: true,
      value: {
        byModel: [
          { model: "a", inputTokens: 10, outputTokens: 1 },
          { model: "b", inputTokens: 20, outputTokens: 4 },
        ],
      },
    });
  });

  test("where only some requests reported a cost, the price covers the other tokens alone", () => {
    const usage = {
      inputTokens: 1_400_000,
      outputTokens: 40_000,
      model: "m",
      costUsd: null,
      partlyReported: {
        costUsd: 5,
        unpricedInputTokens: 400_000,
        unpricedOutputTokens: 40_000,
      },
    };
    expect(
      passCost(usage, "pay-per-token", [{ id: "m", price: PRICE }]),
    ).toEqual({ costMicros: 6_800_000, source: "priced", estimated: true });
    expect(passCost(usage, "pay-per-token", [{ id: "m" }])).toEqual({
      costMicros: null,
      source: "unknown",
      estimated: false,
      reportedMicros: 5_000_000,
    });
  });

  test("an incomplete OpenCode stream keeps the reported cost and stays unknown even when a model price is configured", () => {
    const stream = [
      JSON.stringify({
        type: "step_finish",
        part: {
          type: "step-finish",
          tokens: {
            input: 100,
            output: 50,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          cost: 10,
        },
      }),
      JSON.stringify({
        type: "step_finish",
        part: { type: "step-finish", tokens: { input: 1 }, cost: null },
      }),
    ].join("\n");

    const collector = openCodeUsageCollector();
    collector.write(`${stream}\n`);
    const collected = collector.finish();
    expect(collected).not.toBeNull();
    const batch = opencode.usage(stream);
    expect(batch.ok).toBe(true);
    if (collected === null || !batch.ok) return;

    const pricedModels = [{ id: "m", price: PRICE }];
    for (const usage of [collected, batch.value]) {
      expect(
        passCost({ ...usage, model: "m" }, "pay-per-token", pricedModels),
      ).toEqual({
        costMicros: null,
        source: "unknown",
        estimated: false,
        reportedMicros: 10_000_000,
      });
      expect(passCost(usage, "pay-per-token", pricedModels)).toEqual({
        costMicros: null,
        source: "unknown",
        estimated: false,
        reportedMicros: 10_000_000,
      });
      expect(passCost(usage, "pay-per-token", [{ id: "m" }])).toEqual({
        costMicros: null,
        source: "unknown",
        estimated: false,
        reportedMicros: 10_000_000,
      });
    }

    expect(
      passCost(
        {
          ...collected,
          byModel: [{ model: "m", inputTokens: 100, outputTokens: 50 }],
        },
        "pay-per-token",
        pricedModels,
      ),
    ).toEqual({
      costMicros: null,
      source: "unknown",
      estimated: false,
      reportedMicros: 10_000_000,
    });
  });

  test("every pass has a ledger row under its provider, its account's hash and its stage", () => {
    const path = store();
    const at = parseMs("2026-11-29T10:15:00Z");
    recordPassLedger({
      provider: "example",
      identity: ACCOUNT,
      action: "takeover",
      repository: "Example-Org/Alpha",
      cost: { costMicros: 1_800_000, source: "priced", estimated: true },
      durationMs: 60_000,
      at,
      caller: "dispatch",
      path,
    });
    recordPassLedger({
      provider: "example",
      identity: ACCOUNT,
      action: "pickup",
      repository: null,
      cost: { costMicros: 0, source: "flat", estimated: false },
      durationMs: 1_000,
      at,
      caller: "dispatch",
      path,
    });
    const rows = ledgerReport({ path, since: at - 3_600_000, until: at }).rows;
    expect(
      rows.map((r) => [r.system, r.operation, r.unit, r.cost, r.estimated]),
    ).toEqual([
      ["model-provider:example", "Pickup", "flat-rate", 0, 0],
      ["model-provider:example", "Rearm", "micro-dollars", 1_800_000, 1],
    ]);
    expect(
      rows.every((r) => r.credential.startsWith("model-provider:example:")),
    ).toBe(true);
    expect(rows.some((r) => r.credential.includes(ACCOUNT))).toBe(false);
    expect(stageOperation("followup")).toBe("Followup");
  });
});

describe("the day's spend", () => {
  const reservation = {
    account: ACCOUNT,
    provider: "example",
    stage: "Rearm",
    item: "PR #7",
    repository: "example-org/alpha",
    zone: "UTC",
  };

  test("a reservation still running counts on the next day", () => {
    const path = store();
    const at = parseMs("2026-11-29T23:50:00Z");
    reservePass(
      { ...reservation, launch: "late", reservedMicros: 3_000_000, at },
      path,
    );
    const next = daySpend(ACCOUNT, "2026-11-30", path);
    expect(next.runningMicros).toBe(3_000_000);
    expect(next.passes).toBe(0);
  });

  test("a procedure reservation still running after the retention window keeps holding its room", () => {
    const path = store();
    const first = parseMs("2026-11-01T10:00:00Z");
    reservePass(
      {
        ...reservation,
        stage: "procedure",
        launch: "old",
        reservedMicros: 3_000_000,
        at: first,
      },
      path,
    );
    const later = parseMs("2026-11-12T10:00:00Z");
    expect(
      reservePass(
        {
          ...reservation,
          launch: "new",
          reservedMicros: 3_000_000,
          capMicros: 5_000_000,
          at: later,
        },
        path,
      ),
    ).toBe(false);
  });

  test("a capped admission prunes old dispatcher reservations before checking room", () => {
    const path = store();
    const earlier = parseMs("2026-11-01T10:00:00Z");
    const today = parseMs("2026-11-12T10:00:00Z");
    for (const [launch, stage, at] of [
      ["orphan", "Rearm", earlier],
      ["procedure", "procedure", earlier],
      ["recent", "Followup", today - 86_400_000],
    ] as const) {
      expect(
        reservePass(
          { ...reservation, launch, stage, reservedMicros: 2_000_000, at },
          path,
        ),
      ).toBe(true);
    }
    expect(
      reservePass(
        {
          ...reservation,
          launch: "new",
          stage: "procedure",
          at: today,
          reservedMicros: 1_000_000,
          capMicros: 5_000_000,
        },
        path,
      ),
    ).toBe(true);
    expect(launchPass("orphan", path)).toBeNull();
    expect(daySpend(ACCOUNT, "2026-11-12", path)).toMatchObject({
      runningMicros: 5_000_000,
      passes: 0,
    });
  });

  test("a capped reservation is refused when the day's room, read as it is written, does not cover it", () => {
    const path = store();
    const at = parseMs("2026-11-29T10:00:00Z");
    const capped = { ...reservation, capMicros: 5_000_000, at };
    expect(
      reservePass({ ...capped, launch: "a", reservedMicros: 3_000_000 }, path),
    ).toBe(true);
    expect(
      reservePass({ ...capped, launch: "b", reservedMicros: 3_000_000 }, path),
    ).toBe(false);
    expect(daySpend(ACCOUNT, "2026-11-29", path).runningMicros).toBe(3_000_000);
    // A launch's own earlier reservation does not count against it.
    expect(
      reservePass({ ...capped, launch: "a", reservedMicros: 5_000_000 }, path),
    ).toBe(true);
  });

  test("a budget record that exists but cannot be read is unavailable", () => {
    const path = store();
    writeFileSync(path, "not a database");
    expect(daySpend(ACCOUNT, "2026-11-29", path).unavailable).toBe(true);
  });

  test("counts known costs, running reservations and the reservations kept for unknown costs", () => {
    const path = store();
    const at = parseMs("2026-11-29T10:00:00Z");
    reservePass(
      { ...reservation, launch: "a", reservedMicros: 2_000_000, at },
      path,
    );
    reservePass(
      { ...reservation, launch: "b", reservedMicros: 2_000_000, at },
      path,
    );
    reservePass(
      { ...reservation, launch: "c", reservedMicros: 2_000_000, at },
      path,
    );
    reservePass(
      { ...reservation, launch: "d", reservedMicros: 2_000_000, at },
      path,
    );
    const end = {
      model: "m",
      inputTokens: 1,
      outputTokens: 1,
      zone: "UTC",
      at: at + 60_000,
    };
    settlePass(
      { ...end, launch: "a", costMicros: 1_800_000, source: "priced" },
      { ...reservation, launch: "a", reservedMicros: 0 },
      path,
    );
    settlePass(
      { ...end, launch: "b", costMicros: null, source: "unknown" },
      { ...reservation, launch: "b", reservedMicros: 0 },
      path,
    );
    givePassBack("d", path);
    const spend = daySpend(ACCOUNT, "2026-11-29", path);
    expect(spend).toEqual({
      day: "2026-11-29",
      spentMicros: 1_800_000,
      runningMicros: 2_000_000,
      retainedMicros: 2_000_000,
      passes: 2,
      unknown: 1,
      unavailable: false,
    });
    expect(usedMicros(spend)).toBe(5_800_000);
    expect(launchPass("a", path)).toMatchObject({
      costMicros: 1_800_000,
      source: "priced",
      stage: "Rearm",
      item: "PR #7",
      model: "m",
    });
    expect(launchPass("d", path)).toBeNull();
  });

  test("an unknown cost keeps the reservation beside what the pass did report", () => {
    const path = store();
    const at = parseMs("2026-11-29T10:00:00Z");
    reservePass(
      { ...reservation, launch: "part", reservedMicros: 2_000_000, at },
      path,
    );
    settlePass(
      {
        launch: "part",
        costMicros: 10_000_000,
        source: "unknown",
        model: "m",
        inputTokens: 1,
        outputTokens: 1,
        zone: "UTC",
        at,
      },
      { ...reservation, launch: "part", reservedMicros: 0 },
      path,
    );
    const spend = daySpend(ACCOUNT, "2026-11-29", path);
    expect(spend).toMatchObject({
      spentMicros: 10_000_000,
      retainedMicros: 2_000_000,
      unknown: 1,
    });
    expect(usedMicros(spend)).toBe(12_000_000);
    expect(meanPassCost(ACCOUNT, path)).toBeNull();
  });

  test("settling a mixed complete and incomplete OpenCode stream counts the reported step cost beside the reservation", () => {
    const path = store();
    const at = parseMs("2026-11-29T10:00:00Z");
    reservePass(
      { ...reservation, launch: "mixed-oc", reservedMicros: 2_000_000, at },
      path,
    );
    const collector = openCodeUsageCollector();
    collector.write(
      `${JSON.stringify({
        type: "step_finish",
        part: {
          type: "step-finish",
          tokens: {
            input: 100,
            output: 50,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          cost: 10,
        },
      })}\n${JSON.stringify({
        type: "step_finish",
        part: { type: "step-finish", tokens: { input: 1 }, cost: null },
      })}\n`,
    );
    const usage = collector.finish();
    const cost = passCost(
      usage === null ? null : { ...usage, model: "m" },
      "pay-per-token",
      [{ id: "m", price: PRICE }],
    );
    expect(cost).toEqual({
      costMicros: null,
      source: "unknown",
      estimated: false,
      reportedMicros: 10_000_000,
    });
    settlePass(
      {
        launch: "mixed-oc",
        costMicros: cost.costMicros ?? cost.reportedMicros ?? null,
        source: cost.source,
        model: "m",
        inputTokens: usage?.inputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        zone: "UTC",
        at,
      },
      { ...reservation, launch: "mixed-oc", reservedMicros: 0 },
      path,
    );
    const spend = daySpend(ACCOUNT, "2026-11-29", path);
    expect(spend).toMatchObject({
      spentMicros: 10_000_000,
      retainedMicros: 2_000_000,
      unknown: 1,
    });
    expect(usedMicros(spend)).toBe(12_000_000);
    expect(meanPassCost(ACCOUNT, path)).toBeNull();

    recordPassLedger({
      provider: "example",
      identity: ACCOUNT,
      action: "rearm",
      repository: "example-org/alpha",
      cost,
      durationMs: 1_000,
      at,
      caller: "dispatch",
      path,
    });
    const rows = ledgerReport({ path, since: at - 3_600_000, until: at }).rows;
    expect(rows).toMatchObject([
      {
        system: "model-provider:example",
        cost: 10_000_000,
        unknownCost: 1,
        estimated: 0,
      },
    ]);
  });

  test("a pass counts on the day it ends, and a launch with no reservation still gets its row", () => {
    const path = store();
    const start = parseMs("2026-11-29T23:50:00Z");
    reservePass(
      { ...reservation, launch: "late", reservedMicros: 1_000_000, at: start },
      path,
    );
    const end = {
      model: null,
      inputTokens: null,
      outputTokens: null,
      zone: "UTC",
      at: start + 20 * 60_000,
    };
    settlePass(
      { ...end, launch: "late", costMicros: 500_000, source: "reported" },
      { ...reservation, launch: "late", reservedMicros: 0 },
      path,
    );
    settlePass(
      { ...end, launch: "unreserved", costMicros: 300_000, source: "reported" },
      { ...reservation, launch: "unreserved", reservedMicros: 0 },
      path,
    );
    expect(daySpend(ACCOUNT, "2026-11-29", path).spentMicros).toBe(0);
    expect(daySpend(ACCOUNT, "2026-11-30", path)).toMatchObject({
      spentMicros: 800_000,
      passes: 2,
    });
  });

  test("the mean cost is of the latest 20 passes with a known cost", () => {
    const path = store();
    expect(meanPassCost(ACCOUNT, path)).toBeNull();
    const at = parseMs("2026-11-29T00:00:00Z");
    for (let i = 0; i < 25; i++) {
      const launch = `p${i}`;
      reservePass(
        { ...reservation, launch, reservedMicros: 0, at: at + i },
        path,
      );
      settlePass(
        {
          launch,
          costMicros: i < 5 ? 9_000_000 : 1_000_000,
          source: "priced",
          model: null,
          inputTokens: 0,
          outputTokens: 0,
          zone: "UTC",
          at: at + 1_000 + i,
        },
        { ...reservation, launch, reservedMicros: 0 },
        path,
      );
    }
    expect(meanPassCost(ACCOUNT, path)).toBe(1_000_000);
  });

  test("a store that does not exist reads as no spending", () => {
    const path = join(
      mkdtempSync(join(tmpdir(), "jig-provider-none-")),
      "none.sqlite",
    );
    roots.push(path.slice(0, path.lastIndexOf("/")));
    expect(usedMicros(daySpend(ACCOUNT, "2026-11-29", path))).toBe(0);
  });
});
