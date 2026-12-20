// Scope: in-memory `NotifyDeliveryStore` adapter for unit tests and isolated runs.
import { ok } from "../../core/outcome.ts";
import type {
  BeginDeliveryResult,
  NotifyDeliveryStore,
  PendingDeliveryRecord,
} from "../../core/chat/notify-types.ts";

function compositeKey(destination: string, occurrence: string): string {
  return JSON.stringify([destination, occurrence]);
}

export function createMemoryDeliveryStore(): NotifyDeliveryStore {
  const byId = new Map<string, PendingDeliveryRecord>();
  const byOccurrence = new Map<string, string>();

  return {
    begin(input) {
      const key = compositeKey(input.destination, input.occurrence);
      const existingId = byOccurrence.get(key);
      if (existingId !== undefined) {
        const existing = byId.get(existingId);
        if (existing !== undefined) {
          if (existing.receipt !== null) {
            return ok<BeginDeliveryResult>({
              kind: "already-delivered",
              receipt: existing.receipt,
            });
          }
          if (existing.dueMs === null) {
            return ok<BeginDeliveryResult>({
              kind: "uncertain",
              deliveryId: existing.deliveryId,
            });
          }
          if (existing.dueMs > input.nowMs) {
            return ok<BeginDeliveryResult>({
              kind: "deferred",
              deliveryId: existing.deliveryId,
              dueMs: existing.dueMs,
            });
          }
          byId.set(existing.deliveryId, {
            ...existing,
            dueMs: input.inFlightUntilMs,
          });
          return ok<BeginDeliveryResult>({
            kind: "send",
            deliveryId: existing.deliveryId,
            firstSendMs: existing.firstSendMs,
          });
        }
      }
      const record: PendingDeliveryRecord = {
        deliveryId: input.deliveryId,
        occurrence: input.occurrence,
        destination: input.destination,
        firstSendMs: null,
        dueMs: input.inFlightUntilMs,
        argumentsJson: input.argumentsJson,
        receipt: null,
      };
      byId.set(record.deliveryId, record);
      byOccurrence.set(key, record.deliveryId);
      return ok<BeginDeliveryResult>({
        kind: "send",
        deliveryId: record.deliveryId,
        firstSendMs: null,
      });
    },

    markSentAttempt(input) {
      const existing = byId.get(input.deliveryId);
      if (existing !== undefined && existing.firstSendMs === null) {
        byId.set(input.deliveryId, {
          ...existing,
          firstSendMs: input.sentAtMs,
        });
      }
      return ok(undefined);
    },

    recordReceipt(input) {
      const existing = byId.get(input.deliveryId);
      if (existing !== undefined) {
        byId.set(input.deliveryId, {
          ...existing,
          firstSendMs: existing.firstSendMs ?? input.receipt.deliveredAtMs,
          dueMs: null,
          receipt: input.receipt,
        });
      }
      return ok(undefined);
    },

    scheduleRetry(input) {
      const existing = byId.get(input.deliveryId);
      if (existing !== undefined && existing.receipt === null) {
        byId.set(input.deliveryId, {
          ...existing,
          dueMs: input.dueMs,
        });
      }
      return ok(undefined);
    },

    getByOccurrence(destination, occurrence) {
      const id = byOccurrence.get(compositeKey(destination, occurrence));
      return ok(id === undefined ? undefined : byId.get(id));
    },

    listDue(nowMs, limit) {
      const due = [...byId.values()]
        .filter(
          (row) =>
            row.receipt === null && row.dueMs !== null && row.dueMs <= nowMs,
        )
        .sort(
          (a, b) =>
            (a.dueMs ?? 0) - (b.dueMs ?? 0) ||
            (a.deliveryId < b.deliveryId ? -1 : 1),
        )
        .slice(0, Math.max(0, limit));
      return ok(due);
    },
  };
}
