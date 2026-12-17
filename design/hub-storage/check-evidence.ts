import type { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import failed from "../hub-protocol/fixtures/accepted/delivery-check.json";
import landed from "../hub-protocol/fixtures/accepted/delivery-merge.json";
import retry from "../hub-protocol/fixtures/accepted/delivery-retry.json";
import scope from "../hub-protocol/fixtures/accepted/delivery-scope.json";

function checkCharges(db: Database) {
  const [first] = failed.payload.runEvidence.charges;
  const [second] = retry.payload.runEvidence.charges;
  assert(first && second);
  // Only fold after authenticating the billing account and work binding.
  const fold = db.prepare(`INSERT INTO charge
    (p,provider,account_id,charge_id,revision,binding,work_id,occurred_ms,amount_micro,currency)
    VALUES ('work',?,?,?,?,?,'item',?,?,?)
    ON CONFLICT(p,provider,account_id,charge_id) DO UPDATE SET
      conflicted=CASE WHEN excluded.revision=charge.revision THEN 1 ELSE 0 END,
      revision=excluded.revision, amount_micro=excluded.amount_micro, occurred_ms=excluded.occurred_ms
    WHERE excluded.binding=charge.binding AND excluded.work_id=charge.work_id
      AND excluded.currency=charge.currency AND (excluded.revision>charge.revision OR
        (excluded.revision=charge.revision AND charge.conflicted=0 AND
          (excluded.amount_micro<>charge.amount_micro OR excluded.occurred_ms<>charge.occurred_ms)))`);
  const report = (bill: typeof first, binding = "scope") =>
    fold.run(
      bill.provider,
      bill.accountId,
      bill.chargeId,
      bill.revision,
      binding,
      bill.occurredAtMs,
      bill.amountMicros,
      bill.currency,
    ).changes;
  const subtotal = () =>
    db
      .query(
        "SELECT CASE WHEN max(conflicted)=0 THEN sum(amount_micro) END FROM charge WHERE binding='scope' AND currency='USD'",
      )
      .values()[0]?.[0];
  assert.equal(report(first), 1);
  assert.equal(report(first), 0);
  assert.equal(report(second), 1);
  assert.equal(subtotal(), 3_000_000);
  // A known subtotal cannot establish a full cost with a missing bill.
  const completeCost = (reports: string[]) =>
    reports.every((coverage) => coverage === "complete") ? subtotal() : null;
  assert.equal(
    completeCost([
      "unknown",
      failed.payload.runEvidence.coverage,
      retry.payload.runEvidence.coverage,
    ]),
    null,
  );
  assert.equal(report({ ...first, amountMicros: 5 }), 1);
  assert.equal(report(first), 0);
  assert.equal(completeCost(["complete"]), null);
  const correction = { ...first, revision: 2, amountMicros: 1_500_000 };
  assert.equal(report(correction, "other"), 0);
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

function checkCommitment() {
  const [issue] = scope.payload.observations;
  const [pull] = landed.payload.observations;
  assert(issue);
  assert(pull);
  const [start, original, latest] = issue.deliveryHistory.events;
  assert(start);
  assert(original?.requiredPulls);
  assert(latest?.requiredPulls);
  assert.equal(start.state, "Todo");
  assert.deepEqual(original.requiredPulls, [
    {
      forgeId: pull.sourceInstanceId,
      repo: pull.repo,
      prNumber: pull.prNumber,
    },
  ]);
  assert.equal(latest.requiredPulls.length, 2);
  assert.equal(pull.landed.occurredAtMs - start.occurredAtMs, 3_600_000);
  assert.notEqual(pull.landed.afterSha, pull.headSha);
}

export function checkEvidence(db: Database): void {
  checkCharges(db);
  checkCommitment();
  const receipt = db.prepare(`INSERT INTO observation
    (p,source,event_id,revision,binding,observed_ms,coverage,work_id,attempt_no,host_id,run_id,details)
    VALUES ('work','host',?,?,'scope',?,?,?,?,'h',?,?)`);
  function record({ payload }: typeof failed) {
    const run = payload.runEvidence;
    const [check] = run.verification;
    assert(check);
    const key = JSON.stringify([
      payload.workId,
      payload.attempt,
      run.runId,
      check.checkId,
      check.attempt,
    ]);
    receipt.run(
      key,
      check.revision,
      check.observedAtMs,
      run.coverage,
      payload.workId,
      payload.attempt,
      run.runId,
      JSON.stringify(check),
    );
  }
  record(failed);
  assert.throws(() => record(failed), /UNIQUE constraint/);
  record(retry);
  assert.deepEqual(
    db
      .query(`SELECT coverage,occurred_ms,json_extract(details,'$.outcome')
    FROM observation WHERE p='work' ORDER BY attempt_no`)
      .values(),
    [
      ["partial", null, "failed"],
      ["complete", null, "passed"],
    ],
  );
}
