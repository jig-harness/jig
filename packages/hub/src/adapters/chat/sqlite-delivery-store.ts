// Scope: SQLite `NotifyDeliveryStore` adapter backed by the Hub's existing
// `pending_delivery` table (`0001_authority.sql`, `UNIQUE(p, destination, occurrence)`).
import type { Database } from "bun:sqlite";
import { failed, ok } from "../../core/outcome.ts";
import type {
  BeginDeliveryResult,
  NotificationReceipt,
  NotifyDeliveryStore,
  PendingDeliveryRecord,
} from "../../core/chat/notify-types.ts";

const WORK_PARTITION = "work";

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

function toRecord(row: PendingDeliveryRow): PendingDeliveryRecord {
  return {
    deliveryId: row.delivery_id,
    occurrence: row.occurrence,
    destination: row.destination,
    firstSendMs: asNumber(row.first_send),
    dueMs: asNumber(row.due_ms),
    argumentsJson: row.arguments,
    receipt: parseReceipt(row.receipt),
  };
}

export function createSqliteDeliveryStore(
  database: Database,
): NotifyDeliveryStore {
  return {
    begin(input) {
      try {
        const result = database
          .transaction((): BeginDeliveryResult => {
            const existing = database
              .query<PendingDeliveryRow, [string, string, string]>(
                "SELECT delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt FROM pending_delivery WHERE p = ? AND destination = ? AND occurrence = ?",
              )
              .get(WORK_PARTITION, input.destination, input.occurrence);
            if (existing !== null) {
              const receipt = parseReceipt(existing.receipt);
              if (receipt !== null) {
                return { kind: "already-delivered", receipt };
              }
              const dueMs = asNumber(existing.due_ms);
              if (dueMs !== null && dueMs > input.nowMs) {
                return {
                  kind: "deferred",
                  deliveryId: existing.delivery_id,
                  dueMs,
                };
              }
              database.run(
                "UPDATE pending_delivery SET due_ms = ? WHERE p = ? AND delivery_id = ? AND receipt IS NULL",
                [input.inFlightUntilMs, WORK_PARTITION, existing.delivery_id],
              );
              return {
                kind: "send",
                deliveryId: existing.delivery_id,
                firstSendMs: asNumber(existing.first_send),
              };
            }
            database.run(
              "INSERT INTO pending_delivery (p, delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)",
              [
                WORK_PARTITION,
                input.deliveryId,
                input.occurrence,
                input.destination,
                input.inFlightUntilMs,
                input.argumentsJson,
              ],
            );
            return {
              kind: "send",
              deliveryId: input.deliveryId,
              firstSendMs: null,
            };
          })
          .immediate();
        return ok(result);
      } catch {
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
      } catch {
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
      } catch {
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
      } catch {
        return failed("store-unavailable");
      }
    },

    getByOccurrence(destination, occurrence) {
      try {
        const row = database
          .query<PendingDeliveryRow, [string, string, string]>(
            "SELECT delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt FROM pending_delivery WHERE p = ? AND destination = ? AND occurrence = ?",
          )
          .get(WORK_PARTITION, destination, occurrence);
        return ok(row === null ? undefined : toRecord(row));
      } catch {
        return failed("store-unavailable");
      }
    },

    listDue(nowMs, limit) {
      try {
        const bounded = Math.max(0, Math.min(limit, 500));
        const rows = database
          .query<PendingDeliveryRow, [string, number, number]>(
            "SELECT delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt FROM pending_delivery WHERE p = ? AND receipt IS NULL AND due_ms IS NOT NULL AND due_ms <= ? ORDER BY due_ms ASC, delivery_id ASC LIMIT ?",
          )
          .all(WORK_PARTITION, nowMs, bounded);
        return ok(rows.map(toRecord));
      } catch {
        return failed("store-unavailable");
      }
    },
  };
}
