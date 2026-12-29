/**
 * The storage operations of webhook intake
 * ([design/control-plane.md § The world view: events first, reconciled](../../../design/control-plane.md#the-world-view-events-first-reconciled)):
 * the rate slot of a delivery, the admission of one delivery, the
 * directory's index of admitted forge delivery ids the redrive reads, and
 * the mark of how far back the redrive last read. Each is declared here
 * by its name, its kind, its input and its result; the storage
 * implementation (`plugin/hub/storage/webhook-operations.ts`) holds the
 * one query behind each.
 */
import { operation } from "./storage.ts";

/** The sources the webhook listener takes deliveries from. */
export type WebhookSource = "github" | "linear";

/**
 * Takes one of `source`'s slots for the second starting at `secondAt`: one
 * statement that counts the delivery only while both limits hold, the
 * second's count below `burst` and the count of every run of
 * `windowSeconds` seconds that includes this one below `windowCap`, later
 * seconds already counted included, so the order deliveries are counted
 * in cannot take a window past its cap. A delivery that is not taken is
 * not counted. `taken` says whether it was.
 */
export const takeWebhookSlot = operation<
  {
    source: string;
    secondAt: number;
    burst: number;
    windowSeconds: number;
    windowCap: number;
  },
  { taken: boolean }
>("takeWebhookSlot", "change");

/** What admitting a delivery did. */
export type Admission = "admitted" | "duplicate-id" | "replayed-body";

/** A delivery to admit, with the most bytes of bodies its partition may hold. */
export interface DeliveryInput {
  readonly source: string;
  readonly deliveryId: string;
  readonly event: string;
  readonly receivedAt: number;
  readonly bodyHash: string;
  readonly body: string;
  /** Bounded routing hint retained even when a GitHub body will not fit. */
  readonly hint?: GitHubReadHint;
  /** The source revision of a Linear issue placement, when supplied. */
  readonly sourceVersion?: number;
  /**
   * The bytes of unapplied bodies the partition may hold: a delivery whose body
   * would take the partition past it is admitted by id with no body kept,
   * and marked for an authoritative re-read.
   */
  readonly bodyBudget: number;
}

export interface GitHubReadHint {
  readonly pulls: readonly number[];
  readonly head: string | null;
}

/** What admitting a delivery did, and whether its body was left for a re-read. */
export interface Admitted {
  readonly admission: Admission;
  readonly reread: boolean;
}

/**
 * Admits one delivery about no tracker issue: its row and its body in one
 * transaction, the row by one statement that ignores a delivery id or a
 * body hash the partition already holds. A delivery not admitted says
 * which it met.
 */
export const admitDelivery = operation<
  DeliveryInput,
  Admitted & { readonly heldBodyBytes: number | null }
>("admitDelivery", "change");

/** Where a tracker delivery's issue is: in a served queue, in another named queue, or in none it names. */
export type IssuePlace = "served" | "elsewhere" | "unnamed";

/**
 * Admits, departs or filters one delivery about tracker issue `issue`, in
 * one transaction that decides against what the partition holds:
 *
 * - `served`: admitted with its body.
 * - otherwise, when the hub does not hold the issue: filtered, and nothing
 *   is written. It holds an issue while the partition keeps a body for it,
 *   or holds its world-view target, not departed and with no departure
 *   still to apply.
 * - `elsewhere` and held: the issue left every served queue, so the
 *   delivery is admitted as its departure with no body, every body kept
 *   for the issue and every fact the world view holds of it is cleared,
 *   and its target is departed, whether or not the world view had one. It
 *   holds no facts until a placement newer than the one held brings it
 *   back, and then a fact only with a version after the departure's
 *   `receivedAt` and after every version cleared, or by a read begun since.
 *   The returning placement is bounded by that same time: a delivery's
 *   needs a version after it, a read must have begun since. That time never
 *   moves back. A departure that cleared held facts bumps the issue's
 *   version with `state` (`bumped` 1).
 * - `unnamed` and held: admitted with its body, since naming no queue says
 *   nothing of a move.
 */
export const admitIssueDelivery = operation<
  DeliveryInput & { readonly issue: string; readonly place: IssuePlace },
  | { readonly admission: "filtered" }
  | (Admitted & { readonly departure: boolean; readonly bumped?: number })
>("admitIssueDelivery", "change");

/** Records in the directory that `deliveryId` was admitted; a held id is ignored. */
export const indexAdmittedDelivery = operation<
  { source: string; deliveryId: string; admittedAt: number },
  { indexed: boolean }
>("indexAdmittedDelivery", "change");

/** Of `deliveryIds`, the ones the directory's index holds. */
export const readAdmittedDeliveries = operation<
  { source: string; deliveryIds: readonly string[] },
  string[]
>("readAdmittedDeliveries", "read");

/** The newest delivery time a finished redrive run reached in `source`'s log; null before the first. */
export const readRedriveMark = operation<
  { source: string },
  { reachedAt: number | null; holdFrom: number | null }
>("readRedriveMark", "read");

/** Moves `source`'s redrive mark forward to `reachedAt`; an earlier time leaves it. */
export const saveRedriveMark = operation<
  { source: string; reachedAt: number; holdFrom: number | null },
  { moved: boolean }
>("saveRedriveMark", "change");
