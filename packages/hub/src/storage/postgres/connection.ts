// Scope: the Hub's store in PostgreSQL: its provisioning, its identity, and the
// store of a Hub without a recovery log, which only tests open.
import type { TransactionSQL } from "bun";
import { sql } from "drizzle-orm/sql";
import {
  first,
  ForeignInstance,
  HubStorageError,
  identifier,
  type ListenerStorageConfig,
  type Queries,
  readHead,
  requirePartitions,
  safeInteger,
  storedInteger,
  type StoreEngine,
  storeWriter,
} from "../connection.ts";
import { directoryOperations } from "../directory.ts";
import { decidingSession, refusal } from "./deciding-session.ts";
import {
  lookAtSchema,
  migratePostgresHub,
  requirePostgresHub,
} from "./schema.ts";
import { type PostgresServer, serverOf } from "./server.ts";

type Instance = ListenerStorageConfig["instance"];

export interface PostgresStoreConfig extends PostgresServer {
  readonly instance: Instance;
  /** Where the count of commits is kept outside the database as well. After a
   * crash it proves that this is the database the Hub wrote last. */
  readonly runPath?: string;
}

export const postgresEngine = (
  transaction: StoreEngine["transaction"],
): StoreEngine => ({ transaction, headLock: sql` FOR UPDATE`, refusal });

interface InstanceRoot {
  readonly instance_id: string;
  readonly generation: bigint;
  readonly manifest_digest: string;
}

function requireRoot(root: InstanceRoot | undefined, pin: Instance) {
  if (
    !root ||
    root.instance_id !== pin.instanceId ||
    // Each restore moves the stored generation past the provisioned one.
    storedInteger(root.generation, "instance_root.generation", 1) <
      pin.generation ||
    root.manifest_digest !== pin.manifestDigest
  )
    throw new ForeignInstance();
}

export function requireInstance(db: Queries, pin: Instance) {
  requireRoot(
    first<InstanceRoot>(
      db,
      sql`SELECT instance_id,generation,manifest_digest FROM instance_root WHERE singleton=1`,
    ),
    pin,
  );
  requirePartitions(db.all(sql`SELECT p,kind FROM partition_head`));
}

export function requireConfig({ instance, timeoutMs }: PostgresStoreConfig) {
  const { instanceId, generation, manifestDigest } = instance;
  // Half of it is for statements, and a new session takes several.
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000)
    throw new HubStorageError("invalid-input", "invalid PostgreSQL deadline");
  identifier(instanceId);
  identifier(manifestDigest);
  safeInteger(generation, "pinned generation", 1);
}

/** Give a database without an identity this one, and refuse another's. A
 * database that already holds its identity is only read, so provisioning at the
 * current version makes no write. */
async function takeIdentity(tx: TransactionSQL, instance: Instance) {
  const [existing] =
    await tx`SELECT instance_id,generation,manifest_digest FROM instance_root WHERE singleton=1`;
  if (existing) {
    requireRoot(existing, instance);
    return;
  }
  const { instanceId, generation, manifestDigest } = instance;
  const [added] = await tx`
    INSERT INTO instance_root VALUES (1,${instanceId},${generation},${manifestDigest},0)
    ON CONFLICT DO NOTHING RETURNING 1`;
  if (added)
    await tx`INSERT INTO partition_head VALUES
      ('directory','directory',0,NULL,NULL),('work','work',0,NULL,NULL)`;
  const [root] =
    await tx`SELECT instance_id,generation,manifest_digest FROM instance_root WHERE singleton=1`;
  requireRoot(root, instance);
}

/** Bring a dedicated database to the current schema and give it its identity,
 * both in one transaction: a database of another instance is refused as it was,
 * so that its own Hub can still open it. `signal` ends the wait early. */
export async function provisionPostgres(
  config: PostgresStoreConfig,
  signal?: AbortSignal,
): Promise<void> {
  requireConfig(config);
  const { instance } = config;
  const server = serverOf(config);
  try {
    await migratePostgresHub(server, {
      signal,
      beforeCommit: (tx) => takeIdentity(tx, instance),
    });
  } finally {
    await server.close({ timeout: 1 });
  }
  const connection = decidingSession(config);
  try {
    requireInstance(connection.db, instance);
  } finally {
    connection.close();
  }
}

/** Whether `provisionPostgres` would change a database that a Hub may have
 * served from. Another instance's is refused. This only looks. */
export async function needsPostgresUpgrade(
  config: PostgresStoreConfig,
): Promise<boolean> {
  requireConfig(config);
  const server = serverOf(config);
  try {
    let needs = false;
    await lookAtSchema(server, async (tx, isCurrent) => {
      const [root] =
        await tx`SELECT instance_id,generation,manifest_digest FROM instance_root WHERE singleton=1`;
      if (!root) return;
      requireRoot(root, config.instance);
      needs = !isCurrent;
    });
    return needs;
  } finally {
    await server.close({ timeout: 1 });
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
  const { db, transaction, close } = decidingSession(config);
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
