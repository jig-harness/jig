// What a storage replay reads back: the stored rows projected into the state
// the Hub serves and the records that survive a crash. Durable records are
// read through a separate connection, as a restarted Hub would.

import { Database } from "bun:sqlite";
import type { DurableFacet, Revision, StateFacet } from "./compare.ts";
import { hex, hostIdOf, unhex } from "./identifiers.ts";

/** The model's word for a stored effect kind; any other kind keeps its own. */
const EFFECT_KINDS: Record<string, string> = {
  launch: "launch",
  "tracker.write": "external-write",
};

const attemptOf = (workId: string) => Number(workId.slice("work-".length));
const hostOf = (hostId: string) => Number(hostId[0]);

/** The model revision a stored grant revision of a host stands for, or a text
    that equals no model revision. */
export type ModelRevision = (host: number, stored: number) => Revision;

interface EffectRow {
  reservation: string;
  status: string;
  invocation: string | null;
  effect_kind: string;
  work_id: string;
  host_id: string;
  grant_rev: number;
}

export class StorageReader {
  private readonly db: Database;
  private readonly databasePath: string;
  private readonly now: () => number;
  private readonly modelRevision: ModelRevision;

  constructor(
    db: Database,
    databasePath: string,
    now: () => number,
    modelRevision: ModelRevision,
  ) {
    this.db = db;
    this.databasePath = databasePath;
    this.now = now;
    this.modelRevision = modelRevision;
  }

  statusOf(id: number): string | undefined {
    return this.db
      .query<{ status: string }, [string]>(
        "SELECT status FROM effect WHERE reservation=?",
      )
      .get(hex(id))?.status;
  }

  /** Whether an effect that may have happened still holds its exclusive
      target. */
  heldByOpenEffect(): boolean {
    return !!this.db
      .query(
        `SELECT 1 FROM exclusive_target t JOIN effect e
           ON e.p=t.p AND e.reservation=t.reservation
         WHERE t.p='work'
           AND e.status IN ('possibly-started','possibly-sent','running','escalated')`,
      )
      .get();
  }

  /** The admitted effect the exclusive target names, whatever its status, so a
      settled effect that still holds the target shows. */
  private targetHeldBy(db: Database): number | null {
    const row = db
      .query<{ reservation: string }, []>(
        `SELECT e.reservation FROM exclusive_target t JOIN effect e
           ON e.p=t.p AND e.reservation=t.reservation
         WHERE t.p='work' AND e.invocation IS NOT NULL ORDER BY e.reservation`,
      )
      .get();
    return row ? unhex(row.reservation) : null;
  }

  /** The earliest lease still held: not ended, not closed and not revoked
      since it was claimed. A later grant revision leaves the lease held but
      unusable; a revocation ends it. */
  private liveLease(db: Database) {
    const rows = db
      .query<
        {
          work_id: string;
          host_id: string;
          expires_ms: number;
          grant_rev: number;
        },
        [number]
      >(
        `SELECT a.work_id,a.host_id,a.expires_ms,r.grant_rev FROM attempt a
         JOIN attempt_recovery r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
         WHERE a.p='work' AND a.terminal IS NULL AND a.expires_ms>? ORDER BY a.granted_ms,a.work_id`,
      )
      .all(this.now());
    for (const row of rows) {
      if (this.revokedSince(db, row.host_id, Number(row.grant_rev))) continue;
      return {
        attempt: attemptOf(row.work_id),
        host: hostOf(row.host_id),
        grantRevision: this.modelRevision(
          hostOf(row.host_id),
          Number(row.grant_rev),
        ),
        expires: Number(row.expires_ms),
      };
    }
    return undefined;
  }

  private revokedSince(
    db: Database,
    hostId: string,
    grantRev: number,
  ): boolean {
    return !!db
      .query(
        `SELECT 1 FROM event_record WHERE p='directory' AND family='audit' AND binding='grant'
         AND entity=? AND revision>? AND body LIKE '%"decision":"disabled"%'`,
      )
      .get(hostId, grantRev);
  }

  /** The enabled grant revision: null when both partitions record the same
      disabled revision, and a text that equals no model revision when a
      partition is missing or they disagree. */
  private enabledGrant(db: Database, host: number): Revision | null {
    const rows = db
      .query<{ grant_rev: number; enabled: number }, [string]>(
        "SELECT grant_rev,enabled FROM access_revision WHERE p IN ('directory','work') AND subject=?",
      )
      .all(hostIdOf(host));
    const [a, b] = rows;
    if (rows.length !== 2 || !a || !b)
      return `grant recorded in ${rows.length} of 2 partitions`;
    if (a.grant_rev !== b.grant_rev || a.enabled !== b.enabled)
      return "the directory and work partitions disagree on the grant";
    return a.enabled === 1
      ? this.modelRevision(host, Number(a.grant_rev))
      : null;
  }

  liveLeaseExpiry(): number | undefined {
    return this.liveLease(this.db)?.expires;
  }

  private effectRows(db: Database) {
    return db
      .query<EffectRow, []>(
        `SELECT e.reservation,e.status,e.invocation,e.effect_kind,a.work_id,a.host_id,r.grant_rev
         FROM effect e
         LEFT JOIN attempt a ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
         LEFT JOIN attempt_recovery r ON r.p=e.p AND r.work_id=e.work_id AND r.attempt_no=e.attempt_no
         ORDER BY e.reservation`,
      )
      .all();
  }

  readState(hosts: readonly number[]): StateFacet {
    const db = this.db;
    const lease = this.liveLease(db);
    return {
      grants: hosts.map((host) => ({
        host,
        enabled: this.enabledGrant(db, host),
      })),
      lease: lease ? { attempt: lease.attempt, host: lease.host } : null,
      reservations: this.effectRows(db).map((row) => ({
        id: unhex(row.reservation),
        phase: row.status,
      })),
    };
  }

  /** Read through a separate connection to the file, as a restarted Hub would. */
  readDurable(): DurableFacet {
    const db = new Database(this.databasePath, {
      readonly: true,
    });
    try {
      const lease = this.liveLease(db);
      return {
        lease: lease
          ? {
              attempt: lease.attempt,
              host: lease.host,
              grantRevision: lease.grantRevision,
            }
          : null,
        reservations: this.effectRows(db).map((row) => ({
          id: unhex(row.reservation),
          state: row.status,
          invocation: row.invocation === null ? null : unhex(row.invocation),
          attempt: attemptOf(row.work_id),
          host: hostOf(row.host_id),
          effectKind: EFFECT_KINDS[row.effect_kind] ?? row.effect_kind,
          grantRevision: this.modelRevision(
            hostOf(row.host_id),
            Number(row.grant_rev),
          ),
        })),
        targetHeldBy: this.targetHeldBy(db),
      };
    } finally {
      db.close();
    }
  }
}
