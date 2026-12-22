import type { AllowedProviders } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import { claimable, type PendingOffer } from "./offers.ts";
import type { CheckedHost } from "./records.ts";

export interface PullOfferTerms extends Omit<CheckedHost, "nowMs"> {
  readonly workId: string;
  readonly offerId: string;
  readonly lifetimeMs: number;
  readonly allowedProviders?: AllowedProviders;
}

/** A claimable offer already exists for the due pull request work. */
export function isPullOffered(tx: Queries, workId: string, nowMs: number) {
  return tx
    .all<PendingOffer>(
      sql`SELECT work_id,host_id,boot,grant_rev,payload FROM offer
        WHERE p='work' AND work_id=${workId} AND status='pending' AND expires_ms>${nowMs}`,
    )
    .some((offer) => claimable(tx, offer, nowMs));
}
