// What the model records that no facet compares, each with the reason. The
// tables are typed against the model's state, so a field the model gains must
// be compared or explained here before this compiles.

import type {
  HostSummary,
  LeaseSummary,
  ReservationSummary,
  StateSummary,
} from "../hub-admission-types.ts";

type Reasons<T, Compared extends keyof T> = Record<
  Exclude<keyof T, Compared>,
  string
>;

const SESSIONS =
  "a host's sessions belong to its enrollment, which this replay does not open; tools/packages/hub-enrollment.test.ts checks them";
const LEASE_ID =
  "each layer names a lease its own way; the attempt and host identify it";
const PEER =
  "kept by the host or in the Hub's memory, so it shows only in a later answer";
const RECONCILIATION =
  "recorded by an operation neither layer has; owed to #3560";

const STATE: Reasons<StateSummary, "hosts" | "lease" | "reservations"> = {
  quarantine: "restore has no operation in either layer; owed to #3534",
};
const HOSTS: Reasons<HostSummary, "host" | "enabledRevision"> = {
  issuedRevision:
    "the last revision issued shows only as the revision enabled now",
  incarnation: SESSIONS,
};
const LEASE: Reasons<LeaseSummary, "attempt" | "host" | "grantRevision"> = {
  id: LEASE_ID,
  incarnation: SESSIONS,
};
const RESERVATIONS: Reasons<
  ReservationSummary,
  | "id"
  | "attempt"
  | "host"
  | "grantRevision"
  | "effectKind"
  | "state"
  | "evidence"
  | "invocation"
  | "receiptsIssued"
  | "handoffs"
  | "launches"
> = {
  incarnation: SESSIONS,
  lease: LEASE_ID,
  auditOk:
    "the model's own record that the consume passed every admission check; no layer stores it",
  replyRight: PEER,
  ready: PEER,
  dead: PEER,
  receiptInFlight: PEER,
  journal: PEER,
  fenced: RECONCILIATION,
  senderExcluded: RECONCILIATION,
  destinationExcluded: RECONCILIATION,
  authoritativeAbsent: RECONCILIATION,
  authoritativeApplied: RECONCILIATION,
};

/** Each field of the model's state that no layer is compared on. */
export const MODEL_ONLY: readonly { field: string; reason: string }[] =
  Object.entries({
    "": STATE,
    "hosts.": HOSTS,
    "lease.": LEASE,
    "reservations.": RESERVATIONS,
  }).flatMap(([prefix, fields]) =>
    Object.entries(fields).map(([field, reason]) => ({
      field: `${prefix}${field}`,
      reason,
    })),
  );
