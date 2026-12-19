/** Equal-weight rotation cursors, kept apart from launch records whose retention expires. */
import type { Database } from "bun:sqlite";
import type { ServedStage } from "../../shared/machine-file/stages.ts";
import type { LaunchRecord, ReadRecord } from "./launches.ts";

/** One repository and stage's last admitted account, with the launch that recorded it. */
export interface RotationCursor {
  account: string;
  createdAt: string;
  recordId: string;
}

interface ScopedRotationCursor extends RotationCursor {
  repo: string;
  stage: ServedStage;
}

export type RotationCursors = ReadonlyMap<string, RotationCursor>;

/** The launching stage a record advances: a takeover is a re-arm. */
export function launchStage(record: Pick<LaunchRecord, "action">): ServedStage {
  return record.action === "takeover" ? "rearm" : record.action;
}

/** The cursor table's key for one repository and launching stage. */
function rotationCursorKey(repo: string, stage: ServedStage): string {
  return JSON.stringify([repo, stage]);
}

/** The saved cursor's account when it is newer than the latest retained record. */
export function savedRotationAccount(
  cursors: RotationCursors | undefined,
  repo: string | undefined,
  stage: ServedStage | undefined,
  latest: ReadRecord | null,
): string | undefined {
  if (repo === undefined || stage === undefined) return undefined;
  const saved = cursors?.get(rotationCursorKey(repo, stage));
  if (saved === undefined || latest === null) return saved?.account;
  return saved.createdAt > latest.record.createdAt ||
    (saved.createdAt === latest.record.createdAt &&
      saved.recordId >= latest.record.id)
    ? saved.account
    : undefined;
}

/** Read every cursor saved by earlier launch-history pruning. */
export function readRotationCursors(db: Database): RotationCursors {
  const rows = db
    .query(
      "SELECT repo, stage, account, created_at, record_id FROM account_rotation_cursors",
    )
    .all() as Array<{
    repo: string;
    stage: ServedStage;
    account: string;
    created_at: string;
    record_id: string;
  }>;
  return new Map(
    rows.map((row) => [
      rotationCursorKey(row.repo, row.stage),
      {
        account: row.account,
        createdAt: row.created_at,
        recordId: row.record_id,
      },
    ]),
  );
}

/**
 * Save each repository and stage's latest cursor in the caller's pruning
 * transaction. A cursor survives its launch record, and an older record
 * rewritten later cannot move it back.
 */
export function persistRotationCursors(
  db: Database,
  records: readonly ReadRecord[],
): void {
  const latest = new Map<string, ScopedRotationCursor>();
  for (const { record } of records) {
    const stage = launchStage(record);
    const key = rotationCursorKey(record.repo, stage);
    const seen = latest.get(key);
    if (
      seen === undefined ||
      record.createdAt > seen.createdAt ||
      (record.createdAt === seen.createdAt && record.id >= seen.recordId)
    )
      latest.set(key, {
        repo: record.repo,
        stage,
        account: record.account,
        createdAt: record.createdAt,
        recordId: record.id,
      });
  }
  const write = db.query(
    `INSERT INTO account_rotation_cursors (repo, stage, account, created_at, record_id)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (repo, stage) DO UPDATE SET
         account = excluded.account,
         created_at = excluded.created_at,
         record_id = excluded.record_id
       WHERE excluded.created_at > account_rotation_cursors.created_at
          OR (excluded.created_at = account_rotation_cursors.created_at
            AND excluded.record_id >= account_rotation_cursors.record_id)`,
  );
  for (const cursor of latest.values())
    write.run(
      cursor.repo,
      cursor.stage,
      cursor.account,
      cursor.createdAt,
      cursor.recordId,
    );
}
