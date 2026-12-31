import type { AllowedProviders } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  type Decision,
  identifier,
  type Queries,
  refuse,
  safeInteger,
} from "./connection.ts";
import { endPlaceWait } from "./place-waits.ts";
import { claimable, nextEvaluation, type PendingOffer } from "./offers.ts";
import {
  canonicalJson,
  type CheckedHost,
  hostGrantMatches,
  quarantined,
} from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import type { SourceItemRef } from "./source-model.ts";
import { latestWatermark } from "./source-reads.ts";
import {
  type ExclusiveTarget,
  targetHeld,
  targetKey,
} from "./exclusive-target.ts";
import { insertOffer, offerBody } from "./work.ts";
import { sourceItemOf } from "./work-id.ts";

export interface PullOfferTerms extends Omit<CheckedHost, "nowMs"> {
  readonly workId: string;
  readonly offerId: string;
  readonly lifetimeMs: number;
  readonly allowedProviders?: AllowedProviders;
}

/** Start an offer only under the current grant and with both partitions held. */
export function decidePullOffer(
  mutate: RecoveryMutation,
  clock: () => number,
  terms: PullOfferTerms,
  decide: (tx: Queries, nowMs: number) => Decision,
) {
  const { workId, offerId, hostId, boot } = terms;
  [workId, offerId, hostId, boot].forEach(identifier);
  const partition = sourceItemOf(workId)?.partition;
  if (!partition) return Promise.resolve(refuse("not-found"));
  return mutate("work", ["directory", partition], (tx) => {
    const nowMs = safeInteger(clock(), "Hub clock");
    if (quarantined(tx, nowMs)) return refuse("quarantine-active");
    if (!hostGrantMatches(tx, "work", { ...terms, nowMs }))
      return refuse("grant-unavailable");
    return decide(tx, nowMs);
  });
}

/** Give the next round or follow-up one slot and keep the evidence it uses. */
export function recordPullOffer(
  tx: Queries,
  terms: PullOfferTerms,
  nowMs: number,
  ref: SourceItemRef,
  target: ExclusiveTarget,
  draft: Pick<Parameters<typeof offerBody>[0], "round" | "followup">,
  namesSource?: boolean,
) {
  if (targetHeld(tx, targetKey(target))) return refuse("already-claimed");
  const { partition, item } = ref;
  const evidenceRevision = latestWatermark(tx, { partition, target: item });
  const inputs = [{ partition, target: item, watermark: evidenceRevision }];
  const evaluation = nextEvaluation(tx, terms) ?? 1;
  const expiresAtMs = nowMs + terms.lifetimeMs;
  const targets = [target];
  const result = insertOffer(
    tx,
    {
      ...terms,
      target: canonicalJson([partition, item]),
      targets,
      inputs,
      evidenceRevision,
      evaluation,
      remaining: 1,
      expiresAtMs,
    },
    offerBody({ targets, inputs, ...draft }),
    namesSource,
  );
  if (!result.ok) return result;
  endPlaceWait(tx, terms.workId, nowMs);
  tx.run(sql`UPDATE work_order SET remaining=1,
      eligibility='' || json_remove(eligibility,'$.dispatchBaseRefusal')
    WHERE p='work' AND work_id=${terms.workId}`);
  return { ...result, evidenceRevision, evaluation, expiresAtMs };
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
