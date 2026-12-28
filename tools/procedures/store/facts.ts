/**
 * The facts a report is derived from, read from one transaction and
 * filtered to what had happened by the as-of instant. Every derived state
 * (pairs, findings, verdicts) is a pure function of these.
 */
import type { Database } from "bun:sqlite";
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import type { Goal, Intervention } from "../../outcome-check/handoff.ts";
import { parseHandoff } from "../../outcome-check/record.ts";
import { sha256Hex } from "./identity.ts";
import { V2_CONTENT_FIRST_AT_SQL } from "./schema.ts";
import type {
  DispositionRecord,
  InterventionRecord,
  RecheckRecord,
  ReconciliationRecord,
  ReservationRecord,
  RevisitRecord,
  StudyRecord,
} from "./records.ts";

/** A reported finding with its long text replaced by digests. */
export interface StoredFinding {
  id: string;
  kind: string;
  scope: string;
  cause: string;
  evidence: string[];
  claimDigest: string;
  recommendationDigest: string;
}

export interface StoredDisposition {
  id: string;
  decision: "confirm" | "uncertain" | "dismiss";
  evidence: string[];
  reasonDigest: string;
}

/** A settled attempt as stored: structure and digests, never long text. */
export interface StoredSettlement {
  study: string;
  instance: string;
  case: string;
  arm: "check" | "judge";
  number: number;
  outcome: "complete" | "incomplete";
  reason: string | null;
  finishedAt: string;
  elapsedMs: number;
  chargeMicroUsd: number | null;
  reportStatus: "complete" | "incomplete" | null;
  reportDigest: string | null;
  checkReportDigest: string | null;
  findings: StoredFinding[];
  dispositions: StoredDisposition[];
}

export interface StudyFact {
  id: string;
  sealedAtMs: number;
  record: StudyRecord;
}

export interface InterventionFact {
  key: string;
  record: InterventionRecord;
  intervention: Intervention;
  goal: Goal;
}

export interface BundleFact {
  study: string;
  digest: string;
  /** `damaged`: the stored bytes no longer match their digest. */
  state: "present" | "expired" | "damaged";
}

export interface Facts {
  repository: string;
  revision: number;
  asOfMs: number;
  studies: StudyFact[];
  reservations: ReservationRecord[];
  settlements: StoredSettlement[];
  reconciliations: ReconciliationRecord[];
  dispositions: (DispositionRecord & { id: string })[];
  revisits: (RevisitRecord & { id: string })[];
  interventions: InterventionFact[];
  rechecks: (RecheckRecord & { id: string })[];
  bundles: BundleFact[];
  /** The stored text for a digest, or null when it is missing, expired or damaged. */
  text: (study: string, digest: string) => string | null;
}

/** A body this store wrote itself, as the type it wrote. */
export function stored<T>(body: string): T {
  const parsed: unknown = JSON.parse(body);
  return parsed as T;
}

function bodies<T>(db: Database, sql: string, ...params: string[]): T[] {
  return (db.query(sql).all(...params) as { body: string }[]).map((row) =>
    stored<T>(row.body),
  );
}

function eventsOf<T extends { type: string }>(
  db: Database,
  kind: string,
): (T & { id: string })[] {
  return (
    db
      .query("SELECT id, body FROM events WHERE kind = ? ORDER BY id")
      .all(kind) as {
      id: string;
      body: string;
    }[]
  ).map((row) => ({ ...stored<T>(row.body), id: row.id }));
}

function interventionFacts(db: Database, asOfMs: number): InterventionFact[] {
  const facts: InterventionFact[] = [];
  for (const record of eventsOf<InterventionRecord>(db, "intervention")) {
    const handoff = parseHandoff({
      version: 1,
      intervention: record.intervention,
      goal: record.goal,
    });
    if (handoff.goal === undefined || handoff.intervention.atMs > asOfMs)
      continue;
    facts.push({
      key: record.id,
      record,
      intervention: handoff.intervention,
      goal: handoff.goal,
    });
  }
  return facts;
}

interface BundleRow {
  study: string;
  digest: string;
  content: string | null;
  content_first_at: string | null;
}

/**
 * Read availability from v3's table or apply the migration's conservative
 * policy when a read-only connection still sees the v2 table.
 */
function bundleSource(db: Database) {
  const migrated =
    db
      .query(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'bundle_contents'",
      )
      .get() !== null;
  return migrated
    ? { table: "bundle_contents", availability: "content_first_at" }
    : { table: "bundles", availability: V2_CONTENT_FIRST_AT_SQL };
}

/**
 * Every bundle first recorded by the instant, its bytes checked against its
 * digest. Which bytes are there is as it is now, except that bytes restored
 * after expiry count only from when they were recorded again: expired text
 * cannot come back to an earlier view, so no view before it shows them as
 * evidence.
 */
function bundleFacts(
  db: Database,
  asOf: string,
  { table, availability }: ReturnType<typeof bundleSource>,
): BundleFact[] {
  const facts: BundleFact[] = [];
  const rows = db
    .query(
      `SELECT study, digest, content, (${availability}) AS content_first_at
       FROM ${table}
       WHERE first_at <= ?
       ORDER BY study, digest`,
    )
    .iterate(asOf) as IterableIterator<BundleRow>;
  for (const { study, digest, content, content_first_at } of rows)
    facts.push({
      study,
      digest,
      state:
        content === null || content_first_at === null || content_first_at > asOf
          ? "expired"
          : sha256Hex(content) === digest
            ? "present"
            : "damaged",
    });
  return facts;
}

/** The text of one bundle, or null when it is missing, expired or damaged. */
function bundleText(
  db: Database,
  study: string,
  digest: string,
  asOf: string,
  { table, availability }: ReturnType<typeof bundleSource>,
): string | null {
  const row = db
    .query(
      `SELECT content FROM ${table}
       WHERE study = ? AND digest = ?
         AND first_at <= ?
         AND (${availability}) <= ?`,
    )
    .get(study, digest, asOf, asOf) as { content: string | null } | null;
  const content = row?.content ?? null;
  return content !== null && sha256Hex(content) === digest ? content : null;
}

/** Read every fact that had happened by `asOfMs`. */
export function loadFacts(db: Database, asOfMs: number): Facts {
  const asOf = isoFromMs(asOfMs);
  const source = bundleSource(db);
  const meta = db
    .query("SELECT repository, revision FROM store_meta")
    .get() as {
    repository: string;
    revision: number;
  };
  const before = (instant: string) => parseMs(instant) <= asOfMs;
  const studies = (
    db.query("SELECT id, body FROM studies ORDER BY id").all() as {
      id: string;
      body: string;
    }[]
  )
    .map((row) => {
      const record = stored<StudyRecord>(row.body);
      return { id: row.id, sealedAtMs: parseMs(record.sealedAt), record };
    })
    .filter((study) => study.sealedAtMs <= asOfMs);
  return {
    repository: meta.repository,
    revision: meta.revision,
    asOfMs,
    studies,
    reservations: bodies<ReservationRecord>(
      db,
      "SELECT body FROM reservations ORDER BY study, instance, case_id, arm, number",
    ).filter((item) => before(item.startedAt)),
    settlements: bodies<StoredSettlement>(
      db,
      "SELECT body FROM settlements ORDER BY study, instance, case_id, arm, number",
    ).filter((item) => before(item.finishedAt)),
    reconciliations: bodies<ReconciliationRecord>(
      db,
      "SELECT body FROM reconciliations ORDER BY study, instance, case_id, arm, number",
    ).filter((item) => before(item.at)),
    dispositions: eventsOf<DispositionRecord>(db, "disposition").filter(
      (item) => before(item.date),
    ),
    revisits: eventsOf<RevisitRecord>(db, "revisit").filter((item) =>
      before(item.metAt),
    ),
    interventions: interventionFacts(db, asOfMs),
    rechecks: eventsOf<RecheckRecord>(db, "recheck").filter((item) =>
      before(item.at),
    ),
    bundles: bundleFacts(db, asOf, source),
    text: (study, digest) =>
      source.table === "bundle_contents"
        ? bundleText(db, study, digest, asOf, source)
        : db
            .transaction(() =>
              bundleText(db, study, digest, asOf, bundleSource(db)),
            )
            .deferred(),
  };
}
