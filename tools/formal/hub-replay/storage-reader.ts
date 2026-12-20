// What a storage replay reads back: the stored rows projected into the state
// the Hub serves and the records that survive a crash. Durable records are
// read through a separate connection, as a restarted Hub would.

import { Database } from "bun:sqlite";
import { targetKey } from "../../../packages/hub/src/storage/work.ts";
import { branch } from "../../design/hub-storage-fixture.ts";
import { ReplayCaseError } from "./cases.ts";
import type { DurableFacet, Revision, StateFacet } from "./compare.ts";
import { attemptOf, hex, hostIdOf, hostOf, unhex } from "./identifiers.ts";

/** The model's word for a stored effect kind; any other kind keeps its own. */
const EFFECT_KINDS: Record<string, string> = {
  launch: "launch",
  "tracker.write": "external-write",
};

/** The model revision a stored grant revision of a host stands for, or a text
    that equals no model revision. */
export type ModelRevision = (host: number, stored: number) => Revision;

interface EffectRow {
  reservation: string;
  status: string;
  invocation: string | null;
  effect_kind: string;
  work_id: string;
  attempt_no: number;
  host_id: string;
  grant_rev: number;
}

interface TargetRow {
  resource_kind: string;
  resource_id: string;
  reservation: string | null;
  invocation: string | null;
  owned: number;
}

/** The one resource every attempt of a replay claims. */
const TARGET = targetKey(branch);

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
      settled effect that still holds the target shows. A lock on another
      resource, a second lock, or one its effect's own attempt does not hold
      names no effect of the model. */
  private targetHeldBy(db: Database): number | null {
    const [row, second] = db
      .query<TargetRow, []>(
        `SELECT t.resource_kind,t.resource_id,t.reservation,e.invocation,
           t.reservation IS NULL OR (e.work_id=t.work_id AND e.attempt_no=t.attempt_no) AS owned
         FROM exclusive_target t LEFT JOIN effect e
           ON e.p=t.p AND e.reservation=t.reservation
         WHERE t.p='work'`,
      )
      .all();
    if (!row) return null;
    const expected =
      row.resource_kind === TARGET.kind && row.resource_id === TARGET.id;
    if (second || !expected || !row.owned) return Number.NaN;
    return row.reservation === null || row.invocation === null
      ? null
      : unhex(row.reservation);
  }

  /** The lease still held: not ended, not closed and not revoked since it was
      claimed. A later grant revision leaves the lease held but unusable; a
      revocation ends it. The model holds one lease at a time, so two held at
      once read as one of no attempt. */
  private liveLease(db: Database) {
    const rows = db
      .query<
        {
          work_id: string;
          attempt_no: number;
          host_id: string;
          expires_ms: number;
          grant_rev: number;
        },
        [number]
      >(
        `SELECT a.work_id,a.attempt_no,a.host_id,a.expires_ms,r.grant_rev FROM attempt a
         JOIN attempt_recovery r ON r.p=a.p AND r.work_id=a.work_id AND r.attempt_no=a.attempt_no
         WHERE a.p='work' AND a.terminal IS NULL AND a.expires_ms>? ORDER BY a.granted_ms,a.work_id`,
      )
      .all(this.now());
    const [row, second] = rows.filter(
      (held) => !this.revokedSince(db, held.host_id, Number(held.grant_rev)),
    );
    if (!row) return undefined;
    const host = hostOf(row.host_id);
    return {
      attempt: second
        ? Number.NaN
        : attemptOf(row.work_id, Number(row.attempt_no)),
      host,
      grantRevision: this.modelRevision(host, Number(row.grant_rev)),
      expires: Number(row.expires_ms),
    };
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

  /** When the first reservation nobody consumed lapses. */
  reservationExpiry(): number | undefined {
    const row = this.db
      .query<{ ends: number | null }, []>(
        "SELECT min(expires_ms) AS ends FROM effect WHERE p='work' AND status='reserved'",
      )
      .get();
    return row?.ends === null || row === null ? undefined : Number(row.ends);
  }

  /** Where the stored Hub stands: the fence it recorded, its recovery epoch
      and authority generation, and when its quarantine ends. */
  standing() {
    const row = this.db
      .query<
        { fence: number; epoch: number; generation: number; until: number },
        []
      >(
        `SELECT p.fence,p.epoch,r.generation,r.quarantine_until AS until
         FROM recovery_position p JOIN instance_root r ON r.singleton=p.singleton`,
      )
      .get();
    if (!row) throw new ReplayCaseError("The stored Hub has no position");
    return row;
  }

  private effectRows(db: Database) {
    return db
      .query<EffectRow, []>(
        `SELECT e.reservation,e.status,e.invocation,e.effect_kind,e.work_id,e.attempt_no,a.host_id,r.grant_rev
         FROM effect e
         LEFT JOIN attempt a ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
         LEFT JOIN attempt_recovery r ON r.p=e.p AND r.work_id=e.work_id AND r.attempt_no=e.attempt_no
         ORDER BY e.reservation`,
      )
      .all();
  }

  readState(hosts: readonly number[]): Omit<StateFacet, "quarantine"> {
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
          attempt: attemptOf(row.work_id, Number(row.attempt_no)),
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
