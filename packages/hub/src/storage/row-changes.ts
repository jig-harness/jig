import type { Database } from "bun:sqlite";
import { HubStorageError } from "./connection.ts";
import {
  canonicalJson,
  type DecisionBinding,
  parseStoredJson,
} from "./records.ts";

// Version 1 of the SQLite redo format covers the durable tables written by
// these storage operations. It contains values and prior rows, never SQL.
const tables = [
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
  "source_fence",
  "invalidation",
  "work_input",
  "observation",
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
] as const;

type Cell = string | number | null;

interface RowChange {
  readonly table_name: string;
  readonly before_row: string | null;
  readonly after_row: string | null;
}

interface Column {
  readonly name: string;
  readonly pk: bigint;
}

function quote(name: string) {
  return `"${name.replaceAll('"', '""')}"`;
}

function rowJson(columns: readonly Column[], source = "") {
  return `json_array(${columns.map(({ name }) => `${source}${quote(name)}`).join(",")})`;
}

function invalidChange(): never {
  throw new HubStorageError("invalid-database", "invalid recovery row change");
}

function row(value: string | null, columns: readonly Column[]): Cell[] | null {
  if (value === null) return null;
  const parsed = parseStoredJson(value);
  if (
    !Array.isArray(parsed) ||
    parsed.length !== columns.length ||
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

export function recoveryRows(sqlite: Database) {
  const schemas = new Map<string, readonly Column[]>(
    tables.map((table) => [
      table,
      sqlite
        .query<Column, [string]>(
          "SELECT name,pk FROM pragma_table_info(?) ORDER BY cid",
        )
        .all(table),
    ]),
  );

  // A directory revocation can only escalate an open effect held by the
  // revoked host, and only under the admin.revoke decision bound to it.
  // Check the same narrow exception on capture and on replay, after the
  // revocation rows, without permitting a target or proof rewrite.
  function revocation(
    columns: readonly Column[],
    before: Cell[],
    after: Cell[],
    binding: DecisionBinding | undefined,
  ) {
    if (binding?.operation !== "admin.revoke") return false;
    const old = Object.fromEntries(
      columns.map(({ name }, i) => [name, before[i]]),
    );
    if (
      old.p !== "work" ||
      old.escalation_cause !== null ||
      !["reserved", "possibly-started", "possibly-sent", "running"].includes(
        String(old.status),
      )
    )
      return false;
    const owner = sqlite
      .query<{ found: number }, Cell[]>(`
      SELECT 1 AS found
      FROM attempt a JOIN access_revision g ON g.subject=a.host_id AND g.p='directory'
      JOIN event_record r ON r.p=g.p AND r.family='revocation' AND r.entity=g.subject AND r.revision=g.grant_rev
      WHERE a.p='work' AND a.work_id=? AND a.attempt_no=? AND a.host_id=? AND g.enabled=0`)
      .get(old.work_id ?? null, old.attempt_no ?? null, binding.subject);
    return (
      owner !== null &&
      columns.every(
        ({ name }, i) =>
          after[i] ===
          (name === "status"
            ? "escalated"
            : name === "escalation_cause"
              ? "host-revoked"
              : before[i]),
      )
    );
  }

  /** Check a change against the partition and row its entry may touch. */
  function decode(
    partition: string,
    change: RowChange,
    binding: DecisionBinding | undefined,
  ) {
    const columns = schemas.get(change.table_name);
    if (!columns?.some(({ pk }) => pk > 0n)) invalidChange();
    const before = row(change.before_row, columns);
    const after = row(change.after_row, columns);
    const image = before ?? after;
    if (image === null) invalidChange();
    const scope = columns.findIndex(({ name }) => name === "p");
    if (
      (scope === -1 ? partition !== "work" : image[scope] !== partition) &&
      !(
        partition === "directory" &&
        change.table_name === "effect" &&
        before &&
        after &&
        revocation(columns, before, after, binding)
      )
    )
      invalidChange();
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
    return { columns, before, after, key };
  }

  function apply(
    partition: string,
    change: RowChange,
    binding: DecisionBinding | undefined,
  ) {
    const { columns, before, after, key } = decode(partition, change, binding);
    const table = quote(change.table_name);
    const where = key.map(({ name }) => `${quote(name)}=?`).join(" AND ");
    const args = key.map(({ value }) => value);
    const select = sqlite.query<{ body: string }, Cell[]>(
      `SELECT ${rowJson(columns)} AS body FROM ${table} WHERE ${where}`,
    );
    if ((select.get(...args)?.body ?? null) !== change.before_row)
      invalidChange();
    if (after === null) {
      sqlite.run(`DELETE FROM ${table} WHERE ${where}`, args);
    } else if (before === null) {
      sqlite.run(
        `INSERT INTO ${table} VALUES (${columns.map(() => "?").join(",")})`,
        after,
      );
    } else {
      const set = columns.map(({ name }) => `${quote(name)}=?`).join(",");
      sqlite.run(`UPDATE ${table} SET ${set} WHERE ${where}`, [
        ...after,
        ...args,
      ]);
    }
    if ((select.get(...args)?.body ?? null) !== change.after_row)
      invalidChange();
  }

  return {
    apply(
      partition: string,
      payload: Uint8Array,
      binding: DecisionBinding | undefined,
    ) {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
      const changes = parseStoredJson(text);
      if (
        !Array.isArray(changes) ||
        !changes.length ||
        canonicalJson(changes) !== text
      )
        invalidChange();
      for (const change of changes) {
        if (!isRowChange(change)) invalidChange();
        apply(partition, change, binding);
      }
    },
    capture() {
      sqlite.exec(
        "CREATE TEMP TABLE recovery_changes (table_name TEXT, before_row TEXT, after_row TEXT)",
      );
      for (const [table, columns] of schemas) {
        for (const action of ["INSERT", "UPDATE", "DELETE"]) {
          const before =
            action === "INSERT" ? "NULL" : rowJson(columns, "OLD.");
          const after = action === "DELETE" ? "NULL" : rowJson(columns, "NEW.");
          sqlite.exec(`CREATE TEMP TRIGGER ${quote(`redo_${table}_${action}`)}
            AFTER ${action} ON main.${quote(table)} BEGIN
              INSERT INTO recovery_changes VALUES ('${table}',${before},${after});
            END`);
        }
      }
      const total = sqlite.query<{ count: bigint }, []>(
        "SELECT total_changes() AS count",
      );
      const snapshot = sqlite.query<RowChange, []>(
        "SELECT * FROM recovery_changes ORDER BY rowid",
      );
      function count() {
        return total.get()?.count ?? 0n;
      }
      return (partition: string, binding?: DecisionBinding) => {
        sqlite.run("DELETE FROM recovery_changes");
        const before = count();
        return () => {
          const changes = snapshot.all();
          // Each represented write increments total_changes once for the real
          // row and once for its capture trigger. Refuse an uncaptured write
          // before attempting the append, along with any change that replay
          // would reject.
          if (
            !changes.length ||
            count() - before !== BigInt(changes.length) * 2n
          )
            invalidChange();
          for (const change of changes) decode(partition, change, binding);
          return new TextEncoder().encode(canonicalJson(changes));
        };
      };
    },
  };
}
