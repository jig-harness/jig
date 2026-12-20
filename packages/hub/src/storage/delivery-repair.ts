// Scope: durable watermark of GitHub delivery-log repair, stored in the work
// partition's `event_record` under family `delivery-repair`. Monotonic so a
// restart or failover resumes from the last good point and never skips back.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  type Decision,
  first,
  HubStorageError,
  identifier,
  type Mutate,
  type Queries,
  readQuery,
  safeInteger,
  unchanged,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

export interface DeliveryRepairPosition {
  readonly forgeId: string;
  readonly lastGoodId: number | null;
  readonly lastGoodAtMs: number;
}

export interface DeliveryRepairUpdate extends DeliveryRepairPosition {
  readonly updatedAtMs: number;
}

const FAMILY = "delivery-repair";

function decodePosition(forgeId: string, body: string): DeliveryRepairPosition {
  const value = parseStoredJson(body);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new HubStorageError(
      "invalid-database",
      "invalid stored delivery repair position",
    );
  const record = value as Record<string, unknown>;
  const { version, lastGoodId, lastGoodAtMs } = record;
  const validId =
    lastGoodId === null ||
    (typeof lastGoodId === "number" &&
      Number.isSafeInteger(lastGoodId) &&
      lastGoodId >= 1);
  const validTime =
    typeof lastGoodAtMs === "number" &&
    Number.isSafeInteger(lastGoodAtMs) &&
    lastGoodAtMs >= 0;
  if (
    version !== 1 ||
    !validId ||
    !validTime ||
    Object.keys(record).some(
      (key) => !["version", "lastGoodId", "lastGoodAtMs"].includes(key),
    )
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored delivery repair position",
    );
  return {
    forgeId,
    lastGoodId: lastGoodId as number | null,
    lastGoodAtMs: lastGoodAtMs as number,
  };
}

function readLatest(
  db: Queries,
  forgeId: string,
): DeliveryRepairPosition | undefined {
  const row = first<{ body: string }>(
    db,
    sql`SELECT body FROM event_record
      WHERE p='work' AND family=${FAMILY} AND entity=${forgeId}
      ORDER BY revision DESC LIMIT 1`,
  );
  return row && decodePosition(forgeId, row.body);
}

/** Whether `next` strictly advances past `prior`. */
function advances(
  prior: DeliveryRepairPosition | undefined,
  next: DeliveryRepairPosition,
): boolean {
  if (prior === undefined) return true;
  if (next.lastGoodId !== null) {
    if (prior.lastGoodId === null) return true;
    return (
      next.lastGoodId > prior.lastGoodId ||
      (next.lastGoodId === prior.lastGoodId &&
        next.lastGoodAtMs > prior.lastGoodAtMs)
    );
  }
  return prior.lastGoodId === null && next.lastGoodAtMs > prior.lastGoodAtMs;
}

export function deliveryRepairOperations<Result>(
  read: Queries,
  mutate: Mutate<Result>,
) {
  return {
    deliveryRepairPosition(
      forgeId: string,
    ): DeliveryRepairPosition | undefined {
      const entity = identifier(forgeId);
      return readQuery(() => readLatest(read, entity));
    },

    recordDeliveryRepairPosition(input: DeliveryRepairUpdate): Result {
      const forgeId = identifier(input.forgeId);
      const lastGoodId =
        input.lastGoodId === null
          ? null
          : safeInteger(input.lastGoodId, "delivery repair lastGoodId", 1);
      const lastGoodAtMs = safeInteger(
        input.lastGoodAtMs,
        "delivery repair lastGoodAtMs",
      );
      const updatedAtMs = safeInteger(
        input.updatedAtMs,
        "delivery repair updatedAtMs",
      );
      const next: DeliveryRepairPosition = {
        forgeId,
        lastGoodId,
        lastGoodAtMs,
      };
      const body = canonicalJson({
        version: 1,
        lastGoodId,
        lastGoodAtMs,
      });
      return mutate("work", [], (tx): Decision => {
        const prior = readLatest(tx, forgeId);
        if (!advances(prior, next)) return unchanged;
        tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
          VALUES ('work',${FAMILY},${forgeId},
            (SELECT COALESCE(MAX(revision),0)+1 FROM event_record
              WHERE p='work' AND family=${FAMILY} AND entity=${forgeId}),
            ${forgeId},${updatedAtMs},${body})`);
        return changed;
      });
    },
  };
}
