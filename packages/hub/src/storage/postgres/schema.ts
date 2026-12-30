// Scope: the Hub's schema in a PostgreSQL database. It is made from the same
// preserved steps as the SQLite one, so the two cannot drift apart, and names
// each place where PostgreSQL needs other words.
import type { SQL, TransactionSQL } from "bun";
import { HubStorageError } from "../connection.ts";
import { DatabaseServing } from "../program.ts";
import { migrations } from "../schema.ts";
import { HUB_SCHEMA_VERSION } from "../version.ts";
import { RECORDED_TABLES } from "../row-changes.ts";
import { hasLibrary, installLibrary, LIBRARY } from "./functions.ts";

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

/** What an index holds of a text in a stored document: a digest, because an
 * index entry has a size limit that SQLite's has not. The digest covers the
 * value's type, so the number 1 is not the text "1".
 *
 * PostgreSQL cannot decode two things that a document may spell as an escape:
 * the character U+0000 and half a surrogate pair. An index must not refuse a
 * row for them, so each becomes a mark that starts with U+FFFD, and a real
 * U+FFFD is doubled: different texts keep different digests. `hub_text_key`
 * gives the digest of a text to look for. */
const functions = String.raw`CREATE FUNCTION refuse_consumed_ms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'effect consumed time is immutable' USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE FUNCTION hub_text_key(value TEXT) RETURNS bytea IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN sha256(convert_to('string:' || replace(value, U&'\FFFD', U&'\FFFD\FFFD'), 'UTF8'));
CREATE FUNCTION hub_json_key(body TEXT, path TEXT[]) RETURNS bytea IMMUTABLE STRICT PARALLEL SAFE LANGUAGE plpgsql AS $$
DECLARE
  -- Without escaped backslashes, every backslash starts an escape.
  clean TEXT := replace(replace(body, '\\', '\u005c'), U&'\FFFD', U&'\FFFD\FFFD');
  found json;
BEGIN
  IF strpos(body, '\u') > 0 THEN
    clean := regexp_replace(clean, '\\u[fF]{3}[dD]', U&'\FFFD\FFFD', 'g');
    clean := replace(clean, '\u0000', U&'\FFFD' || '0');
    clean := regexp_replace(clean, '\\u([dD][89abAB][0-9a-fA-F]{2})(?!\\u[dD][c-fC-F][0-9a-fA-F]{2})', U&'\FFFD' || '\1', 'g');
    clean := regexp_replace(clean, '(?<!\\u[dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})', U&'\FFFD' || '\1', 'g');
  END IF;
  -- The json type keeps a number as it is written, and so has no largest one.
  found := clean::json #> path;
  IF json_typeof(found) = 'null' THEN RETURN NULL; END IF;
  RETURN sha256(convert_to(json_typeof(found) || ':' || (clean::json #>> path), 'UTF8'));
END $$;`;

/** A SQLite trigger with this name, as its step has it. */
function sqliteTrigger(step: number, name: string): string {
  const text = migrations[step - 1] ?? "";
  const from = text.indexOf(`CREATE TRIGGER ${name}`);
  const to = text.indexOf("\nEND;", from);
  if (from === -1 || to === -1)
    throw new HubStorageError(
      "invalid-database",
      `Hub schema step ${step} has no trigger ${name}`,
    );
  return text.slice(from, to + "\nEND;".length);
}

/** A text or a whole number in a stored document, and nothing where it holds
 * something else. What PostgreSQL cannot decode is replaced by U+FFFD: no head,
 * state or trust that a pull can have holds it. */
const headValueFunctions = String.raw`CREATE FUNCTION hub_json_part(body TEXT, path TEXT[], kind TEXT) RETURNS TEXT IMMUTABLE STRICT PARALLEL SAFE LANGUAGE plpgsql AS $$
DECLARE
  clean TEXT := replace(body, '\\', '\u005c');
BEGIN
  IF strpos(body, '\u') > 0 THEN
    clean := regexp_replace(clean, '\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', U&'\FFFD' || '\1', 'g');
  END IF;
  IF json_typeof(clean::json #> path) <> kind THEN RETURN NULL; END IF;
  RETURN clean::json #>> path;
END $$;
CREATE FUNCTION hub_json_whole(body TEXT, path TEXT[]) RETURNS BIGINT IMMUTABLE STRICT PARALLEL SAFE LANGUAGE sql
RETURN CASE WHEN hub_json_part(body, path, 'number') ~ '^-?[0-9]{1,16}$' THEN hub_json_part(body, path, 'number')::BIGINT END;`;

/** Both triggers of `head_change`. A statement's triggers run here when all its
 * rows are written, so a row may find that its neighbour was judged already. */
const keepHeadChange = `CREATE FUNCTION keep_head_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  this forge_head%ROWTYPE;
  next forge_head%ROWTYPE;
  head_before TEXT;
  head_now TEXT;
BEGIN
  -- The Hub's writer holds this lock already. Any other one waits here, and then
  -- sees what the writer before it left.
  PERFORM 1 FROM partition_head AS h
    WHERE h.p=CASE WHEN TG_OP='INSERT' THEN NEW.p ELSE OLD.p END FOR NO KEY UPDATE;
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO this FROM forge_head AS f WHERE f.p=NEW.p AND f.binding=NEW.binding
      AND f.observed_ms=NEW.observed_ms AND f.revision=NEW.revision AND f.event_id=NEW.event_id;
  ELSE
    DELETE FROM head_change AS c WHERE c.p=OLD.p AND c.binding=OLD.binding
      AND c.observed_ms=OLD.observed_ms AND c.revision=OLD.revision AND c.event_id=OLD.event_id
      RETURNING c.* INTO this;
  END IF;
  -- This read said nothing of the head, or nothing that the one before had not.
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT c.head INTO head_before FROM head_change AS c WHERE c.p=this.p AND c.binding=this.binding
    AND (c.observed_ms,c.revision,c.event_id)<(this.observed_ms,this.revision,this.event_id)
    ORDER BY c.observed_ms DESC,c.revision DESC,c.event_id DESC LIMIT 1;
  head_now := head_before;
  IF TG_OP = 'INSERT' THEN
    IF this.state IN ('closed','merged') OR this.head IS DISTINCT FROM head_before THEN
      INSERT INTO head_change SELECT this.* ON CONFLICT DO NOTHING;
    END IF;
    head_now := this.head;
  END IF;
  SELECT * INTO next FROM forge_head AS f WHERE f.p=this.p AND f.binding=this.binding
    AND (f.observed_ms,f.revision,f.event_id)>(this.observed_ms,this.revision,this.event_id)
    ORDER BY f.observed_ms,f.revision,f.event_id LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF next.state IN ('closed','merged') OR next.head IS DISTINCT FROM head_now THEN
    INSERT INTO head_change SELECT next.* ON CONFLICT DO NOTHING;
  ELSE
    DELETE FROM head_change AS c WHERE c.p=next.p AND c.binding=next.binding
      AND c.observed_ms=next.observed_ms AND c.revision=next.revision AND c.event_id=next.event_id;
  END IF;
  RETURN NULL;
END $$;`;

/** Only the triggers above write the kept changes. A direct write has no trigger
 * around it. SQLite cannot tell, so there the recording compares them. */
const refuseHeadChange = `CREATE FUNCTION refuse_head_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the kept changes of a head follow from its reads' USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER head_change_derived BEFORE INSERT OR UPDATE OR DELETE ON head_change FOR EACH ROW
WHEN (pg_trigger_depth()=0) EXECUTE FUNCTION refuse_head_change();`;

const refuseForgeRead = `CREATE FUNCTION refuse_forge_read() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'a stored read of a pull request is immutable' USING ERRCODE = 'integrity_constraint_violation';
END $$;`;

const headValue = (field: string, kind: "text" | "integer") => {
  const path = `'{${field.replaceAll(".", ",")}}'`;
  return {
    sqlite: `CASE WHEN json_valid(details) AND json_type(details,'$.${field}')='${kind}'
        THEN json_extract(details,'$.${field}') END`,
    postgres: `CASE WHEN details IS JSON THEN ${
      kind === "text"
        ? `hub_json_part(details,${path},'string')`
        : `hub_json_whole(details,${path})`
    } END`,
  };
};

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
  [
    { sqlite: CONSUMED_TIME_TRIGGER, postgres: consumedTimeTrigger },
    // Without the numbers of the old rows, but in their order.
    {
      sqlite: "INSERT INTO effect SELECT * FROM saved_effect;",
      postgres: `INSERT INTO effect SELECT p,reservation,work_id,attempt_no,invocation,effect_kind,
  target_body,digest,expires_ms,status,evidence,consumed_ms FROM saved_effect ORDER BY rowid;`,
    },
  ],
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
        "(CASE WHEN details IS JSON THEN hub_json_key(details,'{observation,assigneeId}') END)",
    },
    // SQLite's LIKE takes no notice of the case of ASCII letters.
    { sqlite: "event_id LIKE", postgres: "event_id ILIKE" },
  ],
  [
    {
      sqlite: `json_extract(lineage,'$.run'))
  WHERE json_extract(lineage,'$.run') IS NOT NULL`,
      postgres: `hub_json_key(lineage,'{run}'))
  WHERE hub_json_key(lineage,'{run}') IS NOT NULL`,
    },
    {
      sqlite: `json_extract(lineage,'$.parent'))
  WHERE json_extract(lineage,'$.parent') IS NOT NULL`,
      postgres: `hub_json_key(lineage,'{parent}'))
  WHERE hub_json_key(lineage,'{parent}') IS NOT NULL`,
    },
  ],
  [{ sqlite: "CHECK (json_valid(keys))", postgres: "CHECK (keys IS JSON)" }],
  [],
  [
    {
      sqlite: "CREATE VIEW forge_head AS",
      postgres: `${headValueFunctions}\nCREATE VIEW forge_head AS`,
    },
    headValue("trust", "text"),
    headValue("observation.headSha", "text"),
    headValue("observation.state", "text"),
    headValue("observation.closedAtMs", "integer"),
    {
      sqlite: "head NOT GLOB '*[^0-9a-f]*'",
      postgres: "head !~ '[^0-9a-f]'",
    },
    {
      sqlite: sqliteTrigger(13, "head_change_read"),
      postgres: `${keepHeadChange}
CREATE TRIGGER head_change_read AFTER INSERT ON observation FOR EACH ROW
WHEN (NEW.source='forge') EXECUTE FUNCTION keep_head_change();`,
    },
    {
      sqlite: sqliteTrigger(13, "head_change_gone"),
      postgres: `CREATE TRIGGER head_change_gone AFTER DELETE ON observation FOR EACH ROW
WHEN (OLD.source='forge') EXECUTE FUNCTION keep_head_change();`,
    },
    {
      // Two rows compared as a whole print otherwise once a dump is restored,
      // and the restored database would not be the Hub's any more.
      sqlite: sqliteTrigger(13, "forge_read_stable"),
      postgres: `${refuseHeadChange}
${refuseForgeRead}
CREATE TRIGGER forge_read_stable
BEFORE UPDATE OF p,source,event_id,revision,binding,observed_ms,details ON observation FOR EACH ROW
WHEN ((OLD.source='forge' OR NEW.source='forge')
  AND (OLD.p IS DISTINCT FROM NEW.p OR OLD.source IS DISTINCT FROM NEW.source
    OR OLD.event_id IS DISTINCT FROM NEW.event_id OR OLD.revision IS DISTINCT FROM NEW.revision
    OR OLD.binding IS DISTINCT FROM NEW.binding OR OLD.observed_ms IS DISTINCT FROM NEW.observed_ms
    OR OLD.details IS DISTINCT FROM NEW.details))
EXECUTE FUNCTION refuse_forge_read();`,
    },
  ],
  [],
] as const satisfies readonly (readonly Difference[])[] & {
  readonly length: typeof HUB_SCHEMA_VERSION;
};

/** SQLite numbers every row in the order it came. These are the tables whose
 * statements ask for that number, under the step that makes each. One decision
 * writes at a time, so here too a later row has the higher number. */
const numbered: Readonly<Record<number, readonly string[]>> = {
  1: ["control_request", "effect", "event_record", "invalidation"],
  2: ["charge", "observation", "period_summary"],
  5: ["trimmed_evidence"],
  6: ["effect"],
  8: ["rollout_audit"],
};

export const NUMBERED_TABLES: ReadonlySet<string> = new Set(
  Object.values(numbered).flat(),
);

const rowNumbers = (tables: readonly string[]) =>
  tables
    .map(
      (
        table,
      ) => `ALTER TABLE ${table} ADD COLUMN rowid BIGINT GENERATED ALWAYS AS IDENTITY;
CREATE UNIQUE INDEX ${table}_rowid ON ${table}(rowid);`,
    )
    .join("\n");

/** The steps as PostgreSQL runs them. A step that a release has run stays as it
 * is here too. A difference that
 * no longer matches its step exactly once is a mistake in this file. SQLite's
 * INTEGER holds 64 bits, PostgreSQL's only 32, so every such column is a BIGINT
 * here. */
export function postgresSteps(): readonly string[] {
  return migrations.map((step, index) => {
    let text = step.replaceAll(/\bINTEGER\b/g, "BIGINT");
    for (const { sqlite, postgres } of differences[index] ?? []) {
      const parts = text.split(sqlite);
      if (parts.length !== 2)
        throw new HubStorageError(
          "invalid-database",
          `Hub schema step ${index + 1} does not have this text once: ${sqlite}`,
        );
      text = parts.join(postgres);
    }
    return `${text}\n${rowNumbers(numbered[index + 1] ?? [])}`;
  });
}

const APPLICATION = "JHUB";
/** PostgreSQL has no place in its header for an application and a version. */
const stamp = `CREATE TABLE hub_schema (
  singleton BIGINT PRIMARY KEY CHECK (singleton=1),
  application TEXT NOT NULL CHECK (application='${APPLICATION}'),
  version BIGINT NOT NULL CHECK (version>0)
)`;

/** Record what a decision writes, in the sessions that ask for it. A step may
 * replace a table, and new functions take their triggers with them, so all are
 * made anew after either. */
async function recordRows(tx: TransactionSQL): Promise<void> {
  const found: { name: string }[] = await tx.unsafe(
    "SELECT relname AS name FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind='r'",
  );
  const present = new Set(found.map(({ name }) => name));
  for (const table of RECORDED_TABLES.filter((name) => present.has(name)))
    await tx.unsafe(`CREATE OR REPLACE TRIGGER redo AFTER INSERT OR UPDATE OR DELETE ON ${table}
      FOR EACH ROW WHEN (current_setting('hub.redo',true)='on') EXECUTE FUNCTION ${LIBRARY}.redo()`);
}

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
    UNION ALL SELECT 'view', c.relname, pg_get_viewdef(c.oid)
      FROM pg_class c, here WHERE c.relnamespace=here.id AND c.relkind='v'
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
  await recordRows(tx);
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

/** The database belongs to the Hub alone. Another program's tables or functions
 * may stand in a schema that the Hub's own names never reach. */
async function requireOwnDatabase(tx: TransactionSQL): Promise<void> {
  const [other] = await tx.unsafe(`
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname<>current_schema() AND n.nspname<>'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
    UNION ALL
    SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
    WHERE n.nspname NOT IN (current_schema(),'${LIBRARY}','information_schema') AND n.nspname NOT LIKE 'pg\\_%'
      AND NOT EXISTS (SELECT 1 FROM pg_depend WHERE classid='pg_proc'::regclass AND objid=f.oid AND deptype='e')
    LIMIT 1`);
  if (other) refuse("foreign PostgreSQL database");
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

/** Every whole number must be one that the Hub's integers can hold. */
async function requireSafeIntegers(tx: TransactionSQL): Promise<void> {
  const columns: { name: string; column: string }[] = await tx.unsafe(`
    SELECT c.relname AS name, a.attname AS column FROM pg_class c
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' AND a.atttypid='int8'::regtype
    ORDER BY c.relname,a.attnum`);
  const checks = Map.groupBy(columns, ({ name }) => name);
  for (const [name, own] of checks) {
    const outside = own.map(
      ({ column }) =>
        `"${column}" NOT BETWEEN -9007199254740991 AND 9007199254740991`,
    );
    const [found] = await tx.unsafe(
      `SELECT 1 FROM "${name}" WHERE ${outside.join(" OR ")} LIMIT 1`,
    );
    if (found) refuse(`invalid Hub integer: ${name}`);
  }
}

/** Run one transaction on a connection of its own, for a minute at most.
 *
 * A wait that ends, also early by `early`, drops the connection. The server
 * then rolls back, or it had the whole transaction already. */
async function withinMinute(
  sql: SQL,
  early: AbortSignal | undefined,
  work: (tx: TransactionSQL) => Promise<void>,
  options = "",
): Promise<void> {
  const limit = AbortSignal.timeout(60_000);
  const signal = early ? AbortSignal.any([early, limit]) : limit;
  signal.throwIfAborted();
  const connection = await sql.reserve({ signal });
  const ended = Promise.withResolvers<never>();
  const end = () => {
    ended.reject(signal.reason);
    void connection.close({ timeout: 0 }).catch(() => undefined);
  };
  signal.addEventListener("abort", end, { once: true });
  // An abort while the connection was opened has no event for this listener.
  if (signal.aborted) end();
  try {
    await Promise.race([connection.begin(options, work), ended.promise]);
  } finally {
    signal.removeEventListener("abort", end);
    if (!signal.aborted) connection.release();
  }
}

/** Refuse any database but a complete one of this version, and change nothing. */
export async function requirePostgresHub(
  sql: SQL,
  signal?: AbortSignal,
): Promise<void> {
  const check = async (tx: TransactionSQL) => {
    await requireByteOrder(tx);
    await requireOwnDatabase(tx);
    const version = await storedVersion(tx, postgresSteps());
    if (version !== HUB_SCHEMA_VERSION)
      refuse(`unsupported Hub version ${version}`);
    if (!(await hasLibrary(tx)))
      refuse(`${LIBRARY} holds the functions of another Hub`);
    await requireSafeIntegers(tx);
  };
  await withinMinute(sql, signal, check, "isolation level repeatable read");
}

/** Look at a Hub database of this or an earlier version, and whether a migration
 * would leave it as it is. Any other is left to the migration, which refuses
 * it. This takes its turn with migrations, whose table locks do not wait. */
export async function lookAtSchema(
  sql: SQL,
  look: (tx: TransactionSQL, isCurrent: boolean) => Promise<void>,
): Promise<void> {
  await withinMinute(sql, undefined, async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('jig-hub-schema'))`;
    const [known] = await tx.unsafe(
      "SELECT to_regclass('hub_schema') AS stamp,to_regclass('instance_root') AS root",
    );
    if (!known.stamp || !known.root) return;
    const [row] = await tx.unsafe(
      "SELECT version FROM hub_schema WHERE singleton=1",
    );
    const version = Number(row?.version);
    if (!(version <= HUB_SCHEMA_VERSION)) return;
    await look(tx, version === HUB_SCHEMA_VERSION && (await hasLibrary(tx)));
  });
}

export interface PostgresMigration {
  /** Runs in the same transaction as the steps, as its last part, also when the
   * database needs no step. What it throws undoes them. */
  readonly beforeCommit?: (tx: TransactionSQL) => Promise<void>;
  /** The version to stop at. A released Hub takes the current one. */
  readonly target?: number;
  /** Ends the wait early. It ends after a minute in any case. */
  readonly signal?: AbortSignal | undefined;
}

/** Whether another live backend connected to this database holds the Hub's
 * temporary row-change table (`RECORDING`). Every serving Hub creates it before
 * committing its startup fence and keeps it on its deciding session until exit;
 * joining against `pg_stat_get_backend_idset()` ignores orphaned entries left
 * by a server crash or standby promotion. */
async function hasServingHub(tx: TransactionSQL): Promise<boolean> {
  await tx`SELECT pg_stat_clear_snapshot()`;
  const [found] = await tx`
    SELECT 1 AS serving
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    JOIN pg_stat_get_backend_idset() AS bid ON n.nspname = 'pg_temp_' || bid
    WHERE c.relname = 'recovery_changes'
      AND c.relpersistence = 't'
      AND pg_stat_get_backend_dbid(bid) = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND pg_stat_get_backend_pid(bid) <> pg_backend_pid()
    LIMIT 1`;
  return found !== undefined;
}

/** Refuse an in-place upgrade while a Hub serves or starts on this database,
 * and hold the locks that keep a Hub from starting until this transaction
 * commits. Checked before taking table locks so a serving Hub is not stalled. */
async function requireNoServingHub(tx: TransactionSQL): Promise<void> {
  if (await hasServingHub(tx)) throw new DatabaseServing("postgres");
  const [locked] =
    await tx`SELECT pg_try_advisory_xact_lock(hashtext('jig-hub-decisions')) AS locked`;
  if (!locked?.locked) throw new DatabaseServing("postgres");
  try {
    await tx.unsafe(
      "LOCK TABLE hub_schema, instance_root IN ACCESS EXCLUSIVE MODE NOWAIT",
    );
  } catch (error) {
    const { errno, code } = error as { errno?: unknown; code?: unknown };
    if (errno === "55P03" || code === "55P03")
      throw new DatabaseServing("postgres", error);
    throw error;
  }
  if (await hasServingHub(tx)) throw new DatabaseServing("postgres");
}

/** Apply missing library functions and schema steps inside the migration
 * transaction. Leaves an already-current database untouched. */
async function advancePostgresSchema(
  tx: TransactionSQL,
  steps: readonly string[],
  version: number,
  target: number,
): Promise<void> {
  const needsLibrary = !(await hasLibrary(tx));
  if (version === target && !needsLibrary) return;
  if (version > 0) await requireNoServingHub(tx);
  if (needsLibrary) await installLibrary(tx);
  if (version === 0) await tx.unsafe(stamp);
  for (const text of steps.slice(version, target))
    await tx.unsafe(text).simple();
  await recordRows(tx);
  if (version < target)
    await tx`INSERT INTO hub_schema VALUES (1,${APPLICATION},${target})
      ON CONFLICT(singleton) DO UPDATE SET version=excluded.version`;
}

/** Bring an empty database, or one that an earlier version left, to the
 * current schema in one transaction. Anything else is refused unchanged. A run
 * after one that `signal` ended finds out how far that one came and goes on. */
export async function migratePostgresHub(
  sql: SQL,
  { beforeCommit, target = HUB_SCHEMA_VERSION, signal }: PostgresMigration = {},
): Promise<void> {
  const steps = postgresSteps();
  if (!Number.isInteger(target) || target < 1 || target > steps.length)
    throw new HubStorageError(
      "invalid-input",
      `no Hub schema version ${target}`,
    );
  await withinMinute(sql, signal, async (tx) => {
    // Two programs that provision one database take turns.
    await tx`SELECT pg_advisory_xact_lock(hashtext('jig-hub-schema'))`;
    await requireByteOrder(tx);
    await requireOwnDatabase(tx);
    const version = await storedVersion(tx, steps);
    if (version > target) refuse("Hub schema is newer than its target");
    await advancePostgresSchema(tx, steps, version, target);
    await beforeCommit?.(tx);
  });
}
