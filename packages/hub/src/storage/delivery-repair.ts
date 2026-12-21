// Scope: how far one App and repository's delivery log has been reconciled.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  first,
  type Mutate,
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { decidedNow } from "./records.ts";

const FAMILY = "delivery-repair";
const ATTEMPT = "delivery-attempt";

export const DELIVERY_ATTEMPT_LIMIT = 3;

export interface DeliveryAttempt {
  readonly count: number;
  readonly sentAt: number;
}

export function deliveryRepairOperations<Result>(
  read: Queries,
  mutate: Mutate<Result>,
  now: () => number,
) {
  function through(db: Queries, key: string): number | undefined {
    const row = first<{ revision: bigint }>(
      db,
      sql`
      SELECT revision FROM event_record WHERE p='work' AND family=${FAMILY}
      AND entity=${key} ORDER BY revision DESC LIMIT 1`,
    );
    return row && storedInteger(row.revision, "delivery repair position", 1);
  }

  function lastAttempt(db: Queries, entity: string): DeliveryAttempt {
    const row = first<{ revision: bigint; occurred_ms: bigint }>(
      db,
      sql`
      SELECT revision, occurred_ms FROM event_record WHERE p='work' AND family=${ATTEMPT}
      AND entity=${entity} ORDER BY revision DESC LIMIT 1`,
    );
    return row
      ? {
          count: storedInteger(row.revision, "delivery attempt", 1),
          sentAt: storedInteger(row.occurred_ms, "delivery attempt time"),
        }
      : { count: 0, sentAt: 0 };
  }

  return {
    deliveryAttempt: (key: string, guid: string) =>
      readQuery(() => lastAttempt(read, JSON.stringify([key, guid]))),
    reserveDeliveryAttempt(key: string, guid: string): Result {
      const entity = JSON.stringify([key, guid]);
      return mutate("work", [], (tx) => {
        const { count } = lastAttempt(tx, entity);
        if (count >= DELIVERY_ATTEMPT_LIMIT) return unchanged;
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
          VALUES ('work',${ATTEMPT},${entity},${count + 1},'work',${nowMs},'{}')`);
        return changed;
      });
    },
    deliveryRepairThrough: (key: string) => readQuery(() => through(read, key)),
    recordDeliveryRepairThrough(key: string, at: number): Result {
      const revision = safeInteger(at, "delivery repair position", 1);
      return mutate("work", [], (tx) => {
        if ((through(tx, key) ?? 0) >= revision) return unchanged;
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
          VALUES ('work',${FAMILY},${key},${revision},'work',${nowMs},'{}')`);
        return changed;
      });
    },
  };
}
