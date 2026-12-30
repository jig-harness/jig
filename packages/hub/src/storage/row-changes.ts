import type { Database } from "bun:sqlite";
import { parseSettledMetadata } from "./chat-journal-codec.ts";
import {
  ACTION_DESTINATION_PREFIX,
  CHAT_LINK_FAMILY,
  CHAT_LINK_OBJECT_PREFIX,
  chatLinkObject,
  isHashedChatLinkEntity,
  REDACTED_RECEIPT_PREFIX,
} from "./chat-row-keys.ts";
import {
  canonicalJson,
  OPEN_EFFECT,
  parseStoredJson,
  revokedEvidence,
} from "./records.ts";
import {
  changeKind,
  type ChangeKind,
  type ChangeProblem,
  namingChange,
  RefusedChange,
} from "./refused-change.ts";
import { BEFORE_TOPICS, migrations } from "./schema.ts";
import {
  isTopicPersonId,
  isTopicSessionId,
  topicPersonGuardFromMigrations,
} from "./topic-person-schema.ts";

// Version 1 of the redo format, the same on both engines, covers the durable tables written by
// these storage operations. It contains values and prior rows, never SQL.
export const RECORDED_TABLES = [
  "access_revision",
  "propagation",
  "credential",
  "host_profile",
  "incarnation_history",
  "owner_lease",
  "work_order",
  "offer",
  "attempt",
  "attempt_recovery",
  "exclusive_target",
  "control_request",
  "event_record",
  "pending_delivery",
  "source_fence",
  "invalidation",
  "work_input",
  "observation",
  "token_line",
  "applied_bundle",
  "learning_signal",
  "charge",
  "period_summary",
  "trimmed_evidence",
  "measurement_progress",
  "measurement_erasure",
  "erased_tracker_event",
  "source_item",
  "item_edge",
  "item_facet",
  "stream_delta",
  "effect",
  "effect_recovery",
  "burn_anchor",
  "journal_invocation",
  "replay",
  "spent_admission",
  "effect_evidence",
  "merge_wish",
  "rollout_state",
  "rollout_manifest",
  "rollout_transition",
  "rollout_revocation",
  "rollout_inventory",
  "rollout_switch",
  "rollout_handover",
  "rollout_audit",
  "topic",
  "topic_member",
  "topic_lead",
  "ask",
  "ask_revision",
  "ask_answer",
  "ask_link",
  "ask_cause",
  "subject_link",
  "shelf_item",
  "shelf_banned",
  "shelf_version",
  "topic_shelf",
  "citation",
  "entry_comment",
  "topics_used",
] as const;

// The schema's own triggers keep `head_change` from the observations above. An
// entry leaves it out, because replaying those rows makes it again.
const HEAD_CHANGE_KEY = "p,binding,observed_ms,revision,event_id";

/** A kept change that its reads don't tell of, or tell of otherwise. It finds
 * each row that something else than the triggers wrote or took away. They never
 * update one, so an update counts as a write that nobody recorded. */
const STRAY_HEAD_CHANGE = `SELECT 1 FROM temp.recovery_kept AS k
  LEFT JOIN main.head_change AS c USING (${HEAD_CHANGE_KEY})
  LEFT JOIN main.forge_head AS f USING (${HEAD_CHANGE_KEY})
  WHERE (c.head,c.state,c.closed_ms) IS NOT (
    SELECT f.head,f.state,f.closed_ms WHERE f.state IN ('closed','merged') OR f.head IS NOT (
      SELECT e.head FROM main.forge_head AS e WHERE e.p=k.p AND e.binding=k.binding
        AND (e.observed_ms,e.revision,e.event_id)<(k.observed_ms,k.revision,k.event_id)
      ORDER BY e.observed_ms DESC,e.revision DESC,e.event_id DESC LIMIT 1))
  LIMIT 1`;

/** How many columns a later schema version added at the end of a table. An entry
 * from before it has rows without them, which read as null. */
const added: Readonly<Record<string, number>> = {
  observation: 1,
  charge: 1,
  source_item: 1,
  trimmed_evidence: 1,
};

export type Cell = string | number | null;

export interface RowChange {
  readonly table_name: string;
  readonly before_row: string | null;
  readonly after_row: string | null;
}

/** A stored row by column name. */
export type StoredCells = Readonly<Record<string, Cell>>;

/** One row a decision wrote, as it was before and after. */
export interface RowWrite {
  readonly table: string;
  readonly before: StoredCells | null;
  readonly after: StoredCells | null;
}

export interface Column {
  readonly name: string;
  readonly pk: bigint;
}

/** The engine whose rows are recorded and written back. */
export interface RecordedRows {
  /** The columns of a table, in the order in which an entry has them. */
  columns(table: string): readonly Column[];
  first(text: string, args: readonly Cell[]): unknown;
  run(text: string, args: readonly Cell[]): void;
}

function quote(name: string) {
  return `"${name.replaceAll('"', '""')}"`;
}

function rowJson(
  columns: readonly Column[],
  expression: (name: string) => string = quote,
) {
  return `json_array(${columns.map(({ name }) => expression(name)).join(",")})`;
}

function legacyReceiptImage(receipt: string | null): string | null {
  if (receipt === null) return null;
  const metadata = parseSettledMetadata(receipt);
  // Only an evidence pointer stays; an unparseable receipt keeps no content.
  if (metadata === undefined) return `${REDACTED_RECEIPT_PREFIX}unreadable`;
  return metadata.evidenceRev === undefined
    ? `${REDACTED_RECEIPT_PREFIX}${metadata.status}`
    : receipt;
}

const notStarting = (text: string, prefix: string) =>
  `substr(${text},1,${prefix.length})<>'${prefix}'`;

function isLegacyLink(source: string) {
  return `${source}family='${CHAT_LINK_FAMILY}'
    AND ${notStarting(`${source}entity`, CHAT_LINK_OBJECT_PREFIX)}`;
}

function legacyLinkLocator(source: string) {
  return `CASE WHEN ${isLegacyLink(source)} THEN chat_link_object(${source}entity) END`;
}

/** Project legacy chat before-images onto their locators and non-personal
 * metadata. Keep the receipt status while dropping the entire inline payload. */
function beforeImage(table: string, columns: readonly Column[], source = "") {
  return rowJson(columns, (name) => {
    const cell = `${source}${quote(name)}`;
    if (table === "event_record") {
      if (name === "entity")
        return `coalesce(${legacyLinkLocator(source)},${cell})`;
      if (name === "binding" || name === "body") {
        return `CASE WHEN ${isLegacyLink(source)} THEN NULL ELSE ${cell} END`;
      }
    }
    if (table === "pending_delivery" && name === "receipt") {
      return `CASE WHEN ${notStarting(`${source}destination`, ACTION_DESTINATION_PREFIX)}
        THEN ${cell} ELSE chat_receipt_image(${cell}) END`;
    }
    return cell;
  });
}

type BeforeProjection = "legacy-link" | "legacy-receipt";

function beforeProjection(
  table: string,
  columns: readonly Column[],
  before: readonly Cell[] | null,
  after: readonly Cell[] | null,
): BeforeProjection | undefined {
  const cell = (name: string) =>
    before?.[columns.findIndex((column) => column.name === name)];
  if (table === "event_record" && cell("binding") === null) {
    // Binding and body are required in stored rows. Null marks a before-image
    // whose identifying key was replaced by the opaque replay locator.
    const entity = cell("entity");
    if (
      cell("p") !== "directory" ||
      cell("family") !== CHAT_LINK_FAMILY ||
      typeof entity !== "string" ||
      !isHashedChatLinkEntity(entity) ||
      cell("body") !== null ||
      after !== null
    )
      invalidChange();
    return "legacy-link";
  }
  if (table === "pending_delivery") {
    const receipt = cell("receipt");
    const destination = cell("destination");
    if (
      typeof destination === "string" &&
      destination.startsWith(ACTION_DESTINATION_PREFIX) &&
      typeof receipt === "string" &&
      receipt.startsWith(REDACTED_RECEIPT_PREFIX)
    )
      return "legacy-receipt";
  }
  return undefined;
}

function invalidChange(problem: ChangeProblem = "malformed"): never {
  throw new RefusedChange(problem);
}

function row(value: string | null, columns: readonly Column[]): Cell[] | null {
  if (value === null) return null;
  const parsed = parseStoredJson(value);
  if (!Array.isArray(parsed)) invalidChange();
  if (parsed.length !== columns.length)
    invalidChange(
      parsed.length > columns.length ? "unknown-column" : "missing-column",
    );
  if (
    !parsed.every(
      (cell: unknown) =>
        cell === null ||
        (typeof cell === "string" && cell.isWellFormed()) ||
        (typeof cell === "number" && Number.isSafeInteger(cell)),
    )
  )
    invalidChange();
  return parsed;
}

/** A recorded row with a null for each column that its table got later. */
function widened(
  table: string,
  value: string | null,
  columns: readonly Column[],
): string | null {
  const cells = value === null ? undefined : parseStoredJson(value);
  if (value === null || !Array.isArray(cells)) return value;
  const missing = columns.length - cells.length;
  return missing > 0 && missing === added[table]
    ? `${value.slice(0, -1)}${",null".repeat(missing)}]`
    : value;
}

function isRowChange(value: unknown): value is RowChange {
  if (typeof value !== "object" || value === null) return false;
  const change = value as Record<string, unknown>;
  return (
    Object.keys(change).length === 3 &&
    typeof change.table_name === "string" &&
    (typeof change.before_row === "string" || change.before_row === null) &&
    (typeof change.after_row === "string" || change.after_row === null)
  );
}

const REVOKED_HOLDER = `SELECT 1 FROM attempt AS a JOIN access_revision AS g
  ON g.p='directory' AND g.subject=a.host_id AND g.enabled=0
  WHERE a.p='work' AND a.work_id=? AND a.attempt_no=?`;

/** Reads, writes back and seals the rows of recovery entries. */
export function rowCodec(
  rows: RecordedRows,
  topicMigrations: readonly string[] = migrations.slice(BEFORE_TOPICS),
) {
  const schemas = new Map<string, readonly Column[]>(
    RECORDED_TABLES.map((table) => [table, rows.columns(table)]),
  );
  const topicGuard = topicPersonGuardFromMigrations(
    topicMigrations,
    RECORDED_TABLES,
  );

  function isValidOpaqueCell(
    kind: "person" | "session",
    cell: Cell | undefined,
  ): boolean {
    if (cell === null || cell === undefined) return true;
    return kind === "person" ? isTopicPersonId(cell) : isTopicSessionId(cell);
  }

  function checkGuardedRow(
    guarded: ReadonlyMap<string, "person" | "session">,
    columns: readonly Column[],
    cells: Cell[] | null,
  ) {
    if (!cells) return;
    columns.forEach((col, index) => {
      const kind = guarded.get(col.name);
      if (kind && !isValidOpaqueCell(kind, cells[index])) {
        invalidChange("refused-value");
      }
    });
  }

  function verifyTopicPersonColumns(
    table: string,
    columns: readonly Column[],
    before: Cell[] | null,
    after: Cell[] | null,
  ) {
    const guarded = topicGuard.get(table);
    if (guarded) {
      checkGuardedRow(guarded, columns, before);
      checkGuardedRow(guarded, columns, after);
    }
  }

  /** The one write of a directory entry to another partition: a revocation
   * escalates an open effect of a revoked host and changes nothing else. */
  function escalates(
    columns: readonly Column[],
    before: Cell[] | null,
    after: Cell[] | null,
  ): boolean {
    if (!before || !after) return false;
    const old = Object.fromEntries(
      columns.map(({ name }, at) => [name, before[at] ?? null]),
    );
    const { p, status, evidence, work_id, attempt_no } = old;
    if (
      p !== "work" ||
      !OPEN_EFFECT.some((open) => open === status) ||
      typeof evidence !== "string" ||
      !rows.first(REVOKED_HOLDER, [work_id ?? null, attempt_no ?? null])
    )
      return false;
    const escalated: StoredCells = {
      ...old,
      status: "escalated",
      evidence: revokedEvidence(evidence),
    };
    return columns.every(({ name }, at) => after[at] === escalated[name]);
  }

  /** Check a change against the one partition and row its entry may touch. */
  function decode(partition: string, change: RowChange) {
    const { table_name: table } = change;
    const columns = schemas.get(table);
    if (!columns?.some(({ pk }) => pk > 0n)) invalidChange("unknown-kind");
    const beforeRow = widened(table, change.before_row, columns);
    const afterRow = widened(table, change.after_row, columns);
    const before = row(beforeRow, columns);
    const after = row(afterRow, columns);
    const image = before ?? after;
    if (image === null) invalidChange();
    const scope = columns.findIndex(({ name }) => name === "p");
    if (
      (scope === -1 ? partition !== "work" : image[scope] !== partition) &&
      !(
        partition === "directory" &&
        change.table_name === "effect" &&
        escalates(columns, before, after)
      )
    )
      invalidChange("other-partition");
    const key = columns.flatMap(({ name, pk }, i) => {
      if (pk === 0n) return [];
      const value = image[i];
      if (
        value === null ||
        value === undefined ||
        (after && after[i] !== value)
      )
        invalidChange();
      return [{ name, value }];
    });
    verifyTopicPersonColumns(table, columns, before, after);
    const projection = beforeProjection(table, columns, before, after);
    return { columns, beforeRow, afterRow, before, after, key, projection };
  }

  /** What a refusal says of a row, also of one that this schema can't hold. */
  const kindOf = (change: RowChange) => (): ChangeKind => {
    const { table_name: table } = change;
    const at = schemas.get(table)?.findIndex(({ name }) => name === "family");
    const cells = parseStoredJson(
      change.after_row ?? change.before_row ?? "null",
    );
    return changeKind(
      table,
      Array.isArray(cells) && at !== undefined ? cells[at] : undefined,
    );
  };

  function apply(partition: string, change: RowChange) {
    const decoded = decode(partition, change);
    const { columns, beforeRow, afterRow, before, after, key, projection } =
      decoded;
    const table = quote(change.table_name);
    const where = key
      .map(({ name }) =>
        projection === "legacy-link" && name === "entity"
          ? `(${legacyLinkLocator("")})=?`
          : `${quote(name)}=?`,
      )
      .join(" AND ");
    const args = key.map(({ value }) => value);
    const stored = (image: string) =>
      (
        rows.first(
          `SELECT ${image} AS body FROM ${table} WHERE ${where}`,
          args,
        ) as { body: string } | undefined | null
      )?.body ?? null;
    const image = rowJson(columns);
    const prior = projection ? beforeImage(change.table_name, columns) : image;
    if (stored(prior) !== beforeRow) invalidChange("different-row");
    if (after === null) {
      rows.run(`DELETE FROM ${table} WHERE ${where}`, args);
    } else if (before === null) {
      rows.run(
        `INSERT INTO ${table} (${columns.map(({ name }) => quote(name)).join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        after,
      );
    } else {
      const set = columns.map(({ name }) => `${quote(name)}=?`).join(",");
      rows.run(`UPDATE ${table} SET ${set} WHERE ${where}`, [
        ...after,
        ...args,
      ]);
    }
    if (stored(image) !== afterRow) invalidChange("different-row");
  }

  function decodeAll(payload: Uint8Array): readonly RowChange[] {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
    const changes = parseStoredJson(text);
    if (
      !Array.isArray(changes) ||
      !changes.length ||
      canonicalJson(changes) !== text ||
      !changes.every(isRowChange)
    )
      invalidChange();
    return changes;
  }

  return {
    schemas,
    /** The payload for the rows that a decision wrote. Each of them counts once
     * for the row itself and once for its record. Refuse an unrecorded write
     * before attempting the append, along with any change that replay would
     * reject. */
    encode(
      partition: string,
      changes: readonly RowChange[],
      counted: bigint,
    ): Uint8Array {
      if (!changes.length || counted !== BigInt(changes.length) * 2n)
        invalidChange();
      for (const change of changes)
        namingChange(kindOf(change), () => decode(partition, change));
      return new TextEncoder().encode(canonicalJson(changes));
    },
    apply(partition: string, payload: Uint8Array) {
      for (const change of decodeAll(payload))
        namingChange(kindOf(change), () => apply(partition, change));
    },
    /** The rows an entry of this partition writes. */
    writes(partition: string, payload: Uint8Array): readonly RowWrite[] {
      return decodeAll(payload).map((change) => {
        const { columns, before, after } = decode(partition, change);
        const named = (cells: Cell[] | null) =>
          cells &&
          Object.fromEntries(
            columns.map(({ name }, at) => [name, cells[at] ?? null]),
          );
        return {
          table: change.table_name,
          before: named(before),
          after: named(after),
        };
      });
    },
  };
}

export function recoveryRows(
  sqlite: Database,
  topicMigrations?: readonly string[],
) {
  sqlite.function("chat_link_object", { deterministic: true }, chatLinkObject);
  sqlite.function(
    "chat_receipt_image",
    { deterministic: true },
    legacyReceiptImage,
  );
  const { schemas, encode, apply, writes } = rowCodec(
    {
      columns: (table) =>
        sqlite
          .query<Column, [string]>(
            "SELECT name,pk FROM pragma_table_info(?) ORDER BY cid",
          )
          .all(table),
      first: (text, args) => sqlite.query<unknown, Cell[]>(text).get(...args),
      run: (text, args) =>
        void sqlite.query<unknown, Cell[]>(text).run(...args),
    },
    topicMigrations,
  );

  return {
    apply,
    writes,
    columns: (table: string) =>
      (schemas.get(table) ?? []).map(({ name }) => name),
    capture() {
      sqlite.exec(
        "CREATE TEMP TABLE recovery_changes (table_name TEXT, before_row TEXT, after_row TEXT)",
      );
      for (const [table, columns] of schemas) {
        for (const action of ["INSERT", "UPDATE", "DELETE"]) {
          const before =
            action === "INSERT" ? "NULL" : beforeImage(table, columns, "OLD.");
          const after =
            action === "DELETE"
              ? "NULL"
              : rowJson(columns, (name) => `NEW.${quote(name)}`);
          sqlite.exec(`CREATE TEMP TRIGGER ${quote(`redo_${table}_${action}`)}
            AFTER ${action} ON main.${quote(table)} BEGIN
              INSERT INTO recovery_changes VALUES ('${table}',${before},${after});
            END`);
        }
      }
      sqlite.exec(`CREATE TEMP TABLE recovery_kept (${HEAD_CHANGE_KEY})`);
      for (const [action, row] of [
        ["INSERT", "NEW"],
        ["DELETE", "OLD"],
      ])
        sqlite.exec(`CREATE TEMP TRIGGER kept_head_change_${action}
          AFTER ${action} ON main.head_change BEGIN
            INSERT INTO recovery_kept VALUES (${HEAD_CHANGE_KEY.replaceAll(/\w+/g, `${row}.$&`)});
          END`);
      const stray = sqlite.query(STRAY_HEAD_CHANGE);
      const kept = sqlite.query<{ count: bigint }, []>(
        "SELECT count(*) AS count FROM recovery_kept",
      );
      const total = sqlite.query<{ count: bigint }, []>(
        "SELECT total_changes() AS count",
      );
      const snapshot = sqlite.query<RowChange, []>(
        "SELECT * FROM recovery_changes ORDER BY rowid",
      );
      function count() {
        return total.get()?.count ?? 0n;
      }
      return (partition: string) => {
        sqlite.run("DELETE FROM recovery_changes");
        sqlite.run("DELETE FROM recovery_kept");
        const before = count();
        /** `discarded` counts the changes a rolled-back savepoint undid:
         * total_changes keeps them, the capture table does not. */
        return (discarded = 0n) => {
          const changes = snapshot.all();
          if (stray.get()) invalidChange();
          // The rows that the schema's triggers keep count twice as well: once
          // themselves and once for the trigger that counts them here.
          const derived = (kept.get()?.count ?? 0n) * 2n;
          return encode(
            partition,
            changes,
            count() - before - discarded - derived,
          );
        };
      };
    },
  };
}
