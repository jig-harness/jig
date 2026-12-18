import type { Database } from "bun:sqlite";
import { EVENT_FAMILIES } from "./families.ts";
import { strict as assert } from "node:assert";
import { checkApprovalLifecycles } from "../../tools/design/hub-approval-evidence.ts";
import dismissed from "../hub-protocol/fixtures/accepted/approval-dismissed.json";
import lifecycle from "../hub-protocol/fixtures/accepted/approval-lifecycle.json";
import none from "../hub-protocol/fixtures/accepted/approval-none.json";
import stale from "../hub-protocol/fixtures/accepted/approval-stale.json";
import unavailable from "../hub-protocol/fixtures/accepted/approval-unavailable.json";

type Pull =
  | (typeof lifecycle.payload.observations)[number]
  | (typeof dismissed.payload.observations)[number];

export function checkApprovals(db: Database): void {
  const [empty] = none.payload.observations;
  const [partial] = stale.payload.observations;
  const [revoked] = dismissed.payload.observations;
  const [latest] = lifecycle.payload.observations;
  const [gap] = unavailable.payload.observations;
  assert(empty);
  assert(partial);
  assert(revoked);
  assert(latest);
  assert(gap);
  const approved = {
    ...revoked,
    sourceRevision: 5,
    observedAtMs: 5100,
    approvalEvidence: {
      baseRef: revoked.approvalEvidence.baseRef,
      coverage: "complete",
      forgeDecision: "approved",
      events: revoked.approvalEvidence.events.slice(0, -1),
    },
  };
  const apply = confirmedSource(db);
  const current = (now: number) =>
    db
      .query(`SELECT evidence_rev,approval_coverage,
    CASE WHEN approval_expires>? THEN forge_decision END
    FROM source_item WHERE p='repo:r' AND item='pull1'`)
      .values(now)[0];
  assert.deepEqual(current(0), [1, null, null]);
  apply(empty);
  assert.deepEqual(current(800), [2, "complete", "none"]);
  apply(partial);
  assert.deepEqual(current(3100), [3, "partial", "changes-requested"]);
  apply(approved);
  assert.deepEqual(current(5100), [4, "complete", "approved"]);
  db.exec("UPDATE source_item SET readiness_expires=9000 WHERE p='repo:r'");
  apply(revoked);
  assert.throws(
    () => apply({ ...approved, sourceRevision: 6 }),
    /source conflict/,
  );
  apply(revoked);
  apply(approved);
  assert.deepEqual(current(6100), [5, "complete", "review-required"]);
  assert.deepEqual(
    db
      .query(`SELECT readiness_expires FROM source_item WHERE p='repo:r'`)
      .values(),
    [[null]],
  );
  // A newer envelope cannot undo the dismissal by silently omitting it.
  apply({ ...approved, sourceRevision: 7, observedAtMs: 7100 });
  assert.deepEqual(current(7100), [6, "unknown", null]);
  const history = latest.approvalEvidence;
  apply({
    ...latest,
    approvalEvidence: { ...history, events: history.events.toReversed() },
  });
  assert.deepEqual(current(9100), [7, "complete", "approved"]);
  assert.deepEqual(current(609100), [7, "complete", null]);
  for (const change of [
    "forge_decision='unavailable'",
    "approval_expires=609101",
    "approval_coverage=NULL",
    "approval_base_ref=NULL",
    "head_sha=NULL",
  ]) {
    assert.throws(
      () => db.exec(`UPDATE source_item SET ${change} WHERE p='repo:r'`),
      /CHECK constraint/,
    );
  }
  const [first] = history.events;
  assert(first?.requestId);
  const change = (revision: number, event: typeof first) =>
    apply({
      ...latest,
      sourceRevision: revision,
      observedAtMs: revision * 1000 + 100,
      approvalEvidence: {
        ...history,
        events: [event, ...history.events.slice(1)],
      },
    });
  assert.throws(() => change(10, { ...first, occurredAtMs: 1 }), /conflict/);
  assert.throws(
    () => change(10, { ...first, revision: 2, actorId: "other" }),
    /conflict/,
  );
  apply(gap);
  assert.deepEqual(current(10100), [8, "unknown", null]);
  change(11, { ...first, revision: 2, occurredAtMs: 900 });
  assert.deepEqual(current(11100), [9, "complete", "approved"]);
  apply({ ...latest, sourceRevision: 12, observedAtMs: 12100 });
  assert.deepEqual(current(12100), [10, "unknown", null]);
  assert.deepEqual(
    db
      .query(
        "SELECT count(*), count(DISTINCT event_id) FROM observation WHERE p='repo:r'",
      )
      .values(),
    [[10, 9]],
  );
  assert.deepEqual(
    db
      .query(
        "SELECT count(*) FROM invalidation WHERE p='repo:r' AND applied_ms IS NULL",
      )
      .values(),
    [[9]],
  );
  // A valid fragment in isolation can disagree with a retained submission.
  const withdrawn = history.events.find(
    (event) => event.action === "dismissed",
  );
  assert(withdrawn);
  const fragment = (
    sourceRevision: number,
    event: (typeof history.events)[number],
  ) =>
    apply({
      ...latest,
      sourceRevision,
      observedAtMs: sourceRevision * 1000 + 100,
      approvalEvidence: { ...history, coverage: "partial", events: [event] },
    });
  fragment(13, { ...withdrawn, revision: 2, occurredAtMs: 4500 });
  assert.deepEqual(current(13100), [11, "unknown", null]);
  fragment(14, { ...withdrawn, revision: 3 });
  assert.deepEqual(current(14100), [12, "partial", "approved"]);
  fragment(15, { ...first, eventId: "another", revision: 1 });
  assert.deepEqual(current(15100), [13, "unknown", null]);
}

// Fold across slices in this small fixture. A production adapter must
// index the affected identities and preserve gaps across retention.
function disputedHistory(db: Database, evidence: Pull["approvalEvidence"]) {
  const rows = db
    .query<{ details: string }, []>(`SELECT details FROM (
    SELECT details,row_number() OVER (PARTITION BY event_id ORDER BY revision DESC) AS rank
    FROM observation WHERE p='repo:r' AND source='forge:pull1:review'
  ) WHERE rank=1`)
    .all();
  const complete = evidence.coverage === "complete";
  if (complete && rows.length !== evidence.events.length) return true;
  const conflicts: { rule: string; message: string }[] = [];
  checkApprovalLifecycles(
    rows.map(({ details }) => JSON.parse(details)),
    complete,
    conflicts,
  );
  return conflicts.length > 0;
}

function eventRecorder(db: Database) {
  const previous = db.prepare<{ revision: number; details: string }, [string]>(
    `SELECT revision,details FROM observation WHERE p='repo:r' AND source='forge:pull1:review'
     AND event_id=? ORDER BY revision DESC LIMIT 1`,
  );
  const save = db.prepare(`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,external_actor_id,details)
    VALUES ('repo:r','forge:pull1:review',?,?,'pull1',?,?,?,?,?)`);
  return ({ approvalEvidence: evidence, observedAtMs }: Pull) => {
    let disputed = false;
    for (const event of evidence.events) {
      const old = previous.get(event.eventId);
      if (old) {
        const body = JSON.parse(old.details);
        if (event.revision === old.revision)
          assert.deepEqual(body, event, "event conflict");
        assert.deepEqual(
          {
            ...body,
            revision: event.revision,
            occurredAtMs: event.occurredAtMs,
          },
          event,
          "identity conflict",
        );
        if (old.revision > event.revision) disputed = true;
        if (old.revision >= event.revision) continue;
      }
      save.run(
        event.eventId,
        event.revision,
        event.occurredAtMs,
        observedAtMs,
        evidence.coverage,
        event.actorId ?? null,
        JSON.stringify(event),
      );
    }
    return disputed || disputedHistory(db, evidence);
  };
}

// Model one authenticated, independently confirmed source after validation
// and batch replay checks. Here repo:r and pull1 encode the fixture target.
function confirmedSource(db: Database) {
  const prior = db.prepare<{ revision: number; body: string }, []>(
    `SELECT revision,body FROM event_record WHERE p='repo:r' AND family='${EVENT_FAMILIES.approval.name}'
     AND entity='pull1' ORDER BY revision DESC LIMIT 1`,
  );
  const recordEvents = eventRecorder(db);
  const update =
    db.prepare(`UPDATE source_item SET head_sha=?,base_sha=?,approval_base_ref=?,approval_rev=?,
    approval_observed_ms=?,approval_expires=?,approval_coverage=?,forge_decision=?,
    evidence_rev=evidence_rev+1,readiness_expires=NULL
    WHERE p='repo:r' AND item='pull1'`);
  db.exec("INSERT INTO source_fence VALUES ('repo:r','pull1',0)");
  return db.transaction((pull: Pull) => {
    const { approvalEvidence: evidence, sourceRevision, observedAtMs } = pull;
    const last = prior.get();
    if (last && last.revision >= sourceRevision) {
      if (last.revision === sourceRevision)
        assert.deepEqual(JSON.parse(last.body), pull, "source conflict");
      return;
    }
    const disputed = recordEvents(pull);
    db.run(
      `INSERT INTO event_record VALUES ('repo:r','${EVENT_FAMILIES.approval.name}','pull1',?,'pull1',?,?)`,
      [sourceRevision, observedAtMs, JSON.stringify(pull)],
    );
    const deadline =
      !disputed && evidence.forgeDecision !== "unavailable"
        ? observedAtMs + 600000
        : null;
    update.run(
      pull.headSha,
      pull.baseSha,
      evidence.baseRef,
      sourceRevision,
      observedAtMs,
      deadline,
      disputed ? "unknown" : evidence.coverage,
      evidence.forgeDecision,
    );
    db.exec(`UPDATE source_fence SET latest=latest+1 WHERE p='repo:r' AND target='pull1';
      INSERT INTO invalidation SELECT p,target,latest,'{"refresh":"approval"}',NULL
      FROM source_fence WHERE p='repo:r' AND target='pull1'`);
  });
}
