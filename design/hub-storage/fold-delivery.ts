// Fold each accepted message kind into observation rows and confirmed
// charges. Payloads reach these functions only after schema validation.
import type { Database } from "bun:sqlite";

/** Fold a confirmed charge; the caller has verified account and attribution. */
export const CHARGE_FOLD = `INSERT INTO charge
    (p,provider,account_id,charge_id,revision,binding,work_id,occurred_ms,amount_micro,currency)
    VALUES ('work',?,?,?,?,?,?,?,?,?)
    ON CONFLICT(p,provider,account_id,charge_id) DO UPDATE SET
      conflicted=CASE WHEN excluded.revision>charge.revision AND excluded.binding=charge.binding
          AND excluded.work_id=charge.work_id AND excluded.currency=charge.currency
        THEN 0 ELSE 1 END,
      revision=excluded.revision, amount_micro=excluded.amount_micro, occurred_ms=excluded.occurred_ms
    WHERE excluded.revision>charge.revision OR
      (excluded.revision=charge.revision AND charge.conflicted=0 AND
        (excluded.amount_micro<>charge.amount_micro OR excluded.occurred_ms<>charge.occurred_ms OR
         excluded.binding<>charge.binding OR excluded.work_id<>charge.work_id OR excluded.currency<>charge.currency))`;

export interface ChargeKey {
  provider: string;
  accountId: string;
  chargeId: string;
}

interface HistoryEvent {
  eventId: string;
  revision: number;
  occurredAtMs: number;
  eventKind: string;
}
export interface Tracker {
  sourceInstanceId: string;
  itemId: string;
  sourceRevision: number;
  observedAtMs: number;
  state: string;
  closedAtMs?: number | null;
  deliveryHistory?: { coverage: string; events: HistoryEvent[] };
}
export interface Forge {
  sourceInstanceId: string;
  repo: string;
  prNumber: number;
  sourceRevision: number;
  observedAtMs: number;
  headSha: string;
  baseSha: string;
  state?: string;
  landed?: HistoryEvent;
  approvalEvidence?: {
    coverage: string;
    events: (HistoryEvent & { actorId: string })[];
  };
}
export interface Ci {
  sourceInstanceId: string;
  repo: string;
  provider: string;
  runId: string;
  runAttempt: number;
  headSha: string;
  checkName: string;
  sourceRevision: number;
  observedAtMs: number;
  status: string;
}
interface Charge extends ChargeKey {
  revision: number;
  amountMicros: number;
  currency: string;
  occurredAtMs: number;
}
export interface Result {
  workId: string;
  attempt: number;
  leaseId: string;
  resultKind: string;
  outcome: string;
  evidenceRevision: number;
  completedAtMs: number;
  runEvidence?: {
    runId: string;
    coverage: string;
    parentRunId?: string;
    charges?: Charge[];
    verification?: {
      checkId: string;
      attempt: number;
      revision: number;
      observedAtMs: number;
    }[];
  };
}

/** A pull's identity names its forge: repositories repeat across forges. */
export const pullId = (forge: string, repo: string, prNumber: number) =>
  `${forge}:${repo}#${prNumber}`;
export const tuple = (...parts: (string | number)[]) => JSON.stringify(parts);
export const chargeKey = (c: ChargeKey) =>
  tuple(c.provider, c.accountId, c.chargeId);

export type Row = Partial<{
  occurred: number | null;
  work: string;
  attempt: number;
  generation: number;
  host: string;
  run: string;
  parent: string;
  actor: string;
}> & {
  p: string;
  source: string;
  event: string;
  revision: number;
  binding: string;
  observed: number;
  coverage: string;
  details: unknown;
};
export type Observe = (row: Row) => void;

/** What a host report needs from the hub it lands in. */
export interface Fold {
  db: Database;
  epic: string;
  refused: Set<string>;
  attributed: ReadonlyMap<string, string>;
}

const historySummary = (
  events: readonly { eventId: string; revision: number }[],
) =>
  events
    .map(({ eventId, revision }) => ({ eventId, revision }))
    .sort((a, b) =>
      a.eventId < b.eventId
        ? -1
        : a.eventId > b.eventId
          ? 1
          : a.revision - b.revision,
    );

export function foldTracker(db: Database, o: Tracker, observe: Observe) {
  const p = `tracker:${o.sourceInstanceId}`;
  db.query(`INSERT INTO source_item(p,item,source_kind,source_state,family_revision,evidence_rev,presence,closed_ms)
    VALUES (?,?,'issue',?,'{}',?,'{}',?) ON CONFLICT(p,item) DO UPDATE SET
      source_state=excluded.source_state, evidence_rev=excluded.evidence_rev, closed_ms=excluded.closed_ms
    WHERE excluded.evidence_rev>source_item.evidence_rev`).run(
    p,
    o.itemId,
    o.state,
    o.sourceRevision,
    o.closedAtMs ?? null,
  );
  // A slice that is not complete can omit a later scope change, so the
  // newest observation's coverage decides whether the scope is known.
  observe({
    p,
    source: tuple("tracker", o.sourceInstanceId, o.itemId),
    event: tuple("historycov", o.itemId),
    revision: o.sourceRevision,
    binding: o.itemId,
    observed: o.observedAtMs,
    coverage: o.deliveryHistory?.coverage ?? "unknown",
    details: {
      coverage: o.deliveryHistory?.coverage ?? "unknown",
      events: historySummary(o.deliveryHistory?.events ?? []),
    },
  });
  for (const event of o.deliveryHistory?.events ?? [])
    observe({
      p,
      source: tuple("tracker", o.sourceInstanceId, o.itemId),
      event: tuple("history", event.eventId),
      revision: event.revision,
      binding: o.itemId,
      occurred: event.occurredAtMs,
      observed: o.observedAtMs,
      coverage: o.deliveryHistory?.coverage ?? "unknown",
      details: event,
    });
}

export function foldForge(db: Database, o: Forge, observe: Observe) {
  const p = `repo:${o.sourceInstanceId}:${o.repo}`;
  const pull = pullId(o.sourceInstanceId, o.repo, o.prNumber);
  db.query(`INSERT INTO source_item(p,item,source_kind,source_state,repo,pr_number,head_sha,base_sha,
      family_revision,evidence_rev,presence)
    VALUES (?,?,'pull',?,?,?,?,?,'{}',?,'{}') ON CONFLICT(p,item) DO UPDATE SET
      source_state=excluded.source_state, head_sha=excluded.head_sha, base_sha=excluded.base_sha,
      evidence_rev=excluded.evidence_rev
    WHERE excluded.evidence_rev>source_item.evidence_rev`).run(
    p,
    pull,
    o.state ?? null,
    o.repo,
    o.prNumber,
    o.headSha,
    o.baseSha,
    o.sourceRevision,
  );
  const row = {
    p,
    source: tuple("forge", o.sourceInstanceId, o.repo, o.prNumber),
    binding: pull,
    observed: o.observedAtMs,
  };
  if (o.landed)
    observe({
      ...row,
      event: tuple("landed", o.landed.eventId),
      revision: o.landed.revision,
      occurred: o.landed.occurredAtMs,
      coverage: "complete",
      // The merge keeps the head this observation saw, so its checks are
      // read for that head and never for a later one.
      details: { ...o.landed, headSha: o.headSha },
    });
  for (const event of o.approvalEvidence?.events ?? [])
    observe({
      ...row,
      event: tuple("approval", event.eventId),
      revision: event.revision,
      occurred: event.occurredAtMs,
      coverage: o.approvalEvidence?.coverage ?? "unknown",
      actor: event.actorId,
      details: event,
    });
  // Every observation reports its approval coverage. One without approval
  // evidence says nothing of the lifecycle, so it records unknown coverage
  // rather than leaving an older complete report in force.
  const coverage = o.approvalEvidence?.coverage ?? "unknown";
  observe({
    ...row,
    event: tuple("approvalcov", o.sourceInstanceId, o.repo, o.prNumber),
    revision: o.sourceRevision,
    coverage,
    details: {
      coverage,
      events: historySummary(o.approvalEvidence?.events ?? []),
    },
  });
}

export function foldCi(o: Ci, observe: Observe) {
  const identity = [o.provider, o.runId, o.checkName, o.runAttempt];
  const row: Row = {
    p: `repo:${o.sourceInstanceId}:${o.repo}`,
    source: tuple("ci", o.sourceInstanceId, o.repo),
    event: tuple(...identity),
    revision: o.sourceRevision,
    binding: o.repo,
    observed: o.observedAtMs,
    coverage: "unknown",
    details: { headSha: o.headSha, status: o.status },
  };
  observe(row);
  // Keep each distinct report's own time and head for as-of reads.
  observe({ ...row, event: tuple(...identity, o.headSha, o.status) });
}

type Evidence = Partial<NonNullable<Result["runEvidence"]>>;
type Run = Omit<Evidence, "charges" | "verification">;
type Base = Omit<Row, "event" | "revision" | "observed" | "details">;

/** Only the host holding the granted lease can report for an attempt. */
function grantedGeneration(hub: Fold, host: string, r: Result) {
  const granted = hub.db
    .query(
      `SELECT generation FROM attempt WHERE p='work' AND work_id=? AND attempt_no=? AND host_id=? AND lease_id=?`,
    )
    .get(r.workId, r.attempt, host, r.leaseId) as { generation: number } | null;
  return granted?.generation;
}

function foldChecks(
  r: Result,
  run: Run,
  checks: NonNullable<Evidence["verification"]>,
  row: Base,
  observe: Observe,
) {
  for (const check of checks)
    observe({
      ...row,
      event: tuple(
        "check",
        r.workId,
        r.attempt,
        run.runId ?? "",
        check.checkId,
        check.attempt,
      ),
      revision: check.revision,
      observed: check.observedAtMs,
      details: check,
    });
}

function foldCharges(
  hub: Fold,
  r: Result,
  run: Run,
  completedAtMs: number,
  charges: Charge[],
  row: Base,
  observe: Observe,
) {
  const fold = hub.db.query(CHARGE_FOLD);
  for (const charge of charges) {
    observe({
      ...row,
      // Each reporting attempt and run keeps its own observation of the
      // charge; the charge itself still folds once under its provider key.
      event: tuple(
        "charge",
        charge.provider,
        charge.accountId,
        charge.chargeId,
        r.workId,
        r.attempt,
        run.runId ?? "",
      ),
      revision: charge.revision,
      occurred: charge.occurredAtMs,
      observed: completedAtMs,
      details: charge,
    });
    // A reported charge is a claim until billing verification attributes it.
    const workId = hub.attributed.get(chargeKey(charge));
    if (workId)
      fold.run(
        charge.provider,
        charge.accountId,
        charge.chargeId,
        charge.revision,
        hub.epic,
        workId,
        charge.occurredAtMs,
        charge.amountMicros,
        charge.currency,
      );
  }
}

export function foldResult(
  hub: Fold,
  label: string,
  host: string,
  r: Result,
  observe: Observe,
) {
  const generation = grantedGeneration(hub, host, r);
  if (generation === undefined) {
    hub.refused.add(label);
    return;
  }
  const evidence: Evidence = r.runEvidence ?? {};
  const { charges = [], verification = [], ...run } = evidence;
  const row: Base = {
    p: "work",
    source: tuple("host", host),
    binding: hub.epic,
    work: r.workId,
    attempt: r.attempt,
    generation,
    host,
    coverage: run.coverage ?? "unknown",
    ...(run.runId ? { run: run.runId } : {}),
    ...(run.parentRunId ? { parent: run.parentRunId } : {}),
  };
  const { outcome, evidenceRevision, completedAtMs } = r;
  observe({
    ...row,
    event: tuple("result", r.workId, r.attempt, r.resultKind),
    revision: 1,
    occurred: completedAtMs,
    observed: completedAtMs,
    details: { outcome, evidenceRevision, completedAtMs, run },
  });
  foldChecks(r, run, verification, row, observe);
  foldCharges(hub, r, run, completedAtMs, charges, row, observe);
}
