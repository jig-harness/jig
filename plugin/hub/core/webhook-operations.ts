/**
 * The storage operations of webhook intake
 * ([design/control-plane.md § The world view: events first, reconciled](../../../design/control-plane.md#the-world-view-events-first-reconciled)):
 * the per-second rate slot, the admission of one delivery, the
 * directory's index of admitted forge delivery ids the redrive reads, and
 * the tracker issues the hub holds deliveries for. Each is declared here
 * by its name, its kind, its input and its result; the storage
 * implementation (`plugin/hub/storage/webhook-operations.ts`) holds the
 * one query behind each.
 */
import { operation } from "./storage.ts";

/** The sources the webhook listener takes deliveries from. */
export type WebhookSource = "github" | "linear";

/**
 * Takes one of `source`'s `cap` slots for the second starting at
 * `secondAt`: one statement that counts the delivery only while the
 * second's count is below the cap. `taken` says whether it was counted.
 */
export const takeWebhookSlot = operation<
  { source: string; secondAt: number; cap: number },
  { taken: boolean }
>("takeWebhookSlot", "change");

/** What admitting a delivery did. */
export type Admission = "admitted" | "duplicate-id" | "replayed-body";

/**
 * Admits one delivery: its row and its body, in one statement each that
 * ignores a delivery id or a body hash the partition already holds. A
 * delivery not admitted says which it met. `body` is null for a delivery
 * whose content is not kept (an issue's departure).
 */
export const admitDelivery = operation<
  {
    source: string;
    deliveryId: string;
    event: string;
    receivedAt: number;
    bodyHash: string;
    body: string | null;
    issue: string | null;
    departure: boolean;
  },
  { admission: Admission }
>("admitDelivery", "change");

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

/** Notes that the hub holds deliveries for `issue`, as of `at`. */
export const holdIssue = operation<
  { source: string; issue: string; at: number },
  { held: true }
>("holdIssue", "change");

/** Whether the hub holds deliveries for `issue`. */
export const readHeldIssue = operation<
  { source: string; issue: string },
  { held: boolean }
>("readHeldIssue", "read");

/**
 * Clears every body the partition holds for `issue` and forgets that the
 * hub holds it: the issue left every served queue, so its content goes.
 */
export const purgeIssue = operation<
  { source: string; issue: string },
  { cleared: number; released: boolean }
>("purgeIssue", "change");
