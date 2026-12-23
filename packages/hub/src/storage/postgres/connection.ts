// Scope: the Hub's store in PostgreSQL: its provisioning, its identity and the
// connection that its decisions run on. No Hub opens one yet.
import { sql } from "drizzle-orm/sql";
import {
  first,
  ForeignInstance,
  HubStorageError,
  identifier,
  type ListenerStorageConfig,
  type Queries,
  readHead,
  refuse,
  safeInteger,
  type StoreEngine,
  storeWriter,
} from "../connection.ts";
import { directoryOperations } from "../directory.ts";
import { postgresStatement } from "./dialect.ts";
import { PostgresFailure, PostgresPaused } from "./failure.ts";
import { migratePostgresHub, requirePostgresHub } from "./schema.ts";
import { type PostgresServer, serverOf } from "./server.ts";
import { ended, openSession } from "./session.ts";

type Instance = ListenerStorageConfig["instance"];

export interface PostgresStoreConfig extends PostgresServer {
  readonly instance: Instance;
}

/** One session after another. A lost one is replaced only once the server is
 * rid of it. When that can't be seen, everything here pauses for good. */
function keptSession(server: PostgresServer) {
  let session = openSession(server);
  let paused = false;

  function pause(): never {
    paused = true;
    throw new PostgresPaused();
  }

  function send(text: string, params?: readonly unknown[]) {
    if (paused) throw new PostgresPaused();
    return session.send(text, params);
  }

  /** Put a new session in the lost one's place. */
  function replace() {
    const { backend } = session;
    try {
      const next = openSession(server);
      if (ended(next, backend)) {
        session = next;
        return;
      }
      next.close();
    } catch (error) {
      if (!(error instanceof PostgresFailure)) throw error;
    }
    pause();
  }

  return {
    send,
    replace,
    pause,
    get lost() {
      return session.lost;
    },
    close: () => session.close(),
  };
}

type KeptSession = ReturnType<typeof keptSession>;

const queriesOf = (send: KeptSession["send"]): Queries => {
  const statement = (query: Parameters<Queries["all"]>[0]) => {
    if (typeof query === "string") return send(query);
    const { text, params } = postgresStatement(query.getSQL());
    return send(text, params);
  };
  return {
    all: statement,
    run: (query) => void statement(query),
  } as Queries;
};

/** Whether the server committed a transaction whose session is gone. */
function committed(session: KeptSession, transaction: unknown): boolean {
  const [found] = session.send(
    "SELECT pg_xact_status($1::text::xid8) AS status",
    [transaction],
  );
  if (found?.status === "committed") return true;
  if (found?.status === "aborted") return false;
  return session.pause();
}

/** Leave nothing of the open transaction, and be ready for the next one. */
function undo(session: KeptSession) {
  try {
    if (!session.lost) session.send("ROLLBACK");
  } catch (error) {
    if (!session.lost) throw error;
  }
  if (session.lost) session.replace();
}

/** The connection that decisions run on. After a lost answer it finds out what
 * became of the transaction before anything else runs. */
function postgresConnection(server: PostgresServer) {
  const session = keptSession(server);
  const inside = queriesOf(session.send);

  function transaction<Result>(decide: (tx: Queries) => Result): Result {
    let result: Result;
    let id: unknown;
    try {
      session.send("BEGIN ISOLATION LEVEL READ COMMITTED");
      result = decide(inside);
      // Once a statement failed, this one does too: PostgreSQL would answer a
      // `COMMIT` with a rollback and no error.
      id = session.send("SELECT pg_current_xact_id()::text AS id")[0]?.id;
    } catch (error) {
      if (!(error instanceof PostgresPaused)) undo(session);
      throw error;
    }
    try {
      session.send("COMMIT");
      return result;
    } catch (error) {
      if (!session.lost) throw error;
      session.replace();
      if (committed(session, id)) return result;
      throw error;
    }
  }

  return {
    /** For reads outside a decision. */
    db: queriesOf((text, params) => {
      try {
        return session.send(text, params);
      } catch (error) {
        if (session.lost && !(error instanceof PostgresPaused))
          session.replace();
        throw error;
      }
    }),
    transaction,
    close: session.close,
  };
}

/** Another session held what this one needed, and nothing was changed: a lock
 * that took too long, a deadlock, a conflict between two transactions. */
const CONTENDED: readonly string[] = ["55P03", "40P01", "40001"];

function refusal(error: unknown) {
  if (error instanceof PostgresPaused) return refuse("recovery-paused");
  if (!(error instanceof PostgresFailure) || !CONTENDED.includes(error.code))
    return undefined;
  return { ok: false, code: "busy", postgresCode: error.code } as const;
}

const postgresEngine = (
  transaction: StoreEngine["transaction"],
): StoreEngine => ({ transaction, headLock: sql` FOR UPDATE`, refusal });

function requireInstance(db: Queries, pin: Instance) {
  const root = first<{
    instance_id: string;
    generation: bigint;
    manifest_digest: string;
  }>(
    db,
    sql`SELECT instance_id,generation,manifest_digest FROM instance_root WHERE singleton=1`,
  );
  if (
    !root ||
    root.instance_id !== pin.instanceId ||
    // Each restore moves the stored generation past the provisioned one.
    safeInteger(root.generation, "instance_root.generation", 1) <
      pin.generation ||
    root.manifest_digest !== pin.manifestDigest
  )
    throw new ForeignInstance();
  for (const key of ["directory", "work"])
    if (
      !first(
        db,
        sql`SELECT 1 FROM partition_head WHERE p=${key} AND kind=${key}`,
      )
    )
      throw new HubStorageError("invalid-database", `missing ${key} partition`);
}

function requirePin({ instanceId, generation, manifestDigest }: Instance) {
  identifier(instanceId);
  identifier(manifestDigest);
  safeInteger(generation, "pinned generation", 1);
}

/** Bring a dedicated database to the current schema and give it its identity.
 * A run that was interrupted is finished by the next one, and a database of
 * another instance is refused. */
export async function provisionPostgres(
  config: PostgresStoreConfig,
): Promise<void> {
  const { instance } = config;
  requirePin(instance);
  const server = serverOf(config);
  try {
    await migratePostgresHub(server);
    await server.begin(async (tx) => {
      const { instanceId, generation, manifestDigest } = instance;
      // The row's key lets only one of two provisioners write its identity.
      const [added] = await tx`
        INSERT INTO instance_root VALUES (1,${instanceId},${generation},${manifestDigest},0)
        ON CONFLICT DO NOTHING RETURNING 1`;
      if (added)
        await tx`INSERT INTO partition_head VALUES
          ('directory','directory',0,NULL,NULL),('work','work',0,NULL,NULL)`;
    });
  } finally {
    await server.close({ timeout: 1 });
  }
  const connection = postgresConnection(config);
  try {
    requireInstance(connection.db, instance);
  } finally {
    connection.close();
  }
}

/** Open a provisioned PostgreSQL store before independent authority is enabled.
 * It has the operations whose statements PostgreSQL is known to run. */
export async function openPostgresStorage(config: PostgresStoreConfig) {
  requirePin(config.instance);
  const server = serverOf(config);
  try {
    await requirePostgresHub(server);
  } finally {
    await server.close({ timeout: 1 });
  }
  const { db, transaction, close } = postgresConnection(config);
  try {
    requireInstance(db, config.instance);
  } catch (error) {
    close();
    throw error;
  }
  const mutate = storeWriter(postgresEngine(transaction));
  return {
    ...directoryOperations(db, mutate),
    db,
    mutate,
    partitionHead: (partition: string) => readHead(db, partition),
    [Symbol.dispose]: close,
  };
}
