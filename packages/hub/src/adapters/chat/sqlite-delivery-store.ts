// Scope: SQLite `NotifyDeliveryStore` adapter backed by the Hub's existing
// `pending_delivery` table (`0001_authority.sql`, `UNIQUE(p, destination, occurrence)`),
// namespaced under `slack-notify:` so notification rows stay disjoint from
// `slack-action:` interaction journal rows.
import type { Database } from "bun:sqlite";
import { failed, ok } from "../../core/outcome.ts";
import type {
  BeginDeliveryResult,
  NotificationReceipt,
  NotifyDeliveryStore,
  PendingDeliveryRecord,
} from "../../core/chat/notify-types.ts";

const WORK_PARTITION = "work";
const NOTIFY_DESTINATION_PREFIX = "slack-notify:";
const DATABASE_CODES = new Set([
  "SQLITE_BUSY",
  "SQLITE_CONSTRAINT",
  "SQLITE_CORRUPT",
  "SQLITE_FULL",
  "SQLITE_IOERR",
  "SQLITE_LOCKED",
  "SQLITE_NOMEM",
  "SQLITE_PROTOCOL",
  "SQLITE_READONLY",
]);

export interface SqliteDeliveryStoreOptions {
  readonly onDiagnostic?: (event: {
    readonly phase: string;
    readonly code: string;
  }) => void;
}

function reportDiagnostic(
  report: SqliteDeliveryStoreOptions["onDiagnostic"],
  phase: string,
  code: string,
): void {
  try {
    report?.({ phase, code });
  } catch {
    // Diagnostics never alter store outcomes.
  }
}

function databaseCode(error: unknown): string {
  const code =
    error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && DATABASE_CODES.has(code)
    ? code
    : "unexpected-exception";
}

function toStoredDestination(destination: string): string {
  return `${NOTIFY_DESTINATION_PREFIX}${destination}`;
}

function fromStoredDestination(stored: string): string | null {
  return stored.startsWith(NOTIFY_DESTINATION_PREFIX)
    ? stored.slice(NOTIFY_DESTINATION_PREFIX.length)
    : null;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

interface PendingDeliveryRow {
  delivery_id: string;
  occurrence: string;
  destination: string;
  first_send: number | bigint | null;
  due_ms: number | bigint | null;
  arguments: string;
  receipt: string | null;
}

function asNumber(value: number | bigint | null): number | null {
  if (value === null) return null;
  const num = typeof value === "bigint" ? Number(value) : value;
  return Number.isSafeInteger(num) ? num : null;
}

function parseReceipt(raw: string | null): NotificationReceipt | null {
  if (raw === null) return null;
  const parsed = parseJson(raw);
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.deliveryId === "string" &&
    typeof record.occurrence === "string" &&
    typeof record.destination === "string" &&
    typeof record.deliveredAtMs === "number" &&
    Number.isSafeInteger(record.deliveredAtMs) &&
    typeof record.status === "number" &&
    Number.isSafeInteger(record.status) &&
    typeof record.host === "string"
  ) {
    return {
      deliveryId: record.deliveryId,
      occurrence: record.occurrence,
      destination: record.destination,
      deliveredAtMs: record.deliveredAtMs,
      status: record.status,
      host: record.host,
    };
  }
  return null;
}

function toRecord(row: PendingDeliveryRow): PendingDeliveryRecord | null {
  const destination = fromStoredDestination(row.destination);
  if (destination === null) return null;
  const receipt = parseReceipt(row.receipt);
  if (row.receipt !== null && receipt === null) return null;
  return {
    deliveryId: row.delivery_id,
    occurrence: row.occurrence,
    destination,
    firstSendMs: asNumber(row.first_send),
    dueMs: asNumber(row.due_ms),
    argumentsJson: row.arguments,
    receipt,
  };
}

type BeginTxnResult =
  | { readonly ok: true; readonly value: BeginDeliveryResult }
  | { readonly ok: false; readonly code: "corrupt-receipt" };

export function createSqliteDeliveryStore(
  database: Database,
  options: SqliteDeliveryStoreOptions = {},
): NotifyDeliveryStore {
  return {
    begin(input) {
      const storedDestination = toStoredDestination(input.destination);
      try {
        const result = database
          .transaction((): BeginTxnResult => {
            const existing = database
              .query<PendingDeliveryRow, [string, string, string]>(
                "SELECT delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt FROM pending_delivery WHERE p = ? AND destination = ? AND occurrence = ?",
              )
              .get(WORK_PARTITION, storedDestination, input.occurrence);
            if (existing !== null) {
              if (existing.receipt !== null) {
                const receipt = parseReceipt(existing.receipt);
                if (receipt === null) {
                  return { ok: false, code: "corrupt-receipt" };
                }
                return {
                  ok: true,
                  value: { kind: "already-delivered", receipt },
                };
              }
              const dueMs = asNumber(existing.due_ms);
              if (dueMs === null) {
                return {
                  ok: true,
                  value: {
                    kind: "uncertain",
                    deliveryId: existing.delivery_id,
                  },
                };
              }
              if (dueMs > input.nowMs) {
                return {
                  ok: true,
                  value: {
                    kind: "deferred",
                    deliveryId: existing.delivery_id,
                    dueMs,
                  },
                };
              }
              database.run(
                "UPDATE pending_delivery SET due_ms = ? WHERE p = ? AND delivery_id = ? AND receipt IS NULL",
                [input.inFlightUntilMs, WORK_PARTITION, existing.delivery_id],
              );
              return {
                ok: true,
                value: {
                  kind: "send",
                  deliveryId: existing.delivery_id,
                  firstSendMs: asNumber(existing.first_send),
                },
              };
            }
            database.run(
              "INSERT INTO pending_delivery (p, delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)",
              [
                WORK_PARTITION,
                input.deliveryId,
                input.occurrence,
                storedDestination,
                input.inFlightUntilMs,
                input.argumentsJson,
              ],
            );
            return {
              ok: true,
              value: {
                kind: "send",
                deliveryId: input.deliveryId,
                firstSendMs: null,
              },
            };
          })
          .immediate();
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "begin", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "begin", databaseCode(error));
        return failed("store-unavailable");
      }
    },

    markSentAttempt(input) {
      try {
        database.run(
          "UPDATE pending_delivery SET first_send = COALESCE(first_send, ?) WHERE p = ? AND delivery_id = ?",
          [input.sentAtMs, WORK_PARTITION, input.deliveryId],
        );
        return ok(undefined);
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "markSentAttempt",
          databaseCode(error),
        );
        return failed("store-unavailable");
      }
    },

    recordReceipt(input) {
      try {
        database.run(
          "UPDATE pending_delivery SET first_send = COALESCE(first_send, ?), due_ms = NULL, receipt = ? WHERE p = ? AND delivery_id = ?",
          [
            input.receipt.deliveredAtMs,
            JSON.stringify(input.receipt),
            WORK_PARTITION,
            input.deliveryId,
          ],
        );
        return ok(undefined);
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "recordReceipt",
          databaseCode(error),
        );
        return failed("store-unavailable");
      }
    },

    scheduleRetry(input) {
      try {
        database.run(
          "UPDATE pending_delivery SET due_ms = ? WHERE p = ? AND delivery_id = ? AND receipt IS NULL",
          [input.dueMs, WORK_PARTITION, input.deliveryId],
        );
        return ok(undefined);
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "scheduleRetry",
          databaseCode(error),
        );
        return failed("store-unavailable");
      }
    },

    getByOccurrence(destination, occurrence) {
      try {
        const row = database
          .query<PendingDeliveryRow, [string, string, string]>(
            "SELECT delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt FROM pending_delivery WHERE p = ? AND destination = ? AND occurrence = ?",
          )
          .get(WORK_PARTITION, toStoredDestination(destination), occurrence);
        if (row === null) return ok(undefined);
        const record = toRecord(row);
        if (record === null) {
          reportDiagnostic(
            options.onDiagnostic,
            "getByOccurrence",
            "corrupt-receipt",
          );
          return failed("store-unavailable");
        }
        return ok(record);
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "getByOccurrence",
          databaseCode(error),
        );
        return failed("store-unavailable");
      }
    },

    listDue(nowMs, limit) {
      try {
        const bounded = Math.max(0, Math.min(limit, 500));
        const rows = database
          .query<PendingDeliveryRow, [string, string, number, number]>(
            "SELECT delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt FROM pending_delivery WHERE p = ? AND destination LIKE ? AND receipt IS NULL AND due_ms IS NOT NULL AND due_ms <= ? ORDER BY due_ms ASC, delivery_id ASC LIMIT ?",
          )
          .all(WORK_PARTITION, `${NOTIFY_DESTINATION_PREFIX}%`, nowMs, bounded);
        const records: PendingDeliveryRecord[] = [];
        for (const row of rows) {
          const record = toRecord(row);
          if (record === null) {
            reportDiagnostic(options.onDiagnostic, "listDue", "corrupt-row");
            return failed("store-unavailable");
          }
          records.push(record);
        }
        return ok(records);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "listDue", databaseCode(error));
        return failed("store-unavailable");
      }
    },
  };
}
