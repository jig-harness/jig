/**
 * The retention of the dispatcher's state database that `jig gc` enforces
 * (its `dispatch-state` kind), beside what each tick prunes itself (ended
 * launch records, steward output past `receipts_days`).
 *
 * - **Steward digests.** A pass's digest is its whole input, often over a
 *   megabyte. Once a newer pass of the same repository has replaced it and
 *   its own pass no longer runs, the digest is cut to what later reads
 *   check: the facts each record kind's membership reads, the backlog the
 *   judged-members read takes and the refused orders the refusal count
 *   reads. The run keeps its time, its submitted flag, its records and the
 *   SHA-256 and length of the whole digest.
 * - **Pickup reads.** A cached read nothing has read or written for
 *   `PICKUP_READ_REUSE_DAYS` can no longer be reused: every live key is read
 *   on the tick that needs it. The merge journal's durable entries are never
 *   removed by age.
 * - **Compaction.** After a removal the file gives its free pages back to the
 *   disk (`shared/records/reclaim.ts`), and the write-ahead log is folded in.
 */
import type { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { attempt, ok } from "../../shared/outcome.ts";
import { reclaimFreedSpace } from "../../shared/records/reclaim.ts";
import { swallow } from "../../shared/errors.ts";
import { inTransaction, stateDb, statePath } from "./state.ts";
import { MERGE_JOURNAL_KEY_PREFIX } from "./pickup-reads.ts";
import {
  digestFingerprint,
  isStewardDigest,
  type StewardDigest,
} from "./steward.ts";

/** Days a pickup read may go unread and unwritten before `jig gc` removes it. */
export const PICKUP_READ_REUSE_DAYS = 7;
const DAY_MS = 86_400_000;
/** A run with no launch row younger than this is still being started. */
const STARTING_MS = 3_600_000;

/** What an unreadable superseded digest is replaced with: its text is unclassified, so none of it stays. */
const UNREADABLE_TRIMMED = JSON.stringify({
  trimmed: "unreadable digest removed once a newer run replaced it",
});

/** The digest cut to the fields `MEMBERSHIP` (`steward.ts`) and the backlog and refusal reads take. */
export function trimmedDigest(digest: StewardDigest): StewardDigest {
  const trimmed = {
    version: 1,
    repo: digest.repo,
    ...(digest.backlog === undefined ? {} : { backlog: digest.backlog }),
    ...(digest.remit === undefined ? {} : { remit: digest.remit }),
    drives: digest.drives.map((drive) => ({
      number: drive.number,
      class: drive.class,
      ...(drive.stewardRedrive === undefined
        ? {}
        : { stewardRedrive: drive.stewardRedrive }),
    })),
    needs: digest.needs.map((need) => ({ target: need.target })),
    queue: digest.queue.map((issue) => ({
      identifier: issue.identifier,
      assignee: issue.assignee,
    })),
    passes: digest.passes.map((pass) => ({
      record: pass.record,
      action: pass.action,
      target: pass.target,
      question: null,
      said: null,
    })),
    failures: [],
    load: null,
    ...(digest.unreported === undefined
      ? {}
      : {
          unreported: digest.unreported.map((run) => ({ record: run.record })),
        }),
    ...(digest.targets === undefined
      ? {}
      : {
          targets: digest.targets.map((target) => ({
            target: target.target,
            pullRequests: target.pullRequests.ok
              ? ok(
                  target.pullRequests.value.map((pr) => ({
                    number: pr.number,
                  })),
                )
              : target.pullRequests,
          })),
        }),
    ...(digest.releases === undefined
      ? {}
      : {
          releases: digest.releases.map((release) => ({
            target: release.target,
            checkRuns: release.checkRuns.ok
              ? ok({ runs: release.checkRuns.value.runs })
              : release.checkRuns,
          })),
        }),
    ...(digest.refused === undefined ? {} : { refused: digest.refused }),
  };
  // The cut keeps every field the readers of a superseded run take; the rest of the type stays unset on purpose.
  return trimmed as unknown as StewardDigest;
}

/** The text a superseded run keeps in place of `text`. */
function trimmedText(text: string): string {
  const parsed = attempt("unreadable", "the steward digest does not read", () =>
    JSON.parse(text),
  );
  return parsed.ok && isStewardDigest(parsed.value)
    ? JSON.stringify(trimmedDigest(parsed.value))
    : UNREADABLE_TRIMMED;
}

/**
 * The runs whose whole digest no later read needs: a newer run of the same
 * repository exists, and no launch of its own still runs (a launch row with
 * no exit), nor is it still being started (no launch row yet, kept within
 * the hour).
 */
const TRIMMABLE = `
  FROM steward_runs s
  WHERE s.trimmed_at_ms IS NULL
    AND EXISTS (SELECT 1 FROM steward_runs n WHERE n.repo = s.repo AND n.at_ms > s.at_ms)
    AND NOT EXISTS (SELECT 1 FROM launches l WHERE l.id = s.id AND l.exit IS NULL)
    AND (s.at_ms <= ? OR EXISTS (SELECT 1 FROM launches l WHERE l.id = s.id))`;

/** How many superseded runs still hold their whole digest, and its bytes. */
export function trimmableDigests(
  nowMs: number,
  root?: string,
): { runs: number; bytes: number } {
  const row = stateDb(root)
    .query(
      `SELECT count(*) AS runs, coalesce(sum(length(CAST(s.digest AS BLOB))), 0) AS bytes ${TRIMMABLE}`,
    )
    .get(nowMs - STARTING_MS) as { runs: number; bytes: number };
  return row;
}

/**
 * Cut each superseded run's digest, one run per transaction so a tick waits
 * at most one row's rewrite. The run keeps the whole digest's SHA-256 and
 * length (from the insert, or computed here for a run an earlier release
 * kept). Returns the runs cut and the bytes their digests gave up.
 */
export function trimSupersededDigests(
  nowMs: number,
  root?: string,
): { runs: number; bytes: number } {
  const db = stateDb(root);
  const ids = db
    .query(`SELECT s.id AS id ${TRIMMABLE} ORDER BY s.at_ms`)
    .all(nowMs - STARTING_MS) as Array<{ id: string }>;
  let runs = 0;
  let bytes = 0;
  for (const { id } of ids) {
    const freed = inTransaction(db, () => trimRun(db, id, nowMs));
    if (freed === null) continue;
    runs++;
    bytes += freed;
  }
  return { runs, bytes };
}

/** Cut one run's digest, when it is still whole; the bytes it gave up. */
function trimRun(db: Database, id: string, nowMs: number): number | null {
  const row = db
    .query(
      "SELECT digest, digest_sha256 AS sha256, digest_bytes AS bytes FROM steward_runs WHERE id = ? AND trimmed_at_ms IS NULL",
    )
    .get(id) as {
    digest: string;
    sha256: string | null;
    bytes: number | null;
  } | null;
  if (row === null) return null;
  const whole =
    row.sha256 === null || row.bytes === null
      ? digestFingerprint(row.digest)
      : { sha256: row.sha256, bytes: row.bytes };
  const next = trimmedText(row.digest);
  db.query(
    "UPDATE steward_runs SET digest = ?, digest_sha256 = ?, digest_bytes = ?, trimmed_at_ms = ? WHERE id = ?",
  ).run(next, whole.sha256, whole.bytes, nowMs, id);
  return Math.max(0, Buffer.byteLength(row.digest) - Buffer.byteLength(next));
}

const EXPIRED_READS = `
  FROM pickup_reads
  WHERE used_at_ms IS NOT NULL AND used_at_ms <= ?
    AND NOT (key >= ? AND key < ?)`;

function expiredArgs(nowMs: number): [number, string, string] {
  return [
    nowMs - PICKUP_READ_REUSE_DAYS * DAY_MS,
    MERGE_JOURNAL_KEY_PREFIX,
    `${MERGE_JOURNAL_KEY_PREFIX}￿`,
  ];
}

/** How many pickup reads are past their reuse window, and their bytes. */
export function expiredPickupReads(
  nowMs: number,
  root?: string,
): { rows: number; bytes: number } {
  return stateDb(root)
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
      "UPDATE pickup_reads SET used_at_ms = ? WHERE used_at_ms IS NULL AND NOT (key >= ? AND key < ?)",
    ).run(nowMs, MERGE_JOURNAL_KEY_PREFIX, `${MERGE_JOURNAL_KEY_PREFIX}￿`);
    return db.query(`DELETE ${EXPIRED_READS}`).run(...expiredArgs(nowMs))
      .changes;
  });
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
 * reader holds keeps its pages until a later run. Returns the file's bytes
 * before and after.
 */
export function compactStateDb(root?: string): {
  before: number;
  after: number;
} {
  const before = stateFileBytes(root);
  const db = stateDb(root);
  reclaimFreedSpace(
    db,
    "the dispatch state database keeps its free pages until a later gc run",
  );
  try {
    db.query("PRAGMA wal_checkpoint(TRUNCATE)").all();
  } catch (error) {
    swallow(error, "the dispatch state database's log is folded in later");
  }
  return { before, after: stateFileBytes(root) };
}
