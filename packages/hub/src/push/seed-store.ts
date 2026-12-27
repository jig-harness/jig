// Scope: the companion database's resumable Push seed. Unsealed rows can be
// discarded because their Hub writer never passed the capture boundary.
import type { Database } from "bun:sqlite";

export interface SeedPull {
  readonly workId: string;
  readonly repoId: string;
  readonly expiresAtMs: number | null;
  readonly keys: readonly string[];
}

interface SeedBoundary {
  readonly serial: number;
  readonly atMs: number;
}

export function clearReadyPullBatch(
  db: Database,
  instanceId: string,
  limit: number,
): boolean {
  return (
    db.run(
      `DELETE FROM push_ready_pull WHERE rowid IN (
         SELECT rowid FROM push_ready_pull WHERE instance_id=? LIMIT ?
       )`,
      [instanceId, limit],
    ).changes === limit
  );
}

export function pushSeedStore(db: Database, instanceId: string) {
  function discardUnsealedBatch(limit: number): boolean {
    return (
      db.run(
        `DELETE FROM push_seed_pull WHERE rowid IN (
         SELECT rowid FROM push_seed_pull WHERE instance_id=? LIMIT ?
       )`,
        [instanceId, limit],
      ).changes === limit
    );
  }

  function boundary() {
    return (
      db
        .query<SeedBoundary & { clearing: number }, [string]>(
          "SELECT serial, at_ms AS atMs, clearing_ready AS clearing FROM push_seed WHERE instance_id=?",
        )
        .get(instanceId) ?? undefined
    );
  }

  return {
    boundary,
    discardUnsealedBatch,
    stage(entries: readonly SeedPull[]): void {
      db.transaction(() => {
        for (const entry of entries) {
          db.run(
            `INSERT INTO push_seed_pull(instance_id, work_id, repo_id, expires_at_ms, keys)
             VALUES (?, ?, ?, ?, ?)`,
            [
              instanceId,
              entry.workId,
              entry.repoId,
              entry.expiresAtMs,
              JSON.stringify(entry.keys),
            ],
          );
        }
      }).immediate();
    },
    seal({ serial, atMs }: SeedBoundary): void {
      db.run(
        "INSERT INTO push_seed(instance_id, serial, at_ms) VALUES (?, ?, ?)",
        [instanceId, serial, atMs],
      );
    },
    applyBatch({ serial, atMs }: SeedBoundary, limit: number): boolean {
      return db
        .transaction(() => {
          const sealed = boundary();
          if (sealed?.serial !== serial || sealed.atMs !== atMs) return true;
          if (sealed.clearing) {
            if (clearReadyPullBatch(db, instanceId, limit)) return false;
            db.run(
              "UPDATE push_seed SET clearing_ready=0 WHERE instance_id=?",
              [instanceId],
            );
          }
          const batch = db
            .query<
              {
                work_id: string;
                repo_id: string;
                expires_at_ms: number | null;
                keys: string;
              },
              [string, number]
            >(
              `SELECT work_id, repo_id, expires_at_ms, keys FROM push_seed_pull
           WHERE instance_id=? ORDER BY work_id LIMIT ?`,
            )
            .all(instanceId, limit);
          for (const entry of batch) {
            // A key already active at the boundary is backlog for every device.
            // Keep the original serial if a previous drain already observed it.
            db.run(
              `INSERT OR IGNORE INTO push_transition(instance_id, dedup_key, first_serial, seen_at_ms)
             SELECT ?, value, 0, ? FROM json_each(?)`,
              [instanceId, atMs, entry.keys],
            );
            if (entry.expires_at_ms !== null) {
              db.run("INSERT INTO push_ready_pull VALUES (?, ?, ?, ?)", [
                instanceId,
                entry.work_id,
                entry.repo_id,
                entry.expires_at_ms,
              ]);
            }
            db.run(
              "DELETE FROM push_seed_pull WHERE instance_id=? AND work_id=?",
              [instanceId, entry.work_id],
            );
          }
          if (batch.length === limit) return false;

          db.run(
            `INSERT INTO push_state(instance_id, last_serial, seeded_at_ms) VALUES (?, ?, ?)
           ON CONFLICT(instance_id) DO UPDATE SET last_serial=excluded.last_serial,
             seeded_at_ms=excluded.seeded_at_ms`,
            [instanceId, serial, atMs],
          );
          db.run("DELETE FROM push_seed WHERE instance_id=?", [instanceId]);
          return true;
        })
        .immediate();
    },
  };
}
