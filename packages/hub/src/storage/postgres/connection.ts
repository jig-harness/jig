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
import {
  migratePostgresHub,
  requirePostgresHub,
  withinMinute,
} from "./schema.ts";
import { type PostgresServer, serverOf } from "./server.ts";
import { ended, openSession, type PostgresSession } from "./session.ts";
import { standstill } from "./standstill.ts";

type Instance = ListenerStorageConfig["instance"];

export interface PostgresStoreConfig extends PostgresServer {
  readonly instance: Instance;
}

/** One session after another. A lost one is replaced only once the server is
 * rid of it. When that can't be seen, everything here pauses for good. */
function keptSession(server: PostgresServer) {
  const waits = standstill(server.timeoutMs);
  let session = waits.recover(() => openSession(server, waits));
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
    let next: PostgresSession | undefined;
    try {
      next = openSession(server, waits);
      if (ended(next, backend)) {
        session = next;
        return;
      }
    } catch (error) {
      if (!(error instanceof PostgresFailure)) throw error;
    }
    next?.close();
    pause();
  }

  return {
    send,
    replace: () => waits.recover(replace),
    recover: waits.recover,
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

/** Whether the server committed a transaction whose session is gone. Without
 * an answer to that, everything pauses. */
function committed(session: KeptSession, transaction: unknown): boolean {
  let status: unknown;
  try {
    status = session.send("SELECT pg_xact_status($1::text::xid8) AS status", [
      transaction,
    ])[0]?.status;
  } catch (error) {
    if (!(error instanceof PostgresFailure)) throw error;
  }
  if (status === "committed") return true;
  if (status === "aborted") return false;
  return session.pause();
}

/** Leave nothing of the open transaction, and be ready for the next one. A
 * session that did not confirm its rollback may still hold the transaction, so
 * it decides nothing more. */
function undo(session: KeptSession) {
  try {
    if (!session.lost) session.send("ROLLBACK");
  } catch (error) {
    if (!(error instanceof PostgresFailure)) throw error;
    session.close();
  }
  if (session.lost) session.replace();
}

/** The connection that decisions run on. After a lost answer it finds out what
 * became of the transaction before anything else runs. */
function postgresConnection(server: PostgresServer) {
  const session = keptSession(server);
  const inside = queriesOf(session.send);
  let isDeciding = false;

  function transaction<Result>(decide: (tx: Queries) => Result): Result {
    // The inner `COMMIT` would store the first half of the outer decision.
    if (isDeciding)
      throw new HubStorageError("storage-error", "a decision inside another");
    isDeciding = true;
    try {
      return decideOnce(decide);
    } finally {
      isDeciding = false;
    }
  }

  function decideOnce<Result>(decide: (tx: Queries) => Result): Result {
    let result: Result;
    let id: unknown;
    try {
      session.send("BEGIN ISOLATION LEVEL READ COMMITTED");
      result = decide(inside);
      // Once a statement failed, this one does too: PostgreSQL would answer a
      // `COMMIT` with a rollback and no error.
      id = session.send("SELECT pg_current_xact_id()::text AS id")[0]?.id;
    } catch (error) {
      if (!(error instanceof PostgresPaused))
        session.recover(() => undo(session));
      throw error;
    }
    try {
      session.send("COMMIT");
      return result;
    } catch (error) {
      const landed = session.recover(() => {
        // The server refused it, or it was never sent.
        if (!session.lost) return undo(session);
        session.replace();
        return committed(session, id);
      });
      if (landed) return result;
      throw error;
    }
  }

  return {
    /** For reads outside a decision. */
    db: queriesOf((text, params) => {
      try {
        return session.send(text, params);
      } catch (error) {
        // An open decision keeps its lost session until it is undone. On a new
        // one, the rest of it would be stored alone.
        if (session.lost && !isDeciding && !(error instanceof PostgresPaused))
          session.replace();
        throw error;
      }
    }),
    transaction,
    close: session.close,
  };
}

/** Another session held what this one needed, and nothing was changed: a lock
 * that took too long, a deadlock, a conflict between two transactions. Or the
 * Hub had waited as long as it may, and undid what it had. */
const CONTENDED: readonly string[] = ["55P03", "40P01", "40001", "deadline"];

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

function requireConfig({ instance, timeoutMs }: PostgresStoreConfig) {
  const { instanceId, generation, manifestDigest } = instance;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
    throw new HubStorageError("invalid-input", "invalid PostgreSQL deadline");
  identifier(instanceId);
  identifier(manifestDigest);
  safeInteger(generation, "pinned generation", 1);
}

/** Bring a dedicated database to the current schema and give it its identity.
 * A run that was interrupted is finished by the next one, and a database of
 * another instance is refused. `signal` ends its wait early. */
export async function provisionPostgres(
  config: PostgresStoreConfig,
  signal?: AbortSignal,
): Promise<void> {
  requireConfig(config);
  const { instance } = config;
  const server = serverOf(config);
  try {
    await migratePostgresHub(server, { signal });
    await withinMinute(server, signal, async (tx) => {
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
 * It has the operations whose statements PostgreSQL is known to run. `signal`
 * ends the wait for the checks early. */
export async function openPostgresStorage(
  config: PostgresStoreConfig,
  signal?: AbortSignal,
) {
  requireConfig(config);
  const server = serverOf(config);
  try {
    await requirePostgresHub(server, signal);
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
