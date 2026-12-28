/** Corrections keep a procedure pass on its original budget day and update its hourly ledger once. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  daySpend,
  launchPass,
  reconcilePass,
  reservePass,
  settlePass,
} from "../../../packages/harness/src/shared/outbound/provider-budget.ts";
import {
  reconcilePassLedger,
  recordPassLedger,
} from "../../../packages/harness/src/shared/outbound/provider-cost.ts";
import { ledgerReport } from "../outbound/ledger.ts";
import { closeDatabase } from "../records/db.ts";
import { currentMs, parseMs } from "../time.ts";

const ACCOUNT = "provider:example:0123456789ab";
const reservation = {
  account: ACCOUNT,
  provider: "example",
  stage: "Rearm",
  item: "PR #7",
  repository: "example-org/alpha",
  zone: "UTC",
};

test("reconcilePass corrects an unknown pass on its original day idempotently", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-provider-budget-"));
  const path = join(root, "budget.sqlite");
  try {
    const day1 = parseMs("2026-11-29T10:00:00Z");
    const day2 = parseMs("2026-11-30T10:00:00Z");
    reservePass(
      { ...reservation, launch: "u1", reservedMicros: 2_000_000, at: day1 },
      path,
    );
    settlePass(
      {
        launch: "u1",
        costMicros: null,
        source: "unknown",
        model: "m",
        inputTokens: null,
        outputTokens: null,
        zone: "UTC",
        at: day1 + 60_000,
      },
      { ...reservation, launch: "u1", reservedMicros: 2_000_000 },
      path,
    );
    expect(
      reconcilePass(
        {
          launch: "u1",
          costMicros: 500_000,
          source: "priced",
          model: "m",
          inputTokens: 100,
          outputTokens: 50,
          zone: "UTC",
          at: day2,
        },
        { ...reservation, launch: "u1", reservedMicros: 2_000_000 },
        path,
      ),
    ).toBe(true);
    // Repeated correction does not overwrite the settled cost.
    expect(
      reconcilePass(
        {
          launch: "u1",
          costMicros: 9_999_999,
          source: "priced",
          model: "m",
          inputTokens: 1,
          outputTokens: 1,
          zone: "UTC",
          at: day2,
        },
        { ...reservation, launch: "u1", reservedMicros: 2_000_000 },
        path,
      ),
    ).toBe(true);
    expect(daySpend(ACCOUNT, "2026-11-29", path)).toMatchObject({
      spentMicros: 500_000,
      retainedMicros: 0,
      unknown: 0,
      passes: 1,
    });
    expect(daySpend(ACCOUNT, "2026-11-30", path).passes).toBe(0);
    expect(launchPass("u1", path)).toMatchObject({
      day: "2026-11-29",
      costMicros: 500_000,
      source: "priced",
      inputTokens: 100,
      outputTokens: 50,
    });

    // Ledger correction pairs with recordPassLedger idempotently.
    const ledgerAt = currentMs();
    recordPassLedger({
      launch: "u1",
      provider: "example",
      identity: ACCOUNT,
      action: "procedure",
      repository: "example-org/alpha",
      cost: { costMicros: null, source: "unknown", estimated: false },
      durationMs: 60_000,
      at: ledgerAt,
      caller: "procedure",
      path,
    });
    expect(
      reconcilePassLedger({
        launch: "u1",
        provider: "example",
        identity: ACCOUNT,
        action: "procedure",
        repository: "example-org/alpha",
        cost: { costMicros: 500_000, source: "priced", estimated: true },
        durationMs: 60_000,
        at: ledgerAt,
        caller: "procedure",
        path,
      }),
    ).toBe(true);
    expect(
      reconcilePassLedger({
        launch: "u1",
        provider: "example",
        identity: ACCOUNT,
        action: "procedure",
        repository: "example-org/alpha",
        cost: { costMicros: 500_000, source: "priced", estimated: true },
        durationMs: 60_000,
        at: ledgerAt,
        caller: "procedure",
        path,
      }),
    ).toBe(true);
    expect(
      ledgerReport({
        path,
        since: ledgerAt - 3_600_000,
        until: ledgerAt + 3_600_000,
      }).rows,
    ).toMatchObject([
      {
        requests: 1,
        cost: 500_000,
        unknownCost: 0,
        estimated: 1,
      },
    ]);
  } finally {
    closeDatabase(path);
    rmSync(root, { recursive: true, force: true });
  }
});
