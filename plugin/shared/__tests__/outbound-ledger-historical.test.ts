/** Corrections of procedure passes recorded by a copy that kept no row identity beside their idempotency key. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reservePass } from "../../../packages/harness/src/shared/outbound/provider-budget.ts";
import {
  reconcilePassLedger,
  recordPassLedger,
} from "../../../packages/harness/src/shared/outbound/provider-cost.ts";
import {
  ledgerReport,
  type LedgerRow,
  withOperation,
} from "../outbound/ledger.ts";
import { BUDGET_MIGRATIONS } from "../outbound/schema.ts";
import { closeDatabase, openDatabase } from "../records/db.ts";
import { currentMs } from "../time.ts";

const HOUR = 3_600_000;
let root: string;
let path: string;
let at: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jig-ledger-historical-"));
  path = join(root, "budget.sqlite");
  at = Math.floor(currentMs() / HOUR) * HOUR - HOUR + 60_000;
});
afterEach(() => {
  closeDatabase(path);
  rmSync(root, { recursive: true, force: true });
});

/** What every pass here is recorded and corrected with. */
function entry(launch: string) {
  return {
    launch,
    provider: "example",
    identity: "provider:example:0123456789ab",
    action: "procedure",
    repository: "example-org/alpha",
    durationMs: 500,
    at,
    caller: "procedure",
    path,
  };
}

/** Record a procedure pass of unknown cost under `operation`. */
function record(launch: string, operation: string): void {
  const pass = entry(launch);
  expect(
    reservePass(
      {
        launch,
        account: pass.identity,
        provider: pass.provider,
        stage: pass.action,
        item: null,
        repository: pass.repository,
        reservedMicros: 20_000,
        zone: "UTC",
        at,
      },
      path,
    ),
  ).toBe(true);
  const recorded = withOperation(operation, () =>
    recordPassLedger({
      ...pass,
      cost: { costMicros: null, source: "unknown", estimated: false },
    }),
  );
  expect(recorded).toBe(true);
}

/** Change one record in the database behind the ledger's back. */
function alter(sql: string, value: string): void {
  const db = new Database(path);
  const { changes } = db.run(sql, [value]);
  db.close();
  expect(changes).toBe(1);
}

/** Record a pass as a copy that kept no row identity did. */
function recordHistorical(launch: string, operation: string): void {
  record(launch, operation);
  alter("DELETE FROM outbound_cost_once_row WHERE key = ?", `pass:${launch}`);
}

function correct(launch: string): boolean {
  return reconcilePassLedger({
    ...entry(launch),
    cost: { costMicros: 10_000, source: "priced", estimated: true },
  });
}

function rows(): LedgerRow[] {
  return ledgerReport({ path, since: at - HOUR, until: at + HOUR }).rows;
}

test("corrects a historical pass whose hour holds only the Procedure operation", () => {
  recordHistorical("old", "Procedure");
  expect(correct("old")).toBe(true);
  expect(rows()).toMatchObject([
    {
      operation: "Procedure",
      requests: 1,
      cost: 10_000,
      unknownCost: 0,
      repositories: [{ cost: 10_000, unknownCost: 0 }],
    },
  ]);
});

// The names sort on either side of Procedure.
test.each(["Other", "Steward"])(
  "leaves another launch's Procedure charge when the historical pass counted under %s",
  (operation) => {
    recordHistorical("old", operation);
    record("unrelated", "Procedure");
    const before = rows();
    expect(before).toHaveLength(2);
    expect(correct("old")).toBe(false);
    expect(rows()).toEqual(before);
  },
);

test("counts a repository part that outlived its aggregate as another operation", () => {
  recordHistorical("old", "Other");
  record("unrelated", "Procedure");
  alter("DELETE FROM outbound_cost WHERE operation = ?", "Other");
  const before = rows();
  expect(before).toMatchObject([{ operation: "Procedure", unknownCost: 1 }]);
  expect(correct("old")).toBe(false);
  expect(rows()).toEqual(before);
});

test("refuses a historical pass whose hour holds only another operation", () => {
  recordHistorical("old", "Other");
  const before = rows();
  expect(correct("old")).toBe(false);
  expect(rows()).toEqual(before);
});

test("an earlier ledger writer's retention sweep also prunes row ownership", () => {
  record("old", "Procedure");
  closeDatabase(path);
  const earlier = openDatabase({
    path,
    // The schema before row ownership.
    migrations: BUDGET_MIGRATIONS.slice(
      0,
      BUDGET_MIGRATIONS.findIndex((m) =>
        m.sql.startsWith("CREATE TABLE outbound_cost_once_row "),
      ),
    ),
  });
  if (!earlier.ok) throw new Error(earlier.failure.reason);
  const owner = earlier.value.query(
    "SELECT key FROM outbound_cost_once_row WHERE key = ?",
  );
  expect(owner.get("pass:old")).toEqual({ key: "pass:old" });
  earlier.value
    .query("DELETE FROM outbound_cost_once WHERE at < ?")
    .run(at + 1);
  expect(owner.get("pass:old")).toBeNull();
});

test("an expired historical launch cannot change a later write to its old hour", () => {
  at -= 8 * 24 * HOUR;
  recordHistorical("old", "Other");
  expect(
    recordPassLedger({
      ...entry("sweep"),
      at: at + 7 * 24 * HOUR - 30_000,
      cost: { costMicros: 10, source: "priced", estimated: true },
    }),
  ).toBe(true);
  expect(rows()).toEqual([]);
  record("unrelated", "Procedure");
  const before = rows();
  expect(before).toMatchObject([{ operation: "Procedure", unknownCost: 1 }]);
  expect(correct("old")).toBe(true);
  expect(rows()).toEqual(before);
});
