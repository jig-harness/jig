// Refusal codes a layer words differently from the model. An alias may hold
// only in the model state that explains it; that condition reads the model's
// state before the step and the event, never the layer's answer.

import type {
  HubEvent,
  Operation,
  RefusalCode,
  StateSummary,
} from "../hub-admission-types.ts";
import type { DecisionFacet } from "./compare.ts";
import type { StepContext } from "./subject.ts";

export interface Alias {
  from: string;
  to: RefusalCode;
  when?: (previous: StateSummary, event: HubEvent) => boolean;
  reason: string;
}

export type AliasTable = Partial<Record<Operation, Alias[]>>;

/** The event names a reservation the model has never created. */
export const unknownReservation = (previous: StateSummary, event: HubEvent) =>
  previous.reservations[event.reservation ?? -1] === undefined;

/** A layer's refusal in the model's words; a code without an alias keeps the
    layer's own. */
export function refusal(
  table: AliasTable,
  code: string,
  { previous, step: { event } }: StepContext,
): DecisionFacet {
  const alias = table[event.op]?.find(
    (entry) => entry.from === code && (entry.when?.(previous, event) ?? true),
  );
  return { kind: "refused", code: alias?.to ?? code };
}
