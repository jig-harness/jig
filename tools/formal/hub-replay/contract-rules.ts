// How the test-only contract subject answers each operation of the model: which
// ones it answers, seeds, leaves to the harness or owes, the refusal codes it
// words differently, the fields its records do not hold and the records it
// keeps another way. Every condition reads the model, never the stand-in's
// answer.

import type { HubEvent, StateSummary } from "../hub-admission-types.ts";
import { type AliasTable, unknownReservation } from "./aliases.ts";
import type { Facet } from "./compare.ts";
import type { FieldGap, Projection } from "./fields.ts";
import type { OperationTable, Owed } from "./subject.ts";

const ALL_FACETS: readonly Facet[] = [
  "decision",
  "state",
  "durable",
  "effects",
];
const OPEN = new Set([
  "possibly-started",
  "possibly-sent",
  "running",
  "escalated",
]);

const owed = (issue: number, reason: string) =>
  ({ mode: "owed", issue, reason }) as const;
const seeded = { mode: "seeded", unobserved: ALL_FACETS } as const;
const driven = { mode: "driven", unobserved: ALL_FACETS } as const;
const answered = { mode: "answered" } as const;

/** How the contract subject handles each operation of the model. */
export const CONTRACT_OPERATIONS = {
  "grant.revoke": seeded,
  "grant.issue": seeded,
  "host.hello": owed(
    3532,
    "host sessions and incarnations have no contract route",
  ),
  "restore.fence": owed(3534, "the restore fence has no contract route"),
  "restore.open": owed(3534, "opening after a restore has no contract route"),
  "work.claim": answered,
  "lease.renew": owed(3559, "lease renewal has no contract route"),
  "lease.release": owed(3559, "lease release has no contract route"),
  "lease.expire": driven,
  "effect.reserve": seeded,
  "effect.consume": answered,
  "effect.admitted": seeded,
  "network.lose-reply": driven,
  "hub.crash": driven,
  "hub.recover": driven,
  "host.record-handoff": driven,
  "host.burn-unused": driven,
  "host.crash": driven,
  "host.launch": driven,
  "host.runtime-fence": seeded,
  "hub.verify-sender-exclusion": seeded,
  "hub.verify-destination-exclusion": seeded,
  "hub.confirm-authoritative-absent": seeded,
  "hub.confirm-authoritative-applied": seeded,
  "effect.reconcile": seeded,
  "effect.escalate": seeded,
  "effect.abandon": owed(
    3560,
    "abandoning a reservation has no contract route",
  ),
  "admin.effect.resolve": owed(
    3560,
    "administrator resolution has no contract route",
  ),
} as const satisfies OperationTable;

/** Contract refusal codes read as the model's, one table per operation. */
export const CONTRACT_ALIASES: AliasTable = {
  "effect.consume": [
    {
      from: "lease-expired",
      to: "lease-lost",
      reason:
        "the model's lease-lost covers a lease that lapsed as well as one another attempt holds",
    },
    {
      from: "not-found",
      to: "invalid-request",
      when: unknownReservation,
      reason:
        "the contract names a reservation it does not hold not-found; the model calls the request invalid",
    },
    {
      from: "grant-stale",
      to: "invalid-request",
      when: unknownReservation,
      reason:
        "the contract checks the host's grant before it looks a reservation up; the model checks that the reservation exists first",
    },
  ],
};

const NO_GRANT_REVISION =
  "the contract's records keep a grant revision on the host only";

/** Fields of the model the contract's records do not hold. */
export const CONTRACT_GAPS: readonly FieldGap[] = [
  {
    facet: "durable",
    field: "lease.grantRevision",
    reason: NO_GRANT_REVISION,
  },
  {
    facet: "durable",
    field: "reservations.grantRevision",
    reason: NO_GRANT_REVISION,
  },
  {
    facet: "durable",
    field: "reservations.evidence",
    reason:
      "the contract subject has no settlement route, so it records no settlement evidence",
  },
  {
    facet: "durable",
    field: "targetHeldBy",
    reason:
      "the stand-in holds exclusivity in the lease row only; an open effect holds nothing",
  },
];

/** Records the contract subject keeps another way than the model. */
export const CONTRACT_PROJECTIONS: readonly Projection[] = [
  {
    facets: ["durable"],
    field: "reservations.effectKind",
    reason: "a pull-request merge stands for the model's external write",
  },
];

function holdsWithoutLease(previous: StateSummary) {
  return (
    previous.lease === null &&
    previous.reservations.some((r) => OPEN.has(r.state))
  );
}

export function contractOwed(
  step: { event: HubEvent; decision: { kind: string } },
  previous: StateSummary,
): Owed | undefined {
  const { op } = step.event;
  if ((op === "work.claim" || op === "effect.consume") && previous.quarantine)
    return {
      issue: 3534,
      reason: "the contract handlers have no quarantine check",
    };
  if (op === "work.claim" && holdsWithoutLease(previous))
    return {
      issue: 3560,
      reason:
        "the stand-in holds exclusivity in the lease row only; an open effect holds nothing",
    };
  return undefined;
}
