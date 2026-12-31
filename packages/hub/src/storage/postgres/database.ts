// Scope: a Hub's PostgreSQL database, for the program that provisions, checks,
// rehearses and recovers it.
import { sql } from "drizzle-orm/sql";
import {
  first,
  type ListenerStorageConfig,
  type Queries,
} from "../connection.ts";
import type { HubDatabase } from "../database.ts";
import { isLastRun, type Progress } from "../origin.ts";
import { rehearseStore } from "../rehearsal.ts";
import {
  needsPostgresUpgrade,
  provisionPostgres,
  requireConfig,
  requireInstance,
} from "./connection.ts";
import {
  decidingSession,
  preparedSession,
  queriesOf,
} from "./deciding-session.ts";
import { ONE_MOMENT, READ_ONLY } from "./reading-session.ts";
import {
  ALONE,
  decidingBackend,
  patience,
  RECOVERY_PATIENCE,
  recoverPostgresStorage,
} from "./recovery-store.ts";
import { requireRoomFor, ROOM_BYTES } from "../room.ts";
import { postgresRecoveryRows } from "./row-changes.ts";
import { NUMBERED_TABLES, requirePostgresHub } from "./schema.ts";
import { serverOf } from "./server.ts";
import { standstill } from "./standstill.ts";

/** How long the Hub may stand still for its database. */
const TIMEOUT_MS = 5_000;

export function postgresDatabase(
  config: ListenerStorageConfig & { readonly url: string },
): HubDatabase {
  const { databasePath, instance, url } = config;
  const store = {
    ...config,
    url,
    timeoutMs: TIMEOUT_MS,
    runPath: databasePath,
  };
  requireConfig(store);

  /** Read at one moment, on a session of its own. */
  function readAny<Result>(read: (db: Queries) => Result): Result {
    const session = preparedSession(store, standstill(TIMEOUT_MS, false), [
      READ_ONLY,
      ONE_MOMENT,
      "BEGIN",
    ]);
    try {
      return read(queriesOf(session.send));
    } finally {
      session.close();
    }
  }
  const read = <Result>(run: (db: Queries) => Result) =>
    readAny((db) => {
      requireInstance(db, instance);
      return run(db);
    });

  /** A session that may write, on this Hub's own database. */
  const writing = () =>
    decidingSession(
      store,
      standstill(TIMEOUT_MS, false),
      [patience(RECOVERY_PATIENCE)],
      (db) => requireInstance(db, instance),
    );

  const progress = (db: Queries): Progress => {
    const row = first<{ fence: bigint; commits: bigint }>(
      db,
      sql`SELECT fence,commits FROM database_origin WHERE singleton=1`,
    );
    return {
      fence: Number(row?.fence ?? 0),
      commits: Number(row?.commits ?? 0),
    };
  };

  async function verify() {
    const server = serverOf(store);
    try {
      await requirePostgresHub(server);
    } finally {
      await server.close({ timeout: 1 });
    }
    read(() => undefined);
  }

  return {
    provision: () => provisionPostgres(store),
    needsUpgrade: () => needsPostgresUpgrade(store),
    isProvisioned: async () =>
      readAny((db) => {
        const [found] = db.all<{ root: string | null }>(
          sql`SELECT to_regclass('instance_root')::text AS root`,
        );
        return Boolean(
          found?.root &&
            first(
              db,
              sql`SELECT 1 AS found FROM instance_root WHERE singleton=1`,
            ),
        );
      }),
    // Nothing in a restored database says so. Its count of commits does.
    isCopy: async () => false,
    verify,
    isUnused: async () =>
      read(
        (db) =>
          progress(db).fence === 0 &&
          !first(
            db,
            sql`SELECT 1 AS found FROM partition_head WHERE applied_seq>0 LIMIT 1`,
          ),
      ),
    lastFence: async () => read(progress).fence,
    isLastRuns: async (recorded) =>
      isLastRun(databasePath, recorded, () => read(progress)),
    decider: async (known) => readAny((db) => decidingBackend(db, known)),
    async requireUndecided() {
      const deciding = writing();
      try {
        deciding.begin(ALONE);
      } finally {
        deciding.close();
      }
    },
    read: async (run) => read(run),
    fill(write) {
      const deciding = writing();
      const { db } = deciding;
      try {
        deciding.begin(ALONE);
        write(db, sql`OVERRIDING SYSTEM VALUE`);
        for (const table of NUMBERED_TABLES)
          db.all(
            sql.raw(`SELECT setval(pg_get_serial_sequence('${table}','rowid'),max(rowid)) AS last
              FROM ${table} HAVING max(rowid) IS NOT NULL`),
          );
        const { fence } = progress(db);
        deciding.commit(() => progress(db).fence === fence);
      } finally {
        deciding.close();
      }
    },
    rehearse: (options) =>
      rehearseStore(config, options, async () => {
        await verify();
        return {
          read,
          async trial(replay) {
            const deciding = writing();
            const { db } = deciding;
            try {
              // A Hub that serves waits meanwhile, and this ends undone.
              deciding.begin(ALONE);
              await replay({ db, ...postgresRecoveryRows(db) });
            } finally {
              deciding.close();
            }
          },
        };
      }),
    recover: (options) => recoverPostgresStorage(store, options),
    requireRoom: async (others) =>
      requireRoomFor([databasePath, ...others], () => {
        const deciding = writing();
        const { db } = deciding;
        try {
          // Its rows are too short to be compressed. This ends undone.
          deciding.begin(ALONE);
          db.run(sql`CREATE TEMP TABLE jig_room (filler text) ON COMMIT DROP`);
          db.run(
            sql`INSERT INTO jig_room SELECT repeat('x',1000) FROM generate_series(1,${Math.ceil(ROOM_BYTES / 1_000)})`,
          );
        } finally {
          deciding.close();
        }
      }),
    snapshot: async () =>
      read((db) => {
        const root = first<{
          version: bigint;
          quarantine_until: bigint;
          generation: bigint;
        }>(
          db,
          sql`SELECT (SELECT version FROM hub_schema) AS version,quarantine_until,generation
            FROM instance_root WHERE singleton=1`,
        );
        return {
          schemaVersion: Number(root?.version),
          quarantineEndsAtMs: Number(root?.quarantine_until),
          authorityGeneration: Number(root?.generation),
          partitions: db.all<{
            p: string;
            applied_seq: bigint;
            entry_digest: string | null;
          }>(
            sql`SELECT p,applied_seq,entry_digest FROM partition_head ORDER BY p`,
          ),
        };
      }),
  };
}
