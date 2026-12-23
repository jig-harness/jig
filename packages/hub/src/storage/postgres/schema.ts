// Scope: the Hub's schema in a PostgreSQL database. It is made from the same
// preserved steps as the SQLite one, so the two cannot drift apart, and names
// each place where PostgreSQL needs other words. Nothing in the Hub program
// opens such a database yet.
import type { SQL, TransactionSQL } from "bun";
import { HubStorageError } from "../connection.ts";
import { migrations } from "../schema.ts";
import { HUB_SCHEMA_VERSION } from "../version.ts";

/** One text of a SQLite step and what PostgreSQL gets in its place. */
interface Difference {
  readonly sqlite: string;
  readonly postgres: string;
}

const CONSUMED_TIME_TRIGGER = `CREATE TRIGGER effect_consumed_ms_stable
BEFORE UPDATE OF consumed_ms ON effect
WHEN OLD.consumed_ms IS NOT NULL AND NEW.consumed_ms IS NOT OLD.consumed_ms
BEGIN
  SELECT RAISE(ABORT, 'effect consumed time is immutable');
END;`;

const consumedTimeTrigger = `CREATE TRIGGER effect_consumed_ms_stable
BEFORE UPDATE OF consumed_ms ON effect FOR EACH ROW
WHEN (OLD.consumed_ms IS NOT NULL AND NEW.consumed_ms IS DISTINCT FROM OLD.consumed_ms)
EXECUTE FUNCTION refuse_consumed_ms();`;

/** `jsonb` cannot hold the character U+0000, which JSON may spell as an
 * escape. An index must not refuse a row for it, so the escape is read as the
 * replacement character. The stored text keeps it. */
const functions = String.raw`CREATE FUNCTION refuse_consumed_ms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'effect consumed time is immutable' USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE FUNCTION hub_json(body TEXT) RETURNS jsonb IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN pg_catalog.regexp_replace(body, '(?<!\\)((?:\\\\)*)\\u0000', '\1\\ufffd', 'g')::jsonb;`;

/** What each step says otherwise on PostgreSQL, in the order of the steps. A
 * step that both engines run as it is has an empty list, so a new SQLite step
 * does not compile until somebody has decided about this side too. */
const differences = [
  [
    {
      sqlite: CONSUMED_TIME_TRIGGER,
      postgres: `${functions}\n${consumedTimeTrigger}`,
    },
  ],
  [],
  [],
  [],
  [],
  [{ sqlite: CONSUMED_TIME_TRIGGER, postgres: consumedTimeTrigger }],
  [{ sqlite: "CHECK(json_valid(body))", postgres: "CHECK(body IS JSON)" }],
  [],
  [
    {
      sqlite: "source_state IS NOT 'closed' AND source_state IS NOT 'merged'",
      postgres:
        "source_state IS DISTINCT FROM 'closed' AND source_state IS DISTINCT FROM 'merged'",
    },
    {
      sqlite: "workflow IS NOT 'done' AND workflow IS NOT 'cancelled'",
      postgres:
        "workflow IS DISTINCT FROM 'done' AND workflow IS DISTINCT FROM 'cancelled'",
    },
    {
      sqlite:
        "CASE WHEN json_valid(details) THEN json_extract(details,'$.observation.assigneeId') END",
      postgres:
        "(CASE WHEN details IS JSON THEN hub_json(details) #>> '{observation,assigneeId}' END)",
    },
  ],
  [
    {
      sqlite: `json_extract(lineage,'$.run'))
  WHERE json_extract(lineage,'$.run') IS NOT NULL`,
      postgres: `(hub_json(lineage) ->> 'run'))
  WHERE hub_json(lineage) ->> 'run' IS NOT NULL`,
    },
    {
      sqlite: `json_extract(lineage,'$.parent'))
  WHERE json_extract(lineage,'$.parent') IS NOT NULL`,
      postgres: `(hub_json(lineage) ->> 'parent'))
  WHERE hub_json(lineage) ->> 'parent' IS NOT NULL`,
    },
  ],
  [{ sqlite: "CHECK (json_valid(keys))", postgres: "CHECK (keys IS JSON)" }],
] as const satisfies readonly (readonly Difference[])[] & {
  readonly length: typeof HUB_SCHEMA_VERSION;
};

/** The steps as PostgreSQL runs them. A difference that no longer matches its
 * step exactly once is a mistake in this file. */
export function postgresSteps(): readonly string[] {
  return migrations.map((step, index) => {
    let text = step;
    for (const { sqlite, postgres } of differences[index] ?? []) {
      const parts = text.split(sqlite);
      if (parts.length !== 2)
        throw new HubStorageError(
          "invalid-database",
          `Hub schema step ${index + 1} does not have this text once: ${sqlite}`,
        );
      text = parts.join(postgres);
    }
    return text;
  });
}

const APPLICATION = "JHUB";
/** PostgreSQL has no place in its header for an application and a version. */
const stamp = `CREATE TABLE hub_schema (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  application TEXT NOT NULL CHECK (application='${APPLICATION}'),
  version BIGINT NOT NULL CHECK (version>0)
)`;

/** Every definition in the current schema, as the server prints it. */
async function definitions(tx: TransactionSQL): Promise<string> {
  const rows: { kind: string; name: string; text: string }[] = await tx.unsafe(`
    WITH here AS (SELECT current_schema()::regnamespace AS id)
    SELECT 'relation' AS kind, concat_ws(' ',c.relname,c.relkind) AS name,
        coalesce((SELECT string_agg(concat_ws(' ',a.attname,format_type(a.atttypid,a.atttypmod),
            CASE WHEN a.attnotnull THEN 'NOT NULL' END,
            pg_get_expr(d.adbin,d.adrelid)),',' ORDER BY a.attnum)
          FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
          WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),'') AS text
      FROM pg_class c, here WHERE c.relnamespace=here.id AND c.relkind<>'i'
    UNION ALL SELECT 'index', c.relname, pg_get_indexdef(c.oid)
      FROM pg_class c, here WHERE c.relnamespace=here.id AND c.relkind='i'
    UNION ALL SELECT 'constraint', concat_ws(' ',(SELECT relname FROM pg_class WHERE oid=k.conrelid),k.conname), pg_get_constraintdef(k.oid)
      FROM pg_constraint k, here WHERE k.connamespace=here.id AND k.contype<>'n'
    UNION ALL SELECT 'trigger', t.tgname, concat_ws(' ',pg_get_triggerdef(t.oid),t.tgenabled)
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid, here
      WHERE c.relnamespace=here.id AND NOT t.tgisinternal
    UNION ALL SELECT 'function', f.proname, pg_get_functiondef(f.oid)
      FROM pg_proc f, here WHERE f.pronamespace=here.id
    ORDER BY 1,2,3`);
  const [here] = await tx.unsafe("SELECT current_schema() AS name");
  return JSON.stringify(
    rows.map((row) => [
      row.kind,
      row.name,
      row.text.replaceAll(`${here.name}.`, ""),
    ]),
  );
}

/** What a database at `version` must hold: the same steps, run in a schema of
 * their own that is rolled back again. */
async function expectedDefinitions(
  tx: TransactionSQL,
  steps: readonly string[],
  version: number,
): Promise<string> {
  await tx.unsafe("SAVEPOINT expected_schema");
  await tx.unsafe("CREATE SCHEMA hub_expected");
  await tx.unsafe("SET LOCAL search_path TO hub_expected");
  for (const text of [stamp, ...steps.slice(0, version)])
    await tx.unsafe(text).simple();
  const expected = await definitions(tx);
  await tx.unsafe("ROLLBACK TO SAVEPOINT expected_schema");
  await tx.unsafe("RELEASE SAVEPOINT expected_schema");
  return expected;
}

function refuse(message: string): never {
  throw new HubStorageError("invalid-database", message);
}

/** Identifiers sort by their bytes on both engines, which only this encoding
 * and collation give. Neither can be changed later. */
async function requireByteOrder(tx: TransactionSQL): Promise<void> {
  const [database] = await tx.unsafe(`
    SELECT pg_encoding_to_char(encoding) AS encoding, datcollate, datctype, datlocprovider AS provider
    FROM pg_database WHERE datname=current_database()`);
  if (
    database.encoding !== "UTF8" ||
    database.provider !== "c" ||
    database.datcollate !== "C" ||
    database.datctype !== "C"
  )
    refuse("Hub PostgreSQL requires a UTF8 database with the C locale");
}

async function storedVersion(
  tx: TransactionSQL,
  steps: readonly string[],
): Promise<number> {
  const found = await definitions(tx);
  if (found === "[]") return 0;
  const [known] = await tx.unsafe("SELECT to_regclass('hub_schema') AS stamp");
  if (!known.stamp) return refuse("foreign PostgreSQL database");
  const [row] = await tx.unsafe(
    "SELECT application, version FROM hub_schema WHERE singleton=1",
  );
  if (row?.application !== APPLICATION)
    return refuse("foreign PostgreSQL database");
  const version = Number(row.version);
  if (!Number.isSafeInteger(version) || version < 1 || version > steps.length)
    return refuse(`unsupported Hub version ${version}`);
  if (found !== (await expectedDefinitions(tx, steps, version)))
    return refuse("Hub schema mismatch");
  return version;
}

/** Bring an empty database, or one that an earlier version left, to the
 * current schema in one transaction. Anything else is refused unchanged. */
export async function migratePostgresHub(
  sql: SQL,
  beforeCommit?: (tx: TransactionSQL) => Promise<void>,
  target: number = HUB_SCHEMA_VERSION,
): Promise<void> {
  const steps = postgresSteps();
  await sql.begin(async (tx) => {
    // Two programs that provision one database take turns.
    await tx`SELECT pg_advisory_xact_lock(hashtext('jig-hub-schema'))`;
    await requireByteOrder(tx);
    const version = await storedVersion(tx, steps);
    if (version === target) return;
    if (version > target) refuse("Hub schema is newer than its target");
    if (version === 0) await tx.unsafe(stamp);
    for (const text of steps.slice(version, target))
      await tx.unsafe(text).simple();
    await tx`INSERT INTO hub_schema VALUES (1,${APPLICATION},${target})
      ON CONFLICT(singleton) DO UPDATE SET version=excluded.version`;
    await beforeCommit?.(tx);
  });
}
