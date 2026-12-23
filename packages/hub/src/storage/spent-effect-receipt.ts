import { sql } from "drizzle-orm/sql";
import { first, type Queries } from "./connection.ts";
import type { ConsumeEffect } from "./effects.ts";

/** Seek each unique key separately, preferring a match owned by the caller. */
export function spentEffectReceipt(
  db: Queries,
  {
    id,
    hostId,
    reservationId,
    invocationId,
  }: Pick<ConsumeEffect, "id" | "hostId" | "reservationId" | "invocationId">,
) {
  return first<{ caller: string }>(
    db,
    sql`SELECT caller FROM (
      SELECT caller FROM spent_admission WHERE operation='OP-EFF-02' AND identity=${reservationId}
      UNION ALL
      SELECT caller FROM spent_admission WHERE operation='OP-EFF-02' AND invocation=${invocationId}
      UNION ALL
      SELECT caller FROM spent_admission WHERE operation='OP-EFF-02' AND caller=${hostId} AND request_id=${id}
    ) ORDER BY (caller=${hostId}) DESC LIMIT 1`,
  );
}
