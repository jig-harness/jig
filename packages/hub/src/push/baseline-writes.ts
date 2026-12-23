// Scope: stage small batches before atomically publishing a push baseline.
import type { Database } from "bun:sqlite";

export interface ReadyBaseline {
  readonly workId: string;
  readonly repoId: string;
  readonly expiresAtMs: number;
}

/** The one seed in flight owns these connection-local tables. No transaction
 * remains open during a yield, so subscribe and unsubscribe can still write. */
export function stageBaselines(db: Database, instanceId: string) {
  db.transaction(() => {
    db.exec(`CREATE TEMP TABLE push_seed_ready (
        work_id TEXT PRIMARY KEY NOT NULL, repo_id TEXT NOT NULL, expires_at_ms INTEGER NOT NULL);
      CREATE TEMP TABLE push_seed_transition (dedup_key TEXT PRIMARY KEY NOT NULL)`);
  }).deferred();
  return {
    add(ready: readonly ReadyBaseline[], keys: readonly string[]) {
      if (ready.length > 0) {
        db.run(
          `INSERT INTO temp.push_seed_ready(work_id, repo_id, expires_at_ms)
           SELECT value->>'$.workId', value->>'$.repoId', value->>'$.expiresAtMs'
           FROM json_each(?)`,
          [JSON.stringify(ready)],
        );
      }
      if (keys.length > 0) {
        db.run(
          `INSERT OR IGNORE INTO temp.push_seed_transition(dedup_key)
           SELECT value FROM json_each(?)`,
          [JSON.stringify(keys)],
        );
      }
    },
    publish(serial: number, nowMs: number) {
      db.transaction(() => {
        db.run(
          "INSERT OR IGNORE INTO push_state(instance_id, last_serial, seeded_at_ms) VALUES (?, ?, ?)",
          [instanceId, serial, nowMs],
        );
        db.run("DELETE FROM push_ready_pull WHERE instance_id=?", [instanceId]);
        db.run(
          `INSERT INTO push_ready_pull(instance_id, work_id, repo_id, expires_at_ms)
           SELECT ?, work_id, repo_id, expires_at_ms FROM temp.push_seed_ready`,
          [instanceId],
        );
        db.run(
          `INSERT OR IGNORE INTO push_transition(instance_id, dedup_key, first_serial, seen_at_ms)
           SELECT ?, dedup_key, ?, ? FROM temp.push_seed_transition`,
          [instanceId, serial, nowMs],
        );
      }).immediate();
    },
    [Symbol.dispose]() {
      db.exec(
        "DROP TABLE temp.push_seed_ready; DROP TABLE temp.push_seed_transition",
      );
    },
  };
}
