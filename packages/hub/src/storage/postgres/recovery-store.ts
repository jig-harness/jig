// Scope: PostgreSQL under the one coordinator that serves both engines
// (ADR-0016, 2026-12-23). The decisions have a session of their own, and so
// have the reads of what is committed and each read of one moment.
import { type SQL, sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type ListenerStorageConfig,
  type Queries,
} from "../connection.ts";
import type { HubRecoveryOptions, OpenRecoveryStore } from "../recover.ts";
import { recoverStorage } from "../recovered.ts";
import { writeRun } from "../origin.ts";
import type { RecoveryStore, StoreReader } from "../recovery-store.ts";
import {
  type PostgresStoreConfig,
  requireConfig,
  requireInstance,
} from "./connection.ts";
import { decidingSession, queriesOf, refusal } from "./deciding-session.ts";
import { PostgresFailure } from "./failure.ts";
import { ONE_MOMENT, readingSessions } from "./reading-session.ts";
import { postgresRecoveryRows, RECORDING } from "./row-changes.ts";
import { HUB_SCHEMA_VERSION } from "../version.ts";
import { requirePostgresHub } from "./schema.ts";
import { serverOf } from "./server.ts";
import type { PostgresSession } from "./session.ts";
import { standstill } from "./standstill.ts";

/** Keeps every other Hub out until the transaction ends. It is no lock on a
 * table: the server's own upkeep takes those too, and a decision would wait for
 * it. */
export const ALONE =
  "SELECT pg_advisory_xact_lock(hashtext('jig-hub-decisions'))";

/** Who holds that lock, or who has the name `known`. A process ID alone can be
 * used again. */
export function decidingBackend(db: Queries, known?: string) {
  const isMeant =
    known === undefined
      ? sql`EXISTS (SELECT 1 FROM pg_locks AS held WHERE held.pid=a.pid AND held.granted
          AND held.locktype='advisory' AND held.objsubid=1
          AND held.database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND (held.classid::bigint<<32 | held.objid::bigint)=hashtext('jig-hub-decisions')::bigint)`
      : sql`concat_ws(' ',a.pid,extract(epoch FROM a.backend_start))=${known}`;
  return first<{ name: string }>(
    db,
    sql`SELECT concat_ws(' ',a.pid,extract(epoch FROM a.backend_start)) AS name
      FROM pg_stat_activity AS a WHERE ${isMeant} LIMIT 1`,
  )?.name;
}

/** How long the server lets a transaction wait for its Hub. A recovery reads
 * the whole log inside its own, and a decision one answer of it. A Hub whose
 * connection ends loses its transaction at once. */
export const patience = (time: string) =>
  `SET idle_in_transaction_session_timeout='${time}'`;

export const RECOVERY_PATIENCE = "10min";

type Deciding = ReturnType<typeof decidingSession>;

/** Every commit counts itself in the database, as in a SQLite file. A server
 * that took over without the last commits, or a restored one, has another
 * count, and the Hub then decides nothing on it. */
function countedCommits(
  deciding: Deciding,
  read: Queries,
  fence: number,
  runPath: string | undefined,
) {
  let commits = -1;
  let isInFile = true;
  /** The file may lack one commit and no more, or a server that lost the last
   * one would pass for this one. So the next decision waits until it stands. */
  function writeCount() {
    if (runPath === undefined) return;
    isInFile = false;
    writeRun(runPath, { fence, commits });
    isInFile = true;
  }
  function isCounted() {
    try {
      if (!isInFile) writeCount();
    } catch {
      // Its disk may be full.
    }
    return isInFile;
  }
  function has(count: number, db = deciding.isOpen ? deciding.db : read) {
    const row = first<{ fence: bigint; commits: bigint }>(
      db,
      sql`SELECT fence,commits FROM database_origin WHERE singleton=1`,
    );
    return Number(row?.fence) === fence && Number(row?.commits) === count;
  }
  const run = {
    unchanged: () => commits < 0 || (has(commits) && isCounted()),
    /** Refuse a new read session on another database than the last commit's. */
    requireLast(db: Queries) {
      if (commits >= 0 && !has(commits, db))
        throw new HubStorageError(
          "invalid-database",
          "The Hub database was replaced",
        );
    },
    // The server looks after its own log.
    isLogFull: () => false,
    foldFullLog: () => undefined,
    commit() {
      const next = commits + 1;
      const counted = first(
        deciding.db,
        next
          ? sql`UPDATE database_origin SET commits=${next}
              WHERE singleton=1 AND fence=${fence} AND commits=${commits} RETURNING 1 AS counted`
          : sql`INSERT INTO database_origin VALUES (1,${fence},0,0,0) ON CONFLICT(singleton) DO UPDATE
              SET fence=excluded.fence,commits=0,folded_fence=0,folded_commits=0
              WHERE database_origin.fence<excluded.fence RETURNING 1 AS counted`,
      );
      if (!counted)
        throw new HubStorageError(
          "invalid-database",
          "The Hub database was replaced",
        );
      deciding.commit(() => has(next));
      commits = next;
      try {
        writeCount();
      } catch (error) {
        // A run may not serve without its file. Later the commit stands.
        if (commits === 0) throw error;
      }
      return commits;
    },
    // The server flushes, and the session waits for its answer.
    async commitServing(committed?: (commits: number) => void) {
      const number = run.commit();
      committed?.(number);
      return number;
    },
  };
  return run;
}

/** Readers that hold one moment. One session stays open between them, because
 * a new one costs more than most of what they read. */
function momentReaders(
  { open }: ReturnType<typeof readingSessions>,
  inUse = new Set<PostgresSession>(),
) {
  let idle: PostgresSession | undefined;

  function giveBack(session: PostgresSession) {
    inUse.delete(session);
    try {
      if (!session.lost) session.send("ROLLBACK");
    } catch (error) {
      if (!(error instanceof PostgresFailure)) throw error;
      session.close();
    }
    if (idle || session.lost) session.close();
    else idle = session;
  }

  return {
    openReader(): StoreReader {
      const session = idle && !idle.lost ? idle : open([ONE_MOMENT]);
      idle = undefined;
      inUse.add(session);
      let isClosed = false;
      const db = queriesOf((text, params) => {
        if (isClosed) throw new PostgresFailure("lost", "the reader is closed");
        return session.send(text, params);
      });
      return {
        db,
        rows: <Row>(query: SQL) => db.all<Row>(query),
        close() {
          if (isClosed) return;
          isClosed = true;
          if (inUse.has(session)) giveBack(session);
        },
      };
    },
    close() {
      idle?.close();
      for (const session of inUse) session.close();
      inUse.clear();
    },
  };
}

function postgresStore(
  server: PostgresStoreConfig,
  fence: number,
): RecoveryStore {
  const waits = standstill(server.timeoutMs, false);
  const verify = (db: Queries) => {
    requireInstance(db, server.instance);
    const schema = first<{ version: bigint }>(
      db,
      sql`SELECT version FROM hub_schema WHERE singleton=1`,
    );
    if (Number(schema?.version) !== HUB_SCHEMA_VERSION)
      throw new HubStorageError(
        "invalid-database",
        `unsupported Hub version ${schema?.version ?? "missing"}`,
      );
  };
  const deciding = decidingSession(
    server,
    waits,
    [patience(RECOVERY_PATIENCE)],
    verify,
  );
  const sessions = readingSessions(server, waits, (db) => {
    verify(db);
    run.requireLast(db);
  });
  const committed = sessions.kept();
  const read = queriesOf(committed.send);
  const run = countedCommits(deciding, read, fence, server.runPath);
  const readers = momentReaders(sessions);
  const { db, prepare, rollback } = deciding;
  const rows = postgresRecoveryRows(db);
  return {
    db,
    read,
    begin: () => deciding.begin(ALONE),
    get isOpen() {
      return deciding.isOpen;
    },
    rollback,
    run,
    apply: rows.apply,
    writes: rows.writes,
    capture() {
      prepare(RECORDING);
      return rows.capture;
    },
    serve() {
      prepare([patience("1min")]);
      waits.share();
    },
    openReader: readers.openReader,
    refusal,
    close() {
      readers.close();
      committed.close();
      deciding.close();
    },
  };
}

export const openPostgresStore =
  (config: PostgresStoreConfig): OpenRecoveryStore =>
  async (fence) => {
    const server = serverOf(config);
    try {
      await requirePostgresHub(server);
    } finally {
      await server.close({ timeout: 1 });
    }
    return postgresStore(config, fence);
  };

/** Open authority over a provisioned PostgreSQL store, only after a successful
 * fence advance and a replay of what its log holds beyond it. */
export function recoverPostgresStorage(
  config: PostgresStoreConfig & Omit<ListenerStorageConfig, "databasePath">,
  options: HubRecoveryOptions,
) {
  requireConfig(config);
  return recoverStorage(config, options, openPostgresStore(config));
}
