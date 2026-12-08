/** Read claims recorded at the pickup boundary without changing tick-owned JSON. */
import type { Database } from "bun:sqlite";

/** An intent stays distinct from a claim a tick or an older release can count. */
export const PICKUP_CLAIM_ATTEMPTS_SQL = `
  CREATE TABLE pickup_claim_attempts (
    launch TEXT NOT NULL REFERENCES launches(id) ON DELETE CASCADE,
    item TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('indeterminate', 'claimed', 'refused')),
    PRIMARY KEY (launch, item)
  );`;

/** Claimed item keys for `launch`, ordered for deterministic launch reads. */
export function pickupClaims(launch: string, db: Database): string[] {
  const table = db
    .query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pickup_claims'",
    )
    .get();
  if (table === null) return [];
  return db
    .query("SELECT item FROM pickup_claims WHERE launch = ? ORDER BY item")
    .all(launch)
    .map((row) => (row as { item: string }).item);
}
