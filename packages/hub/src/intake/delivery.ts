// Scope: what an authenticated webhook body asks of the Hub: which source it
// belongs to, which item must be read again, and the identity that tells one
// event from another. Everything here comes from the signed bytes.
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import type { WebhookSource } from "../server/types.ts";
import { canonicalJson } from "../storage/records.ts";
import type { BaseMove } from "../storage/base-mergeability.ts";
import type { SourceTarget } from "../storage/source-model.ts";
import { stableId, text } from "./values.ts";

/** One item a delivery concerns, in the source that must serve it. */
export interface DeliveredItem {
  readonly subject: SourceSubject;
  readonly target: SourceTarget;
  readonly identity: string;
  readonly baseMove?: BaseMove;
  readonly baseOnly?: boolean;
}

export type DeliveryMapping =
  /** The body does not have the shape its source sends. */
  | { readonly kind: "invalid" }
  /** The event names no source, as a webhook ping does. */
  | { readonly kind: "unscoped" }
  /** The event names a source but no item whose facts the Hub keeps. */
  | { readonly kind: "untracked"; readonly subject: SourceSubject }
  | { readonly kind: "tracked"; readonly items: readonly DeliveredItem[] }
  /** The event names an issue and not where it is. Only the rows the Hub keeps
   * can tell, and an issue without a row is nothing the Hub tracks. */
  | {
      readonly kind: "unplaced";
      readonly partition: string;
      readonly issueId: string;
      readonly itemIn: (namespace: string) => DeliveredItem;
    };

export const INVALID = {
  kind: "invalid",
} as const satisfies DeliveryMapping;
export const UNSCOPED = {
  kind: "unscoped",
} as const satisfies DeliveryMapping;

/** The signed fields that describe one occurrence. An absent one is null. */
export interface Occurrence {
  readonly source: WebhookSource;
  /** The event the body describes. The unsigned event header never names it. */
  readonly shape: string;
  readonly action: unknown;
  /** The ID of the review, comment, check or other part that changed. */
  readonly part?: unknown;
  readonly commit?: unknown;
  readonly changedAt?: unknown;
}

/**
 * The identity of one delivery: its item, its occurrence fields and the digest
 * of the whole body. A redelivery repeats all of them. Two events that share a
 * head and an update time still differ in their part or their body.
 */
export function deliveryIdentity(
  target: SourceTarget,
  occurrence: Occurrence,
  bodyDigest: string,
): string {
  const scalar = (value: unknown) => stableId(value) ?? text(value, 128);
  return canonicalJson({
    source: occurrence.source,
    partition: target.partition,
    target: target.target,
    shape: occurrence.shape,
    action: scalar(occurrence.action) ?? null,
    part: scalar(occurrence.part) ?? null,
    commit: scalar(occurrence.commit) ?? null,
    changedAt: scalar(occurrence.changedAt) ?? null,
    body: bodyDigest,
  });
}
