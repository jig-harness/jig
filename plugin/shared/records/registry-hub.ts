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
export const HUB_SCHEMA = 15;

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
    "hub-viewer-grant",
    "hub_viewer_grants",
    "A viewer identity's last-applied repository grant from the hub's settings, synced at startup so additions, edits and removals are recorded in the audit trail.",
  ),
  hubTable(
    "hub-feed-projection",
    "hub_feed_projections",
    "A cached per-host, per-repository fold of hub_reports for the source feed (/feed), recomputed when a host reports changes and rebuilt when the fold version advances.",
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
  hubTable(
    "hub-webhook-delivery",
    "webhook_deliveries",
    "One admitted webhook delivery from the forge or the tracker: its source, delivery id, event, arrival time and a SHA-256 of its body. A forge delivery keeps its target hint for re-reading without a body. A tracker delivery keeps its issue, its source version when available, and whether it says the issue left every served queue. A delivery whose id or body is already held is acknowledged and not admitted again. Kept 7 days from its arrival.",
  ),
  hubTable(
    "hub-webhook-body",
    "webhook_bodies",
    "An admitted delivery's body and its size in bytes, read by the unit that applies it to the world view. A partition budgets 100 MiB for bodies awaiting application; a delivery whose body would pass that pending budget keeps none and is marked for an authoritative re-read. Applying a delivery clears its body and frees its pending budget immediately; a body never applied stays. A tracker issue with a kept body is one the hub holds. Cleared when its tracker issue leaves every served queue. A row that holds no body goes with its delivery's row, 7 days after its arrival.",
  ),
  hubTable(
    "hub-admitted-delivery",
    "admitted_deliveries",
    "The directory's index of admitted forge delivery ids, whichever repository admitted them. The redrive job asks the forge to send again only a failed delivery this index does not hold. Kept 7 days.",
  ),
  hubTable(
    "hub-webhook-rate",
    "webhook_rates",
    "How many deliveries one source sent in one second, counted by one conditional statement, so the webhook listener admits a burst in one second and a sustained rate over a short window and answers 429 above either. Kept a minute.",
  ),
  hubTable(
    "hub-redrive-mark",
    "redrive_marks",
    "How far back the redrive job read the forge's delivery log: the newest delivery time a finished run reached, so the next run looks back only to it, less a margin. One row per source in the directory, moved only forward and never trimmed.",
  ),
  hubTable(
    "hub-world-target",
    "world_targets",
    "One target of the hub's world view (a pull request, a repository's open pull requests, a tracker issue): whether it is open, has a drive, left every served queue, when it is due to be read, how many reads it had this minute, and when an authoritative read last confirmed it.",
  ),
  hubTable(
    "hub-world-fact",
    "world_facts",
    "One fact of a world-view target (its state, head, labels, a check's conclusion, a review's verdict), with its source's version, when the copy last changed and when an authoritative read last confirmed it.",
  ),
  hubTable(
    "hub-world-rate",
    "world_rates",
    "A count in a window taken by one conditional statement: a host's read-throughs in a minute. Kept a day.",
  ),
  hubTable(
    "hub-change-head",
    "change_heads",
    "Where a partition's change log stands: the last sequence number a bump of a target's version took, the log's random id and when it began. Never trimmed.",
  ),
  hubTable(
    "hub-change-log",
    "change_log",
    "One bump of a pull request's or tracker issue's version in its partition's change log: its sequence number, the target, the kinds of fact that moved and, for a tracker issue, its team. Signals only, no facts. Kept 24 hours.",
  ),
  hubTable(
    "hub-change-hold",
    "change_holds",
    "One change-feed call a host holds open, and the credential that holds it, until it is answered or its deadline passes; a host holds at most 32 at once, at most 31 with its watch credential.",
  ),
  hubTable(
    "hub-claim",
    "hub_claims",
    "The claim on one target of a repository for one stage (a pull request's drive or follow-up, or a tracker item's pickup): its latest attempt, the enrolled host it was granted to and that host's launch metadata, when it was granted, the lease the host renews, and the end the host wrote onto it. A claim with no end holds its target until its lease and the drain margin after it pass.",
  ),
  hubTable(
    "hub-claim-slots",
    "hub_claim_slots",
    "The free claim slots a host declared in its latest hello, how many grants since took one, and when it declared them; the hub grants a host no claim past them.",
  ),
  hubTable(
    "hub-quarantine",
    "quarantine",
    "The hub's claim quarantine: why it began (a new database, or one restored from the enrollment backup, whose claims may predate grants made since), when, and until when the hub grants no new claim. Written once, by the first start that finds none; the backup does not copy it.",
  ),
  hubTable(
    "hub-owner-lease",
    "owner_leases",
    "One owner lease in a repository's partition. The next host can take the row over after its expiry and drain margin.",
  ),
  hubTable(
    "hub-owner-disable",
    "owner_disables",
    "A repository's generation-versioned owner disable or undo tombstone, mirrored in the file kept outside the backup.",
  ),
  hubTable(
    "hub-owner-undo",
    "owner_undos",
    "An owner disable's undo request in the enrollment directory, with its challenge and completion state.",
  ),
  hubTable(
    "hub-owner-undo-ack",
    "owner_undo_acks",
    "An enrolled host's first clean hello acknowledging the current undo request, in the enrollment directory.",
  ),
];
