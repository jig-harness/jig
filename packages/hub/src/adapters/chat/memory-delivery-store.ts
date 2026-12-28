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

type StoredDelivery = PendingDeliveryRecord & {
  readonly inFlightSentUntilMs?: number;
};

function beginExisting(
  byId: Map<string, StoredDelivery>,
  existing: StoredDelivery,
  nowMs: number,
  inFlightUntilMs: number,
): BeginDeliveryResult {
  if (existing.receipt !== null) {
    return { kind: "already-delivered", receipt: existing.receipt };
  }
  if (existing.inFlightSentUntilMs !== undefined) {
    return existing.inFlightSentUntilMs > nowMs
      ? {
          kind: "deferred",
          deliveryId: existing.deliveryId,
          dueMs: existing.inFlightSentUntilMs,
        }
      : { kind: "uncertain", deliveryId: existing.deliveryId };
  }
  if (existing.dueMs === null) {
    return { kind: "uncertain", deliveryId: existing.deliveryId };
  }
  if (existing.dueMs > nowMs) {
    return {
      kind: "deferred",
      deliveryId: existing.deliveryId,
      dueMs: existing.dueMs,
    };
  }
  byId.set(existing.deliveryId, { ...existing, dueMs: inFlightUntilMs });
  return {
    kind: "send",
    deliveryId: existing.deliveryId,
    firstSendMs: existing.firstSendMs,
  };
}

export function createMemoryDeliveryStore(): NotifyDeliveryStore {
  const byId = new Map<string, StoredDelivery>();
  const byOccurrence = new Map<string, string>();

  return {
    begin(input) {
      const key = compositeKey(input.destination, input.occurrence);
      const existingId = byOccurrence.get(key);
      const existing =
        existingId === undefined ? undefined : byId.get(existingId);
      if (existing !== undefined) {
        return ok(
          beginExisting(byId, existing, input.nowMs, input.inFlightUntilMs),
        );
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
      if (existing !== undefined && existing.receipt === null) {
        byId.set(input.deliveryId, {
          ...existing,
          firstSendMs: existing.firstSendMs ?? input.sentAtMs,
          dueMs: null,
          ...(input.inFlightUntilMs === undefined
            ? {}
            : { inFlightSentUntilMs: input.inFlightUntilMs }),
        });
      }
      return ok(undefined);
    },

    recordReceipt(input) {
      const existing = byId.get(input.deliveryId);
      if (existing !== undefined) {
        const { inFlightSentUntilMs: _cleared, ...rest } = existing;
        byId.set(input.deliveryId, {
          ...rest,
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
        const { inFlightSentUntilMs: _cleared, ...rest } = existing;
        byId.set(input.deliveryId, {
          ...rest,
          dueMs: input.dueMs,
        });
      }
      return ok(undefined);
    },

    getByOccurrence(destination, occurrence) {
      const id = byOccurrence.get(compositeKey(destination, occurrence));
      const found = id === undefined ? undefined : byId.get(id);
      if (found === undefined) return ok(undefined);
      const { inFlightSentUntilMs: _internal, ...record } = found;
      return ok(record);
    },

    listDue(nowMs, limit) {
      const due = [...byId.values()]
        .filter(
          (row) =>
            row.receipt === null &&
            row.inFlightSentUntilMs === undefined &&
            row.dueMs !== null &&
            row.dueMs <= nowMs,
        )
        .sort(
          (a, b) =>
            (a.dueMs ?? 0) - (b.dueMs ?? 0) ||
            (a.deliveryId < b.deliveryId ? -1 : 1),
        )
        .slice(0, Math.max(0, limit))
        .map(({ inFlightSentUntilMs: _internal, ...record }) => record);
      return ok(due);
    },
  };
}
