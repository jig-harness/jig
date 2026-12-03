/**
 * The progress review's records in the dispatcher's state database
 * ([design](../../../design/priorities-and-overview.md#progress-review-proposals-after-mechanical-facts)):
 *
 * - `progress_review_run`: one row per review started, scheduled or on
 *   demand: its input hash, its digest, its report (which inputs were
 *   complete, its proposals and its failure class) and whether it reviewed,
 *   reused an earlier review's output for an unchanged input, or failed.
 * - `progress_review_finding`: one row per repository and finding
 *   fingerprint (kind, scope, targets). A later review that makes the same
 *   finding updates the row (its facts, input revision and last sighting);
 *   one that no longer makes it, from complete readings, resolves it, and
 *   the row keeps when and by which run. One made again after that reopens
 *   the row, which keeps the earlier resolution in its history.
 * - `file_draft`: a fix a `repeated-hold` finding proposes, prepared
 *   through the filing checks and written only as a validated record. It is
 *   not an issue and reserves no tracker key; nothing here files it.
 *
 * Runs older than 30 days are removed, except each repository's newest
 * successful one; resolved findings, earlier resolutions and drafts older
 * than 30 days too.
 */
import type { Database } from "bun:sqlite";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  DIGEST_SCHEMA,
  type PreviousReview,
  type ReviewDigest,
} from "./progress-review-digest.ts";
import { type Finding, fingerprint } from "./progress-review-findings.ts";

const KEEP_MS = 30 * 86_400_000;

export const PROGRESS_REVIEW_TABLES_SQL = `
  CREATE TABLE progress_review_run (
    id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'on-demand')),
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER NOT NULL,
    input_hash TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('reviewed', 'reused', 'failed')),
    reused_from TEXT,
    digest TEXT,
    carried TEXT,
    report TEXT NOT NULL
  );
  CREATE INDEX progress_review_run_repo ON progress_review_run (repo, started_at_ms);
  CREATE TABLE progress_review_finding (
    repo TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    targets TEXT NOT NULL,
    input_revision TEXT NOT NULL,
    first_seen_ms INTEGER NOT NULL,
    last_seen_ms INTEGER NOT NULL,
    no_movement_ms INTEGER NOT NULL,
    facts TEXT NOT NULL,
    evidence TEXT NOT NULL,
    run TEXT NOT NULL,
    resolved_at_ms INTEGER,
    resolved_by TEXT,
    resolutions TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (repo, fingerprint)
  );
  CREATE TABLE file_draft (
    id TEXT NOT NULL,
    repo TEXT NOT NULL,
    finding TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    labels TEXT NOT NULL,
    checks TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (repo, id)
  );
`;

export type RunOutcome = "reviewed" | "reused" | "failed";
export type RunTrigger = "scheduled" | "on-demand";

export interface ReviewRun {
  id: string;
  repo: string;
  trigger: RunTrigger;
  startedAtMs: number;
  endedAtMs: number;
  inputHash: string;
  outcome: RunOutcome;
  reusedFrom: string | null;
  digest: ReviewDigest | null;
  carried: PreviousReview["items"] | null;
  report: Record<string, unknown>;
}

interface RunRow {
  id: string;
  repo: string;
  trigger: RunTrigger;
  started_at_ms: number;
  ended_at_ms: number;
  input_hash: string;
  outcome: RunOutcome;
  reused_from: string | null;
  digest: string | null;
  carried: string | null;
  report: string;
}

function runOf(row: RunRow): ReviewRun {
  return {
    id: row.id,
    repo: row.repo,
    trigger: row.trigger,
    startedAtMs: row.started_at_ms,
    endedAtMs: row.ended_at_ms,
    inputHash: row.input_hash,
    outcome: row.outcome,
    reusedFrom: row.reused_from,
    digest: row.digest === null ? null : digestOf(parsed(row.digest)),
    carried: row.carried === null ? null : carriedOf(parsed(row.carried)),
    report: recordOf(parsed(row.report)),
  };
}

/** The row's JSON; the store wrote it, so a parse failure is a defect and propagates. */
function parsed(text: string): unknown {
  const value: unknown = JSON.parse(text);
  return value;
}

function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

/** A stored digest, or `null` when the row holds another shape. */
function digestOf(value: unknown): ReviewDigest | null {
  if (!isRecord(value) || value.schema !== DIGEST_SCHEMA) return null;
  return value as unknown as ReviewDigest;
}

/** The items a review carried forward; entries of another shape are dropped. */
function carriedOf(value: unknown): PreviousReview["items"] {
  const out: PreviousReview["items"] = {};
  for (const [key, v] of Object.entries(recordOf(value)))
    if (
      isRecord(v) &&
      typeof v.stage === "string" &&
      typeof v.sinceMs === "number"
    )
      out[key] = {
        stage: v.stage,
        sinceMs: v.sinceMs,
        ...(typeof v.waiting === "boolean" ? { waiting: v.waiting } : {}),
        ...(typeof v.movableSinceMs === "number"
          ? { movableSinceMs: v.movableSinceMs }
          : {}),
      };
  return out;
}

export function writeRun(db: Database, run: ReviewRun): void {
  db.query(
    `INSERT INTO progress_review_run (id, repo, trigger, started_at_ms, ended_at_ms, input_hash, outcome, reused_from, digest, carried, report)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    run.id,
    run.repo,
    run.trigger,
    run.startedAtMs,
    run.endedAtMs,
    run.inputHash,
    run.outcome,
    run.reusedFrom,
    run.digest === null ? null : JSON.stringify(run.digest),
    run.carried === null ? null : JSON.stringify(run.carried),
    JSON.stringify(run.report),
  );
}

/** The repository's newest run of any outcome; `null` when it has none. */
export function lastRun(db: Database, repo: string): ReviewRun | null {
  const row = db
    .query<RunRow, [string]>(
      "SELECT * FROM progress_review_run WHERE repo = ? ORDER BY started_at_ms DESC, rowid DESC LIMIT 1",
    )
    .get(repo);
  return row === null ? null : runOf(row);
}

/** The repository's newest run that reviewed; `null` when none did. */
export function lastReviewed(db: Database, repo: string): ReviewRun | null {
  const row = db
    .query<RunRow, [string]>(
      "SELECT * FROM progress_review_run WHERE repo = ? AND outcome = 'reviewed' ORDER BY started_at_ms DESC, rowid DESC LIMIT 1",
    )
    .get(repo);
  return row === null ? null : runOf(row);
}

/**
 * Whether a scheduled review of the ranking `ranking` read the tracker whole:
 * `false` when none computed one. An on-demand review is no evidence: it only
 * repeats what a scheduled one recorded.
 */
export function scheduledTrackerWhole(
  db: Database,
  repo: string,
  ranking: string,
): boolean {
  const row = db
    .query<RunRow, [string, string]>(
      `SELECT * FROM progress_review_run WHERE repo = ? AND trigger = 'scheduled' AND digest IS NOT NULL
         AND json_extract(digest, '$.ranking') = ? ORDER BY started_at_ms DESC, rowid DESC LIMIT 1`,
    )
    .get(repo, ranking);
  const digest = row === null ? null : runOf(row).digest;
  return digest?.sources.find((s) => s.name === "tracker")?.complete === true;
}

/** How many reviews (not reuses) started on the host since `sinceMs`: the rolling hour's starts. */
export function startsSince(db: Database, sinceMs: number): number {
  return (
    db
      .query<{ n: number }, [number]>(
        "SELECT COUNT(*) AS n FROM progress_review_run WHERE outcome != 'reused' AND started_at_ms > ?",
      )
      .get(sinceMs)?.n ?? 0
  );
}

/**
 * Keep a review's findings: each one updates its fingerprint's row (or
 * inserts it, or reopens a resolved one), and an open finding of a kind in
 * `resolvable` this review did not make is resolved by it.
 */
export function keepFindings(
  db: Database,
  repo: string,
  run: { id: string; atMs: number },
  findings: readonly Finding[],
  resolvable: readonly string[],
): void {
  const seen = new Set<string>();
  for (const f of findings) {
    const print = fingerprint(f);
    seen.add(print);
    db.query(
      `INSERT INTO progress_review_finding (repo, fingerprint, kind, scope, targets, input_revision, first_seen_ms, last_seen_ms, no_movement_ms, facts, evidence, run)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo, fingerprint) DO UPDATE SET input_revision = excluded.input_revision,
         last_seen_ms = excluded.last_seen_ms, no_movement_ms = excluded.no_movement_ms,
         facts = excluded.facts, evidence = excluded.evidence, run = excluded.run,
         resolutions = CASE WHEN resolved_at_ms IS NULL THEN resolutions ELSE json_insert(resolutions, '$[#]',
           json_object('firstSeenMs', first_seen_ms, 'lastSeenMs', last_seen_ms, 'resolvedAtMs', resolved_at_ms, 'resolvedBy', resolved_by)) END,
         first_seen_ms = CASE WHEN resolved_at_ms IS NULL THEN first_seen_ms ELSE excluded.first_seen_ms END,
         resolved_at_ms = NULL, resolved_by = NULL`,
    ).run(
      repo,
      print,
      f.kind,
      f.scope,
      JSON.stringify(f.targets),
      f.inputRevision,
      run.atMs,
      run.atMs,
      f.noMovementMs,
      JSON.stringify(f.facts),
      JSON.stringify(f.evidence),
      run.id,
    );
  }
  if (resolvable.length === 0) return;
  const open = db
    .query<{ fingerprint: string; kind: string }, [string]>(
      "SELECT fingerprint, kind FROM progress_review_finding WHERE repo = ? AND resolved_at_ms IS NULL",
    )
    .all(repo);
  for (const o of open)
    if (resolvable.includes(o.kind) && !seen.has(o.fingerprint))
      db.query(
        "UPDATE progress_review_finding SET resolved_at_ms = ?, resolved_by = ? WHERE repo = ? AND fingerprint = ?",
      ).run(run.atMs, run.id, repo, o.fingerprint);
}

/** A stored finding with its identity and observed interval. */
export interface StoredFinding extends Finding {
  fingerprint: string;
  firstSeenMs: number;
  lastSeenMs: number;
  run: string;
  resolvedAtMs: number | null;
  resolvedBy: string | null;
  /** Its earlier resolutions, oldest first: it was made again after each. */
  resolutions: Resolution[];
}

/** One interval a finding was open for and the run that resolved it. */
export interface Resolution {
  firstSeenMs: number;
  lastSeenMs: number;
  resolvedAtMs: number;
  resolvedBy: string;
}

/** The row's resolution history; the store wrote it. */
function resolutionsOf(value: unknown): Resolution[] {
  return Array.isArray(value) ? (value as Resolution[]) : [];
}

/** The repository's findings, open ones only unless `all`. */
export function findingsOf(
  db: Database,
  repo: string,
  all = false,
): StoredFinding[] {
  return db
    .query<Record<string, string | number | null>, [string]>(
      `SELECT * FROM progress_review_finding WHERE repo = ?${all ? "" : " AND resolved_at_ms IS NULL"} ORDER BY kind, fingerprint`,
    )
    .all(repo)
    .map((r) => ({
      kind: r.kind as Finding["kind"],
      scope: r.scope as string,
      targets: stringsOf(parsed(r.targets as string)),
      facts: recordOf(parsed(r.facts as string)),
      evidence: stringsOf(parsed(r.evidence as string)),
      inputRevision: r.input_revision as string,
      noMovementMs: r.no_movement_ms as number,
      fingerprint: r.fingerprint as string,
      firstSeenMs: r.first_seen_ms as number,
      lastSeenMs: r.last_seen_ms as number,
      run: r.run as string,
      resolvedAtMs: r.resolved_at_ms as number | null,
      resolvedBy: r.resolved_by as string | null,
      resolutions: resolutionsOf(parsed(r.resolutions as string)),
    }));
}

/** The filing checks a draft must have passed, each with its evidence and when. */
const DRAFT_CHECKS = ["taxonomy", "priority", "duplicate", "scope"] as const;

export interface FileDraft {
  id: string;
  /** The fingerprint of the `repeated-hold` finding that proposes it. */
  finding: string;
  title: string;
  body: string;
  labels: string[];
  checks: Record<
    (typeof DRAFT_CHECKS)[number],
    { passed: boolean; evidence: string; checkedAt: string }
  >;
}

/** Check a draft record: the draft, or why it is refused. */
export function checkDraft(value: unknown): Outcome<FileDraft, "invalid"> {
  if (!isRecord(value)) return failed("invalid", "a file draft is an object");
  const missing = ["id", "finding", "title", "body"].find(
    (k) => typeof value[k] !== "string" || value[k] === "",
  );
  if (missing !== undefined)
    return failed("invalid", `a file draft needs ${missing}`);
  if (stringsOf(value.labels).length !== listLength(value.labels))
    return failed("invalid", "a file draft's labels are a list of names");
  const checks = recordOf(value.checks);
  const unchecked = DRAFT_CHECKS.find((c) => !checkHeld(checks[c]));
  if (unchecked !== undefined)
    return failed(
      "invalid",
      `a file draft carries the ${unchecked} check with passed, evidence and checkedAt`,
    );
  return ok(value as unknown as FileDraft);
}

function listLength(value: unknown): number {
  return Array.isArray(value) ? value.length : -1;
}

/** Whether one filing check passed, with its evidence and when: a draft whose check failed is not a checked draft. */
function checkHeld(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.passed === true &&
    typeof value.evidence === "string" &&
    value.evidence !== "" &&
    typeof value.checkedAt === "string"
  );
}

/** Keep a checked draft for `repo`, replacing that repository's earlier one of the same id. */
export function keepDraft(
  db: Database,
  repo: string,
  draft: FileDraft,
  atMs: number,
): void {
  db.query(
    `INSERT INTO file_draft (id, repo, finding, title, body, labels, checks, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (repo, id) DO UPDATE SET finding = excluded.finding, title = excluded.title, body = excluded.body,
       labels = excluded.labels, checks = excluded.checks, updated_at_ms = excluded.updated_at_ms`,
  ).run(
    draft.id,
    repo,
    draft.finding,
    draft.title,
    draft.body,
    JSON.stringify(draft.labels),
    JSON.stringify(draft.checks),
    atMs,
    atMs,
  );
}

/** The fingerprint of the finding `repo`'s draft of that id proposes a fix for; `null` when it holds none. */
export function draftFinding(
  db: Database,
  repo: string,
  id: string,
): string | null {
  return (
    db
      .query<{ finding: string }, [string, string]>(
        "SELECT finding FROM file_draft WHERE repo = ? AND id = ?",
      )
      .get(repo, id)?.finding ?? null
  );
}

/** Remove what is older than the retention, keeping each repository's newest review. */
export function pruneReviews(db: Database, nowMs: number): void {
  const before = nowMs - KEEP_MS;
  db.query(
    `DELETE FROM progress_review_run WHERE started_at_ms < ? AND id NOT IN (
       SELECT id FROM progress_review_run AS r WHERE outcome = 'reviewed' AND started_at_ms = (
         SELECT MAX(started_at_ms) FROM progress_review_run WHERE repo = r.repo AND outcome = 'reviewed'))`,
  ).run(before);
  db.query(
    "DELETE FROM progress_review_finding WHERE resolved_at_ms IS NOT NULL AND resolved_at_ms < ?",
  ).run(before);
  db.query(
    `UPDATE progress_review_finding SET resolutions = (
       SELECT json_group_array(json(value)) FROM json_each(resolutions) WHERE json_extract(value, '$.resolvedAtMs') >= ?1)
     WHERE EXISTS (SELECT 1 FROM json_each(resolutions) WHERE json_extract(value, '$.resolvedAtMs') < ?1)`,
  ).run(before);
  db.query("DELETE FROM file_draft WHERE updated_at_ms < ?").run(before);
}
