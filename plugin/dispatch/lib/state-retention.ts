/**
 * The retention of the dispatcher's state database that `jig gc` enforces
 * (its `dispatch-state` kind), beside what each tick prunes itself (ended
 * launch records, steward output past `receipts_days`).
 *
 * - **Steward digests.** A pass's digest is its whole input, often over a
 *   megabyte. Once a newer pass of the same repository has replaced it and
 *   its own pass no longer runs, no record can join the run any more, so the
 *   digest is cut to what later reads take from it: the backlog, the remit
 *   and the refused orders, and every entry one of the run's own records
 *   names (a drive, a need, a queue item, a target, a release, a pass, an
 *   unreported run), kept whole, with the history when a record re-arms. Each
 *   tick reads a record's run digest again only by that record's own names,
 *   so it reads the same entries as before. The run keeps its time, its
 *   submitted flag, its records and, when recorded with the whole digest,
 *   its SHA-256 and length. A legacy row without those fields keeps them
 *   unavailable rather than deriving them from surviving text.
 * - **Pickup reads.** A cached read nothing has read or written for
 *   `PICKUP_READ_REUSE_DAYS` can no longer be reused: every live key is read
 *   on the tick that needs it. The merge journal's durable entries are never
 *   removed by age.
 * - **Compaction.** After a removal the file gives its free pages back to the
 *   disk (`shared/records/reclaim.ts`), and the write-ahead log is folded in.
 */
import type { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { swallow } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import { attempt } from "../../shared/outcome.ts";
import { reclaimFreedSpace } from "../../shared/records/reclaim.ts";
import { DURABLE_PICKUP_READ_KEY_PREFIXES } from "./pickup-reads.ts";
import { inTransaction, stateDb, statePath } from "./state.ts";
import { isStewardDigest, type StewardDigest } from "./steward.ts";

/** Days a pickup read may go unread and unwritten before `jig gc` removes it. */
export const PICKUP_READ_REUSE_DAYS = 7;
const DAY_MS = 86_400_000;
/** A run with no launch row younger than this is still being started. */
const STARTING_MS = 3_600_000;

/** What an unreadable superseded digest is replaced with: its text is unclassified, so none of it stays. */
const UNREADABLE_TRIMMED = JSON.stringify({
  trimmed: "unreadable digest removed once a newer run replaced it",
});

/** What a run's records name: their targets and the passes or runs they name. */
export interface RecordNames {
  names: ReadonlySet<string>;
  rearms: boolean;
}

/** The names the run's record values carry, read without judging the records. */
export function recordNames(values: readonly unknown[]): RecordNames {
  const records = values.filter(isRecord);
  return {
    names: new Set(records.flatMap(namesOf)),
    rearms: records.some((value) => value.kind === "rearm"),
  };
}

/** The target, record and targets one record value names. */
function namesOf(value: Record<string, unknown>): string[] {
  const targets = Array.isArray(value.targets) ? value.targets : [];
  return [value.target, value.record, ...targets].filter(
    (name): name is string => typeof name === "string",
  );
}

/**
 * The digest cut to what later reads take: the backlog, remit and refused
 * orders, and each entry the run's records name, whole.
 */
export function trimmedDigest(
  digest: StewardDigest,
  { names, rearms }: RecordNames,
): StewardDigest {
  const named = <T>(list: readonly T[] | undefined, name: (t: T) => string) =>
    (list ?? []).filter((entry) => names.has(name(entry)));
  return {
    version: 1,
    repo: digest.repo,
    ...(digest.backlog === undefined ? {} : { backlog: digest.backlog }),
    ...(digest.remit === undefined ? {} : { remit: digest.remit }),
    drives: named(digest.drives, (drive) => `PR #${drive.number}`),
    needs: named(digest.needs, (need) => need.target),
    queue: named(digest.queue, (issue) => issue.identifier),
    passes: named(digest.passes, (pass) => pass.record),
    failures: [],
    load: null,
    ...(rearms && digest.history !== undefined
      ? { history: digest.history }
      : {}),
    ...(digest.unreported === undefined
      ? {}
      : { unreported: named(digest.unreported, (run) => run.record) }),
    ...(digest.targets === undefined
      ? {}
      : { targets: named(digest.targets, (target) => target.target) }),
    ...(digest.releases === undefined
      ? {}
      : { releases: named(digest.releases, (release) => release.target) }),
    ...(digest.refused === undefined ? {} : { refused: digest.refused }),
  };
}

/** The text a superseded run keeps in place of `text`, or `null` when it does not read as a digest. */
function trimmedText(text: string, names: RecordNames): string | null {
  const parsed = attempt("unreadable", "the steward digest does not read", () =>
    JSON.parse(text),
  );
  return parsed.ok && isStewardDigest(parsed.value)
    ? JSON.stringify(trimmedDigest(parsed.value, names))
    : null;
}

/**
 * The runs whose whole digest no later read needs: a newer run of the same
 * repository exists, and no launch of its own still runs (a launch row with
 * no exit, which a pass that died without one keeps until the tick prunes
 * its row), nor is it still being started (no launch row yet, kept within
 * the hour).
 */
const TRIMMABLE = `
  FROM steward_runs s
  WHERE s.trimmed_at_ms IS NULL
    AND EXISTS (SELECT 1 FROM steward_runs n WHERE n.repo = s.repo AND n.at_ms > s.at_ms)
    AND NOT EXISTS (SELECT 1 FROM launches l WHERE l.id = s.id AND l.exit IS NULL)
    AND (s.at_ms <= ? OR EXISTS (SELECT 1 FROM launches l WHERE l.id = s.id))`;

/** How many superseded runs still hold their whole digest, and its bytes; `db` may be read-only. */
export function trimmableDigests(
  db: Database,
  nowMs: number,
): { runs: number; bytes: number } {
  return db
    .query(
      `SELECT count(*) AS runs, coalesce(sum(length(CAST(s.digest AS BLOB))), 0) AS bytes ${TRIMMABLE}`,
    )
    .get(nowMs - STARTING_MS) as { runs: number; bytes: number };
}

/** What one cut gave up; `unreadable` counts digests that did not read and were replaced whole. */
export interface TrimResult {
  runs: number;
  bytes: number;
  unreadable: number;
}

/**
 * Cut each superseded run's digest, one run per transaction so a tick waits
 * at most one row's rewrite. The run keeps the whole digest's SHA-256 and
 * length (from the insert, or computed here for a run an earlier release
 * kept).
 */
export function trimSupersededDigests(
  nowMs: number,
  root?: string,
): TrimResult {
  const db = stateDb(root);
  const ids = db
    .query(`SELECT s.id AS id ${TRIMMABLE} ORDER BY s.at_ms`)
    .all(nowMs - STARTING_MS) as Array<{ id: string }>;
  const result: TrimResult = { runs: 0, bytes: 0, unreadable: 0 };
  for (const { id } of ids) {
    const cut = inTransaction(db, () => trimRun(db, id, nowMs));
    if (cut === null) continue;
    result.runs++;
    result.bytes += cut.bytes;
    if (cut.unreadable) {
      result.unreadable++;
      swallow(
        new Error(`steward run ${id} kept a digest that does not read`),
        "its text is removed with the superseded digests",
      );
    }
  }
  return result;
}

/** The values of the records a run submitted, each parsed or `null`. */
function runRecordValues(db: Database, id: string): unknown[] {
  const rows = db
    .query("SELECT value FROM steward_records WHERE run = ?")
    .all(id) as Array<{ value: string }>;
  return rows.map((row) => {
    const parsed = attempt("unreadable", "the record does not read", () =>
      JSON.parse(row.value),
    );
    return parsed.ok ? parsed.value : null;
  });
}

/** Cut one run's digest, when it is still whole. */
function trimRun(
  db: Database,
  id: string,
  nowMs: number,
): { bytes: number; unreadable: boolean } | null {
  const row = db
    .query(
      `SELECT s.digest, s.digest_sha256 AS sha256, s.digest_bytes AS bytes
       ${TRIMMABLE} AND s.id = ?`,
    )
    .get(nowMs - STARTING_MS, id) as {
    digest: string;
    sha256: string | null;
    bytes: number | null;
  } | null;
  if (row === null) return null;
  const whole =
    row.sha256 === null || row.bytes === null
      ? { sha256: null, bytes: null }
      : { sha256: row.sha256, bytes: row.bytes };
  const cut = trimmedText(row.digest, recordNames(runRecordValues(db, id)));
  const next = cut ?? UNREADABLE_TRIMMED;
  db.query(
    "UPDATE steward_runs SET digest = ?, digest_sha256 = ?, digest_bytes = ?, trimmed_at_ms = ? WHERE id = ?",
  ).run(next, whole.sha256, whole.bytes, nowMs, id);
  return {
    bytes: Math.max(0, Buffer.byteLength(row.digest) - Buffer.byteLength(next)),
    unreadable: cut === null,
  };
}

/** Cached reads outside durable safety state, used before the cutoff. */
const EXPIRED_READS = `
  FROM pickup_reads
  WHERE used_at_ms IS NOT NULL AND used_at_ms <= ?
    AND substr(key, 1, ?) <> ?
    AND substr(key, 1, ?) <> ?`;

function expiredArgs(nowMs: number): [number, number, string, number, string] {
  return [
    nowMs - PICKUP_READ_REUSE_DAYS * DAY_MS,
    DURABLE_PICKUP_READ_KEY_PREFIXES[0].length,
    DURABLE_PICKUP_READ_KEY_PREFIXES[0],
    DURABLE_PICKUP_READ_KEY_PREFIXES[1].length,
    DURABLE_PICKUP_READ_KEY_PREFIXES[1],
  ];
}

/** How many pickup reads are past their reuse window, and their bytes; `db` may be read-only. */
export function expiredPickupReads(
  db: Database,
  nowMs: number,
): { rows: number; bytes: number } {
  return db
    .query(
      `SELECT count(*) AS rows, coalesce(sum(length(CAST(value AS BLOB)) + length(CAST(key AS BLOB))), 0) AS bytes ${EXPIRED_READS}`,
    )
    .get(...expiredArgs(nowMs)) as { rows: number; bytes: number };
}

/**
 * Remove the pickup reads past their reuse window. An entry an earlier
 * release wrote without its use time counts as used now, so it expires a
 * window later unless a tick reads it.
 */
export function removeExpiredPickupReads(nowMs: number, root?: string): number {
  const db = stateDb(root);
  return inTransaction(db, () => {
    db.query(
      "UPDATE pickup_reads SET used_at_ms = ? WHERE used_at_ms IS NULL AND substr(key, 1, ?) <> ? AND substr(key, 1, ?) <> ?",
    ).run(
      nowMs,
      DURABLE_PICKUP_READ_KEY_PREFIXES[0].length,
      DURABLE_PICKUP_READ_KEY_PREFIXES[0],
      DURABLE_PICKUP_READ_KEY_PREFIXES[1].length,
      DURABLE_PICKUP_READ_KEY_PREFIXES[1],
    );
    return db.query(`DELETE ${EXPIRED_READS}`).run(...expiredArgs(nowMs))
      .changes;
  });
}

/** How many pre-retention pickup reads still need their first use time. */
export function uninitializedPickupReads(db: Database): number {
  return (
    db
      .query(
        "SELECT count(*) AS rows FROM pickup_reads WHERE used_at_ms IS NULL AND substr(key, 1, ?) <> ? AND substr(key, 1, ?) <> ?",
      )
      .get(
        DURABLE_PICKUP_READ_KEY_PREFIXES[0].length,
        DURABLE_PICKUP_READ_KEY_PREFIXES[0],
        DURABLE_PICKUP_READ_KEY_PREFIXES[1].length,
        DURABLE_PICKUP_READ_KEY_PREFIXES[1],
      ) as {
      rows: number;
    }
  ).rows;
}

/** The size of the database file and its write-ahead log. */
export function stateFileBytes(root?: string): number {
  const path = statePath(root);
  let total = 0;
  for (const file of [path, `${path}-wal`])
    if (existsSync(file)) total += statSync(file).size;
  return total;
}

/**
 * Give the pages a removal freed back to the disk, then fold the
 * write-ahead log into the file and truncate it. Best effort: a database a
 * reader holds keeps its pages, and its log, until a later run, which
 * `checkpointBusy` reports. Returns the file's bytes before and after.
 */
export function compactStateDb(root?: string): {
  before: number;
  after: number;
  checkpointBusy: boolean;
  reclaimPending: boolean;
} {
  const before = stateFileBytes(root);
  const db = stateDb(root);
  const reclaimPending = reclaimFreedSpace(
    db,
    "the dispatch state database keeps its free pages until a later gc run",
  );
  let checkpointBusy = true;
  try {
    const [row] = db.query("PRAGMA wal_checkpoint(TRUNCATE)").all() as Array<{
      busy: number;
    }>;
    checkpointBusy = row === undefined || row.busy !== 0;
  } catch (error) {
    swallow(error, "the dispatch state database's log is folded in later");
  }
  return {
    before,
    after: stateFileBytes(root),
    checkpointBusy,
    reclaimPending,
  };
}
