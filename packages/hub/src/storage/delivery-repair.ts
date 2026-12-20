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

  return {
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
