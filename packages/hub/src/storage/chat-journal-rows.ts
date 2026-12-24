// Scope: guarded deletion of chat interaction journal rows. A row is removed
// only while it still holds the arguments and receipt its caller scanned, so a
// revision written after the scan (and not covered by the caller's purge) is
// never orphaned in recovery evidence.
import { sql } from "drizzle-orm/sql";
import { changed, first, unchanged } from "./connection.ts";
import type { RecoveryMutation } from "./recovered.ts";

export const WORK_PARTITION = "work";

/** Deletes each row still unchanged since its scan; counts the rows that
 * changed as raced and leaves them in place. */
export async function deleteUnchangedRows(
  mutate: RecoveryMutation,
  rows: readonly {
    readonly deliveryId: string;
    readonly arguments: string;
    readonly receipt: string | null;
  }[],
): Promise<
  | { readonly ok: true; readonly value: { deleted: number; raced: number } }
  | { readonly ok: false; readonly code: string }
> {
  const written = await mutate(WORK_PARTITION, [], (tx) => {
    let deleted = 0;
    let raced = 0;
    for (const row of rows) {
      const current = first<{ arguments: string; receipt: string | null }>(
        tx,
        sql`SELECT arguments,receipt FROM pending_delivery
          WHERE p=${WORK_PARTITION} AND delivery_id=${row.deliveryId}`,
      );
      if (current === undefined) continue;
      if (
        current.arguments !== row.arguments ||
        current.receipt !== row.receipt
      ) {
        raced += 1;
        continue;
      }
      tx.run(
        sql`DELETE FROM pending_delivery
          WHERE p=${WORK_PARTITION} AND delivery_id=${row.deliveryId}`,
      );
      deleted += 1;
    }
    const value = { deleted, raced };
    return deleted === 0 ? { ...unchanged, value } : { ...changed, value };
  });
  if (!written.ok) return { ok: false, code: written.code };
  return { ok: true, value: written.value };
}
