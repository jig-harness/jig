/**
 * Writing one parsed record as an immutable fact. Every write is
 * idempotent: the same content again creates nothing, and different content
 * under the same key is a `conflict`, the first stands. No state is kept
 * here; later records never edit earlier ones, so the order they arrive in
 * cannot matter. A record that refers to something the store does not hold
 * (a mistyped key, or a fact that arrived early) is refused with nothing
 * written, so it is never kept where no report would show it; delivering it
 * again later gives the same store. The caller runs this inside one write
 * transaction.
 */
import type { Database } from "bun:sqlite";
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { outcomeRecordKey } from "../../outcome-check/handoff.ts";
import { parseHandoff } from "../../outcome-check/record.ts";
import {
  stored,
  type StoredDisposition,
  type StoredFinding,
  type StoredSettlement,
} from "./facts.ts";
import {
  digestOf,
  findingId,
  normalizeRepository,
  normalizeScope,
  sha256Hex,
} from "./identity.ts";
import type {
  BundleRecord,
  DispositionRecord,
  InterventionRecord,
  ParsedRecord,
  RecheckRecord,
  ReconciliationRecord,
  ReservationRecord,
  RevisitRecord,
  SettlementRecord,
  StudyRecord,
} from "./records.ts";

export type IngestCode =
  | "conflict"
  | "unknown-study"
  | "unknown-case"
  | "unknown-evidence"
  | "unreserved-attempt"
  | "impossible-time"
  | "scope-mismatch"
  | "unknown-observation"
  | "unknown-finding"
  | "unknown-intervention"
  | "wrong-repository";

export interface RecordResult {
  type: ParsedRecord["type"];
  /** The study id, the intervention or decision key, or the content digest of the record. */
  id: string;
  /** Whether this call stored something new. */
  created: boolean;
  /** A settlement's report digest: what the judge's `checkReportDigest` names. */
  reportDigest?: string | null;
}

type Result = Outcome<RecordResult, IngestCode>;

function created(
  type: ParsedRecord["type"],
  id: string,
  isNew: boolean,
): Result {
  return ok({ type, id, created: isNew });
}

/** Whether the last statement inserted a row. */
function inserted(db: Database): boolean {
  return (db.query("SELECT changes() AS n").get() as { n: number }).n > 0;
}

/** The study id: the digest of its content without the seal time. */
export function studyId(record: StudyRecord): string {
  const { sealedAt: _sealedAt, ...content } = record;
  return digestOf({
    ...content,
    repository: normalizeRepository(record.repository),
  });
}

/** Keep a study once. Copies that differ only in seal time are one study, sealed at the earliest. */
function putStudy(
  db: Database,
  record: StudyRecord,
  repository: string,
): Result {
  if (normalizeRepository(record.repository) !== repository)
    return failed(
      "wrong-repository",
      `this store holds ${repository}, not ${record.repository}`,
    );
  const id = studyId(record);
  db.query(
    `INSERT INTO studies (id, sealed_at, body) VALUES (?, ?, ?)
     ON CONFLICT (id) DO UPDATE
     SET sealed_at = excluded.sealed_at, body = excluded.body
     WHERE excluded.sealed_at < studies.sealed_at`,
  ).run(id, record.sealedAt, JSON.stringify(record));
  return created("study", id, inserted(db));
}

interface HeldBundle {
  at: string;
  first_at: string;
  content: string | null;
  expired_at: string | null;
  content_first_at: string | null;
}

interface ExpiryHorizon {
  expired_through: string | null;
  expired_at: string | null;
}

type BundleText = Pick<BundleRecord, "study" | "digest" | "at" | "content">;

function isStaleAt(horizon: ExpiryHorizon, instant: string): boolean {
  return horizon.expired_through !== null && instant <= horizon.expired_through;
}

/**
 * Earliest instant at which a live bundle's bytes count as present, or null
 * when the resulting row is expired. A pre-cutoff arrival never lowers an
 * existing post-cutoff availability instant.
 */
function nextContentFirstAt(
  held: HeldBundle | null,
  horizon: ExpiryHorizon,
  textAt: string,
  resultAt: string,
): string | null {
  if (isStaleAt(horizon, resultAt)) return null;
  const current =
    held === null || held.content === null ? null : held.content_first_at;
  if (current === null) return resultAt;
  return !isStaleAt(horizon, textAt) && textAt < current ? textAt : current;
}

function writeFreshBundle(
  db: Database,
  text: BundleText,
  held: HeldBundle | null,
  horizon: ExpiryHorizon,
  damaged: boolean,
): true {
  if (damaged)
    db.query("DELETE FROM bundle_contents WHERE study = ? AND digest = ?").run(
      text.study,
      text.digest,
    );
  const at = damaged && held !== null && held.at > text.at ? held.at : text.at;
  const firstAt =
    held !== null && held.first_at < text.at ? held.first_at : text.at;
  const stale = isStaleAt(horizon, at);
  db.query(
    `INSERT INTO bundle_contents (study, digest, at, first_at, size, content, expired_at, content_first_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    text.study,
    text.digest,
    at,
    firstAt,
    Buffer.byteLength(text.content),
    stale ? null : text.content,
    stale ? horizon.expired_at : null,
    nextContentFirstAt(held, horizon, text.at, at),
  );
  return true;
}

function updatedContentFirstAt(
  held: HeldBundle,
  horizon: ExpiryHorizon,
  textAt: string,
  at: string,
  newer: boolean,
  content: string | null,
): string | null {
  if (content === null) return null;
  if (newer) return nextContentFirstAt(held, horizon, textAt, at);
  if (
    held.content_first_at !== null &&
    !isStaleAt(horizon, textAt) &&
    textAt < held.content_first_at
  )
    return textAt;
  return held.content_first_at;
}

function updateHeldBundle(
  db: Database,
  text: BundleText,
  held: HeldBundle,
  horizon: ExpiryHorizon,
): boolean {
  const newer = text.at > held.at;
  const at = newer ? text.at : held.at;
  let firstAt = held.first_at;
  if (text.at < firstAt) firstAt = text.at;
  const stale = isStaleAt(horizon, at);
  let content = held.content;
  let expiredAt = held.expired_at;
  if (newer) {
    content = stale ? null : text.content;
    expiredAt = stale ? horizon.expired_at : null;
  }
  const contentFirstAt = updatedContentFirstAt(
    held,
    horizon,
    text.at,
    at,
    newer,
    content,
  );
  if (
    at === held.at &&
    firstAt === held.first_at &&
    contentFirstAt === held.content_first_at
  )
    return false;
  db.query(
    `UPDATE bundle_contents
     SET at = ?, first_at = ?, content = ?, expired_at = ?, content_first_at = ?
     WHERE study = ? AND digest = ?`,
  ).run(
    at,
    firstAt,
    content,
    expiredAt,
    contentFirstAt,
    text.study,
    text.digest,
  );
  return true;
}

/**
 * Keep one text of a study. Records that share a text share its row, retained
 * for the latest of them whichever arrived first and known from the earliest.
 * A record dated at or before an expiry's cutoff never brings bytes with it,
 * however late it arrives; a later one does, live only from its own time so
 * views before it still see the expired copy as expired. A replay repairs a
 * damaged copy.
 */
function keepText(db: Database, text: BundleText): boolean {
  const held = db
    .query(
      "SELECT at, first_at, content, expired_at, content_first_at FROM bundle_contents WHERE study = ? AND digest = ?",
    )
    .get(text.study, text.digest) as HeldBundle | null;
  const horizon = db
    .query("SELECT expired_through, expired_at FROM store_meta")
    .get() as ExpiryHorizon;
  const damaged =
    held?.content != null && sha256Hex(held.content) !== text.digest;
  if (held === null || damaged)
    return writeFreshBundle(db, text, held, horizon, damaged);
  return updateHeldBundle(db, text, held, horizon);
}

function putBundle(db: Database, record: BundleRecord): Result {
  const known = db
    .query("SELECT 1 FROM studies WHERE id = ?")
    .get(record.study);
  if (known === null)
    return failed("unknown-study", `no study ${record.study}`);
  return created("bundle", record.digest, keepText(db, record));
}

function studyOf(db: Database, id: string): StudyRecord | null {
  const row = db.query("SELECT body FROM studies WHERE id = ?").get(id) as {
    body: string;
  } | null;
  return row === null ? null : stored<StudyRecord>(row.body);
}

type AttemptRecord =
  | ReservationRecord
  | SettlementRecord
  | ReconciliationRecord;

/** The manifest input ids of the attempt's case, or the refusal. */
function caseInputs(
  db: Database,
  record: AttemptRecord,
): Outcome<Set<string>, IngestCode> {
  const study = studyOf(db, record.study);
  if (study === null)
    return failed("unknown-study", `no study ${record.study}`);
  const found = study.cases.find(
    (item) => item.instance === record.instance && item.case === record.case,
  );
  if (found === undefined)
    return failed(
      "unknown-case",
      `the study has no case ${record.instance}/${record.case}`,
    );
  return ok(new Set(found.inputs.map((input) => input.id)));
}

type AttemptTable = "reservations" | "settlements" | "reconciliations";

const ATTEMPT_COLUMNS =
  "study, instance, case_id, arm, number, input_digest, body";

/** Insert an attempt-keyed row once; the same content again is a no-op, other content a conflict. */
function putAttemptRow(
  db: Database,
  table: AttemptTable,
  record: AttemptRecord,
  body: unknown,
  inputDigest: string,
): Result {
  const key = [
    record.study,
    record.instance,
    record.case,
    record.arm,
    record.number,
  ];
  const existing = attemptRow(db, table, record);
  const id = key.join("|");
  if (existing !== null)
    return existing.input_digest === inputDigest
      ? created(record.type, id, false)
      : failed(
          "conflict",
          `${record.type} for ${id} already holds a different result; the first stands`,
        );
  db.query(
    `INSERT INTO ${table} (${ATTEMPT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(...key, inputDigest, JSON.stringify(body));
  return created(record.type, id, true);
}

type AttemptKey = Pick<
  AttemptRecord,
  "study" | "instance" | "case" | "arm" | "number"
>;

/** One attempt's row in `table`, or null. */
function attemptRow(
  db: Database,
  table: AttemptTable,
  key: AttemptKey,
): { input_digest: string; body: string } | null {
  return db
    .query(
      `SELECT input_digest, body FROM ${table} WHERE study = ? AND instance = ? AND case_id = ? AND arm = ? AND number = ?`,
    )
    .get(key.study, key.instance, key.case, key.arm, key.number) as {
    input_digest: string;
    body: string;
  } | null;
}

/** An attempt is reserved before it is sent, so a result without one is refused. */
function reservedInputs(
  db: Database,
  record: SettlementRecord | ReconciliationRecord,
): Outcome<Set<string>, IngestCode> {
  const inputs = caseInputs(db, record);
  if (!inputs.ok) return inputs;
  const row = attemptRow(db, "reservations", record);
  const name = `${record.arm} attempt ${record.number} of ${record.instance}/${record.case}`;
  if (row === null)
    return failed("unreserved-attempt", `${name} was never reserved`);
  const { startedAt } = stored<ReservationRecord>(row.body);
  const at = record.type === "settlement" ? record.finishedAt : record.at;
  return at < startedAt
    ? failed("impossible-time", `${name} started later, at ${startedAt}`)
    : inputs;
}

function putReservation(db: Database, record: ReservationRecord): Result {
  const inputs = caseInputs(db, record);
  if (!inputs.ok) return inputs;
  const study = db
    .query("SELECT sealed_at FROM studies WHERE id = ?")
    .get(record.study) as { sealed_at: string };
  if (record.startedAt < study.sealed_at)
    return failed(
      "impossible-time",
      `the attempt starts before its study was sealed at ${study.sealed_at}`,
    );
  return putAttemptRow(db, "reservations", record, record, digestOf(record));
}

function putReconciliation(db: Database, record: ReconciliationRecord): Result {
  const inputs = reservedInputs(db, record);
  if (!inputs.ok) return inputs;
  return putAttemptRow(db, "reconciliations", record, record, digestOf(record));
}

/** Keep the long text of a report as bundles and the structure with digests. */
function structured(
  db: Database,
  record: SettlementRecord,
  inputs: Set<string>,
): Outcome<
  { findings: StoredFinding[]; dispositions: StoredDisposition[] },
  IngestCode
> {
  const report = record.report ?? undefined;
  const findings: StoredFinding[] = [];
  const dispositions: StoredDisposition[] = [];
  if (report === undefined) return ok({ findings, dispositions });
  const keep = (text: string): string => {
    const digest = sha256Hex(text);
    keepText(db, {
      study: record.study,
      digest,
      at: record.finishedAt,
      content: text,
    });
    return digest;
  };
  const references = (ids: string[]) => ids.every((id) => inputs.has(id));
  const reported = "findings" in report ? report.findings : report.additions;
  for (const item of reported) {
    if (!references(item.evidence))
      return failed(
        "unknown-evidence",
        `finding ${item.id} cites evidence outside the case's manifest`,
      );
    findings.push({
      id: item.id,
      kind: item.kind,
      scope: item.scope,
      cause: item.cause,
      evidence: item.evidence,
      claimDigest: keep(item.claim),
      recommendationDigest: keep(item.recommendation),
    });
  }
  if ("dispositions" in report)
    for (const item of report.dispositions) {
      if (!references(item.evidence))
        return failed(
          "unknown-evidence",
          `disposition ${item.id} cites evidence outside the case's manifest`,
        );
      dispositions.push({
        id: item.id,
        decision: item.decision,
        evidence: item.evidence,
        reasonDigest: keep(item.reason),
      });
    }
  return ok({ findings, dispositions });
}

function putSettlement(db: Database, record: SettlementRecord): Result {
  const inputs = reservedInputs(db, record);
  if (!inputs.ok) return inputs;
  const report = record.report ?? null;
  const checkReportDigest = record.checkReportDigest ?? null;
  // An optional field left out means what null means, so it digests the same.
  const inputDigest = digestOf({ ...record, report, checkReportDigest });
  const reportDigest = report === null ? null : digestOf(report);
  const store = (body: unknown): Result => {
    const row = putAttemptRow(db, "settlements", record, body, inputDigest);
    return row.ok ? ok({ ...row.value, reportDigest }) : row;
  };
  // A replay stores nothing, so it never restores bytes an expiry removed.
  if (attemptRow(db, "settlements", record) !== null) return store({});
  const kept = structured(db, record, inputs.value);
  if (!kept.ok) return kept;
  const body: StoredSettlement = {
    study: record.study,
    instance: record.instance,
    case: record.case,
    arm: record.arm,
    number: record.number,
    outcome: record.outcome,
    reason: record.reason,
    finishedAt: record.finishedAt,
    elapsedMs: record.elapsedMs,
    chargeMicroUsd: record.chargeMicroUsd,
    reportStatus: report === null ? null : report.status,
    reportDigest,
    checkReportDigest,
    findings: kept.value.findings,
    dispositions: kept.value.dispositions,
  };
  return store(body);
}

/** The intervention key: the finding and the outcome record's key. */
export function interventionKey(record: InterventionRecord): string {
  const handoff = parseHandoff({
    version: 1,
    intervention: record.intervention,
    goal: record.goal,
  });
  const { repository } = handoff.intervention;
  const key = outcomeRecordKey({
    ...handoff.intervention,
    repository: normalizeRepository(repository),
  });
  return `${record.finding}|${key}`;
}

function putEvent(
  db: Database,
  type: ParsedRecord["type"],
  id: string,
  record: ParsedRecord,
): Result {
  const inputDigest = digestOf(record);
  const existing = db
    .query("SELECT input_digest FROM events WHERE id = ?")
    .get(id) as {
    input_digest: string;
  } | null;
  if (existing !== null)
    return existing.input_digest === inputDigest
      ? created(type, id, false)
      : failed(
          "conflict",
          `${type} ${id} already holds different content; the first stands`,
        );
  db.query(
    "INSERT INTO events (id, kind, input_digest, body) VALUES (?, ?, ?, ?)",
  ).run(id, type, inputDigest, JSON.stringify(record));
  return created(type, id, true);
}

/** Each finding a settlement reported, by its local id, with its identity. */
function reportedBy(
  repository: string,
  body: string,
): Map<string, { id: string; scope: string }> {
  const settlement = stored<StoredSettlement>(body);
  return new Map(
    settlement.findings.map((item) => [
      item.id,
      {
        id: findingId(repository, settlement.instance, item.scope, item.cause),
        scope: normalizeScope(item.scope),
      },
    ]),
  );
}

/** The normalized scope of a finding a settled attempt reported, or null. */
function observedScope(
  db: Database,
  repository: string,
  finding: string,
): string | null {
  const rows = db.query("SELECT body FROM settlements").all() as {
    body: string;
  }[];
  for (const row of rows)
    for (const item of reportedBy(repository, row.body).values())
      if (item.id === finding) return item.scope;
  return null;
}

function putDisposition(
  db: Database,
  record: DispositionRecord,
  repository: string,
): Result {
  const row = attemptRow(db, "settlements", record.observation);
  const reported =
    row === null
      ? undefined
      : reportedBy(repository, row.body).get(record.observation.finding);
  if (row === null || reported?.id !== record.finding)
    return failed(
      "unknown-observation",
      `no settled attempt reported ${record.finding} as ${record.observation.finding}`,
    );
  const { finishedAt } = stored<StoredSettlement>(row.body);
  if (record.date < finishedAt)
    return failed(
      "impossible-time",
      `the decision is dated before its observation ended, at ${finishedAt}`,
    );
  // One decision an instant, or nothing would say which of two stands.
  return putEvent(
    db,
    record.type,
    `${record.finding}|${record.type}|${record.date}`,
    record,
  );
}

function aboutFinding(
  db: Database,
  record: InterventionRecord | RevisitRecord,
  repository: string,
  id: string,
): Result {
  const scope = observedScope(db, repository, record.finding);
  if (scope === null)
    return failed(
      "unknown-finding",
      `no settled attempt reported ${record.finding}`,
    );
  if (
    record.type === "intervention" &&
    normalizeRepository(record.intervention.repository) !== repository
  )
    return failed(
      "wrong-repository",
      `this store holds ${repository}, not ${record.intervention.repository}`,
    );
  // No recheck could match both scopes, and an intervention is never edited.
  if (
    record.type === "intervention" &&
    normalizeScope(record.goal.scope) !== scope
  )
    return failed(
      "scope-mismatch",
      `the goal's scope is not the finding's, ${scope}`,
    );
  return putEvent(db, record.type, id, record);
}

function putRecheck(db: Database, record: RecheckRecord): Result {
  const known = db
    .query("SELECT 1 FROM events WHERE kind = 'intervention' AND id = ?")
    .get(record.intervention);
  return known === null
    ? failed("unknown-intervention", `no intervention ${record.intervention}`)
    : putEvent(db, record.type, digestOf(record), record);
}

/** Store one parsed record in the open write transaction. */
export function ingest(
  db: Database,
  record: ParsedRecord,
  repository: string,
): Result {
  switch (record.type) {
    case "study":
      return putStudy(db, record, repository);
    case "bundle":
      return putBundle(db, record);
    case "reservation":
      return putReservation(db, record);
    case "settlement":
      return putSettlement(db, record);
    case "reconciliation":
      return putReconciliation(db, record);
    case "disposition":
      return putDisposition(db, record, repository);
    case "revisit":
      return aboutFinding(db, record, repository, digestOf(record));
    case "intervention":
      return aboutFinding(db, record, repository, interventionKey(record));
    case "recheck":
      return putRecheck(db, record);
  }
}
