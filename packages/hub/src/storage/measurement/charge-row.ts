// Scope: the stored form of a confirmed provider charge.
import { type SQL, sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import { canonicalJson } from "../records.ts";
import { storedBoundary } from "./model.ts";

export interface StoredCharge {
  readonly provider: string;
  readonly accountId: string;
  readonly chargeId: string;
  readonly revision: number;
  readonly binding: string;
  readonly workId: string | null;
  /** The repositories it tells something about, fixed when it was confirmed. */
  readonly boundary: readonly string[] | null;
  readonly occurredAtMs: number;
  /** When its work merged, or null while the work is open. */
  readonly mergedAtMs: number | null;
  readonly amountMicros: number;
  readonly currency: string;
  readonly conflicted: boolean;
}

export const chargeKey = ({
  provider,
  accountId,
  chargeId,
}: Pick<StoredCharge, "provider" | "accountId" | "chargeId">) =>
  canonicalJson([provider, accountId, chargeId]);

/** Stored charges that match a condition on the table `charge`. */
export function readCharges(tx: Queries, where: SQL): StoredCharge[] {
  return tx
    .all<{
      provider: string;
      account_id: string;
      charge_id: string;
      revision: bigint;
      binding: string;
      work_id: string | null;
      boundary: string | null;
      occurred_ms: bigint;
      merge_ms: bigint | null;
      amount_micro: bigint;
      currency: string;
      conflicted: bigint;
    }>(
      sql`SELECT provider,account_id,charge_id,revision,binding,work_id,boundary,occurred_ms,merge_ms,amount_micro,currency,conflicted
        FROM charge WHERE p='work' AND ${where}`,
    )
    .map((row) => ({
      provider: row.provider,
      accountId: row.account_id,
      chargeId: row.charge_id,
      revision: storedInteger(row.revision, "charge.revision", 1),
      binding: row.binding,
      workId: row.work_id,
      boundary: storedBoundary(row.boundary),
      occurredAtMs: storedInteger(row.occurred_ms, "charge.occurred_ms"),
      mergedAtMs:
        row.merge_ms === null
          ? null
          : storedInteger(row.merge_ms, "charge.merge_ms"),
      amountMicros: storedInteger(row.amount_micro, "charge.amount_micro"),
      currency: row.currency,
      conflicted: row.conflicted === 1n,
    }));
}
