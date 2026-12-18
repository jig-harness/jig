import type { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import failed from "../hub-protocol/fixtures/accepted/delivery-check.json";
import retry from "../hub-protocol/fixtures/accepted/delivery-retry.json";
import { CHARGE_FOLD } from "./fold-delivery.ts";

const [first, second] = [
  failed.payload.runEvidence.charges[0],
  retry.payload.runEvidence.charges[0],
];
type Bill = NonNullable<typeof first>;

interface Ledger {
  first: Bill;
  second: Bill;
  report(bill: Bill, binding?: string, workId?: string): number;
  subtotal(): unknown;
}

function ledgerOf(db: Database): Ledger {
  assert(first && second);
  // Only fold after authenticating the billing account and work binding.
  const fold = db.prepare(CHARGE_FOLD);
  return {
    first,
    second,
    report: (bill, binding = "scope", workId = "item") =>
      fold.run(
        bill.provider,
        bill.accountId,
        bill.chargeId,
        bill.revision,
        binding,
        workId,
        bill.occurredAtMs,
        bill.amountMicros,
        bill.currency,
      ).changes,
    subtotal: () =>
      db
        .query(
          "SELECT CASE WHEN max(conflicted)=0 THEN sum(amount_micro) END FROM charge WHERE binding='scope' AND work_id='item' AND currency='USD'",
        )
        .values()[0]?.[0],
  };
}

/** The cost total, given only when every expected run is verified and complete. */
function costGate({ subtotal }: Ledger) {
  // The trusted launch ledger supplies the expected set independently.
  const expected = [
    "earlier",
    failed.payload.runEvidence.runId,
    retry.payload.runEvidence.runId,
  ];
  // Separately require full, independently verified billing for each run.
  const verified = new Set([
    failed.payload.runEvidence.runId,
    retry.payload.runEvidence.runId,
  ]);
  const completeCost = (reports: Map<string, string>) =>
    verified.size === expected.length &&
    reports.size === expected.length &&
    expected.every((id) => verified.has(id) && reports.get(id) === "complete")
      ? subtotal()
      : null;
  return { verified, completeCost };
}

function checkCompleteness(ledger: Ledger) {
  const { first, second, report } = ledger;
  const { verified, completeCost } = costGate(ledger);
  const reports = new Map([
    [failed.payload.runEvidence.runId, failed.payload.runEvidence.coverage],
    [retry.payload.runEvidence.runId, retry.payload.runEvidence.coverage],
  ]);
  assert.equal(completeCost(new Map()), null);
  assert.equal(completeCost(reports), null);
  reports.set("earlier", "unknown");
  assert.equal(completeCost(reports), null);
  reports.set(failed.payload.runEvidence.runId, "complete");
  reports.delete("earlier");
  assert.equal(completeCost(reports), null);
  reports.set("earlier", "complete");
  assert.equal(completeCost(reports), null);
  // Only a separate, trusted confirmation of zero closes this hypothetical gap.
  assert.equal(
    report({ ...first, chargeId: "earlier-zero", amountMicros: 0 }),
    1,
  );
  verified.add("earlier");
  assert.equal(completeCost(new Map()), null);
  const missing = new Map(reports);
  missing.delete("earlier");
  assert.equal(completeCost(missing), null);
  missing.set("unknown-run", "complete");
  assert.equal(completeCost(missing), null);
  assert.equal(completeCost(new Map(reports).set("earlier", "partial")), null);
  assert.equal(completeCost(reports), 3_000_000);
  assert.equal(
    report(
      { ...second, chargeId: "other-work", amountMicros: 1_000_000 },
      "scope",
      "other-work",
    ),
    1,
  );
  assert.equal(completeCost(reports), 3_000_000);
  return () => completeCost(reports);
}

/** A contradictory verified report cannot silently move the charge. */
function checkConflicts(db: Database, ledger: Ledger, cost: () => unknown) {
  const { first, second, report, subtotal } = ledger;
  assert.equal(report({ ...first, revision: 2, currency: "EUR" }), 1);
  assert.equal(subtotal(), null);
  assert.equal(report({ ...first, revision: 3 }, "other"), 1);
  assert.equal(report({ ...first, revision: 4 }, "scope", "other-work"), 1);
  assert.equal(report({ ...first, revision: 3 }), 0);
  assert.equal(subtotal(), null);
  assert.deepEqual(
    db
      .query(
        "SELECT binding,work_id,currency FROM charge WHERE charge_id='charge1'",
      )
      .values(),
    [["scope", "item", "USD"]],
  );
  assert.equal(report({ ...first, revision: 5 }), 1);
  assert.equal(subtotal(), 3_000_000);
  assert.equal(report({ ...first, revision: 5, amountMicros: 5 }), 1);
  assert.equal(report(first), 0);
  assert.equal(cost(), null);
  const correction = { ...first, revision: 6, amountMicros: 1_500_000 };
  assert.equal(report(correction), 1);
  assert.equal(report(first), 0);
  assert.equal(report(correction), 0);
  assert.equal(subtotal(), 3_500_000);
  assert.equal(report({ ...first, accountId: "another" }), 1);
  assert.equal(subtotal(), 4_500_000);
  assert.throws(
    () => report({ ...second, revision: 2, amountMicros: -1 }),
    /CHECK constraint/,
  );
}

// Charge conflicts on the shared fold. Scope, merges, check receipts and
// retries replay in check-delivery.ts.
export function checkEvidence(db: Database): void {
  const ledger = ledgerOf(db);
  const { first, second, report, subtotal } = ledger;
  assert.equal(report(first), 1);
  assert.equal(report(first), 0);
  assert.equal(report(second), 1);
  assert.equal(subtotal(), 3_000_000);
  checkConflicts(db, ledger, checkCompleteness(ledger));
}
