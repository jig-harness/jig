/**
 * The records registry's kinds in the hub (`registry.ts`): the tables of
 * the hub's storage, one kind each, declared in `plugin/hub/storage/schema.ts`
 * and kept in every partition the hub holds (each repository's, each
 * host's and the directory). The hub is optional; a host that enrolls in
 * none keeps none of these.
 */
import type { RecordKind } from "./registry-kind.ts";

const SCHEMA = "hub/storage/schema.ts";
const AT = "the hub's storage, every partition";
/** The hub's schema version: the number of its migrations (`hub/storage/migrations/meta/_journal.json`). */
export const HUB_SCHEMA = 4;

/** A table of the hub's storage. */
function hubTable(name: string, table: string, meaning: string): RecordKind {
  return {
    name,
    medium: "hub",
    owner: SCHEMA,
    at: AT,
    table,
    version: HUB_SCHEMA,
    meaning,
  };
}

export const HUB: RecordKind[] = [
  hubTable(
    "hub-identity",
    "hub_identity",
    "The hub identity's signing key pair.",
  ),
  hubTable(
    "hub-join",
    "hub_joins",
    "A short-lived request to enroll with the hub.",
  ),
  hubTable(
    "hub-join-attempt",
    "hub_join_attempts",
    "An address's request in the rolling join limit.",
  ),
  hubTable(
    "hub-enrollment",
    "hub_enrollments",
    "A host's approved scope and hashed host and watch credentials.",
  ),
  hubTable(
    "hub-enrollment-audit",
    "hub_enrollment_audit",
    "A decision or change in a host's enrollment, with its actor and time.",
  ),
  hubTable(
    "hub-report",
    "hub_reports",
    "The latest reported revision of an enrolled host's record.",
  ),
  hubTable(
    "hub-report-checkpoint",
    "hub_report_checkpoints",
    "The latest report acknowledgement in a host incarnation.",
  ),
  hubTable(
    "hub-in-flight-read",
    "in_flight_reads",
    "The one unit reading a target through to the forge or the tracker, and until when. A unit that finds it held waits for that read's result in storage instead of reading again; once its deadline passes another unit may take it over.",
  ),
  hubTable(
    "hub-job-lease",
    "job_leases",
    "A scheduled job's lease: the run that holds it and until when, the progress that run stored, and when a run last started and finished. A run that finds the lease held does not run, and the next run after a lease lapsed resumes from the stored progress.",
  ),
  hubTable(
    "hub-job-schedule",
    "job_schedules",
    "A scheduled job's next run: when it is due and, for a job that repeats, its cadence. The process adapter's timers read it when the hub starts, so a restart runs each job when it was due rather than forgetting it.",
  ),
];
