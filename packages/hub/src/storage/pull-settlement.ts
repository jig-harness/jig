// Scope: how a pull request that an attempt opened ended. The trusted read that
// finds it merged or closed records that in its own decision, once.
import { sql } from "drizzle-orm/sql";
import type { PullReadinessFacts } from "../core/pull-readiness.ts";
import type { Queries } from "./connection.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import type { SourceItemRef } from "./source-model.ts";

export const SETTLEMENT_FAMILY = "pull-settlement";

/** How a pull request ended. A merge is final, and a closed one can reopen. */
export type Settlement =
  | { readonly outcome: "merged"; readonly mergeSha: string }
  | { readonly outcome: "closed" | "reopened" };

export function settlementOf(
  db: Queries,
  { partition, item }: SourceItemRef,
): Settlement | undefined {
  const body = latestEvent(db, partition, SETTLEMENT_FAMILY, item)?.body;
  return settlementIn(body);
}

export function settlementIn(
  body: Readonly<Record<string, unknown>> | undefined,
): Settlement | undefined {
  switch (body?.outcome) {
    case "merged":
      return { outcome: "merged", mergeSha: String(body.mergeSha) };
    case "closed":
    case "reopened":
      return { outcome: body.outcome };
    default:
      return undefined;
  }
}

/** The proof read by the dashboard for the same settlement as settlementOf. */
export const storedSettlementBody = sql`(SELECT body FROM event_record
  WHERE p=i.p AND entity=i.item AND family=${SETTLEMENT_FAMILY}
  ORDER BY revision DESC LIMIT 1)`;

/** A merged pull request whose merge commit no read has named yet. */
export const unsettledMerge = (partition: string) =>
  sql`i.source_state='merged' AND NOT EXISTS (SELECT 1 FROM event_record
    WHERE p=${partition} AND entity=i.item AND family=${SETTLEMENT_FAMILY}
      AND json_extract(body,'$.outcome')='merged')`;

/** Record how a pull request ended, once for each change of it. */
export function settlePull(
  db: Queries,
  ref: SourceItemRef,
  state: string | undefined,
  { mergeSha }: Pick<PullReadinessFacts, "mergeSha">,
  observedAtMs: number,
): void {
  const last = settlementOf(db, ref)?.outcome;
  let next: Settlement | undefined;
  if (last === "merged") return;
  if (state === "merged" && mergeSha) next = { outcome: "merged", mergeSha };
  else if (state === "closed" && last !== "closed")
    next = { outcome: "closed" };
  else if (state === "open" && last === "closed")
    next = { outcome: "reopened" };
  if (!next) return;
  appendEvent(db, {
    partition: ref.partition,
    family: SETTLEMENT_FAMILY,
    entity: ref.item,
    binding: ref.item,
    occurredAtMs: observedAtMs,
    body: { ...next },
  });
}
