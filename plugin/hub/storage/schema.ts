/**
 * The hub's tables, declared once in Drizzle's SQLite dialect
 * ([design/control-plane.md § Storage](../../../design/control-plane.md#storage)).
 *
 * Every table is partitioned (`plugin/hub/core/partitions.ts`): its first
 * column is `partition`, and its primary key and every index start with
 * it, so a statement that filters on its partition reads that partition's
 * rows only, and an adapter that keeps each partition apart (a Durable
 * Object each) runs the same schema. Times are integer epoch milliseconds
 * in columns named `*_at`; a body is JSON text.
 *
 * `drizzle-kit` generates the migrations in `migrations/` from this file:
 * `bun tools/hub/migrations.ts` after a change here, never an edit by hand.
 * Each table is registered in the records registry
 * (`plugin/shared/records/registry-hub.ts`).
 */
import {
  index,
  integer,
  isNotNull,
  isNull,
  primaryKey,
  sql,
  sqliteTable,
  text,
  uniqueIndex,
} from "../../shared/vendor/drizzle.mjs";
import type { GitHubReadHint } from "../core/webhook-operations.ts";

/**
 * One read of a target at a time: the unit reading `target` through, and
 * the moment another unit may take the read over.
 */
export const inFlightReads = sqliteTable(
  "in_flight_reads",
  {
    partition: text("partition").notNull(),
    target: text("target").notNull(),
    holder: text("holder").notNull(),
    takenAt: integer("taken_at").notNull(),
    deadlineAt: integer("deadline_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.target] }),
    index("in_flight_reads_deadline").on(table.partition, table.deadlineAt),
  ],
);

/**
 * One scheduled job's lease: the run that holds it and until when, and the
 * progress a run stores so the next resumes where it stopped.
 */
export const jobLeases = sqliteTable(
  "job_leases",
  {
    partition: text("partition").notNull(),
    job: text("job").notNull(),
    holder: text("holder"),
    leaseUntil: integer("lease_until"),
    progress: text("progress"),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.partition, table.job] })],
);

/**
 * One scheduled job's next run, kept so a restarted hub runs it when it
 * was due: the moment it is due, and its cadence when it repeats (`null`
 * for a run at one moment, whose row goes once it has run).
 */
export const jobSchedules = sqliteTable(
  "job_schedules",
  {
    partition: text("partition").notNull(),
    job: text("job").notNull(),
    nextRunAt: integer("next_run_at").notNull(),
    everyMs: integer("every_ms"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.partition, table.job] })],
);

/** One hub identity, in the directory. */
export const hubIdentity = sqliteTable("hub_identity", {
  partition: text("partition").primaryKey().notNull(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
});

/** The 10-minute join request and the public key its approval is bound to. */
export const hubJoins = sqliteTable(
  "hub_joins",
  {
    partition: text("partition").notNull(),
    code: text("code").notNull(),
    pollHash: text("poll_hash").notNull(),
    address: text("address").notNull(),
    request: text("request").notNull(),
    expiresAt: integer("expires_at").notNull(),
    failures: integer("failures").notNull(),
    grant: text("grant"),
    consumedAt: integer("consumed_at"),
  },
  (t) => [
    primaryKey({ columns: [t.partition, t.code] }),
    uniqueIndex("hub_joins_poll").on(t.partition, t.pollHash),
    index("hub_joins_expiry").on(t.partition, t.expiresAt),
  ],
);

/** A rolling address window accounts for every admitted request to /v1/join. */
export const hubJoinAttempts = sqliteTable(
  "hub_join_attempts",
  {
    partition: text("partition").notNull(),
    id: text("id").notNull(),
    address: text("address").notNull(),
    receivedAt: integer("received_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.partition, t.id] }),
    index("hub_join_attempts_address").on(t.partition, t.address, t.receivedAt),
    index("hub_join_attempts_expiry").on(t.partition, t.receivedAt),
  ],
);

/** The approved scope and hashes of this host's credentials. */
export const hubEnrollments = sqliteTable(
  "hub_enrollments",
  {
    partition: text("partition").notNull(),
    host: text("host").notNull(),
    request: text("request").notNull(),
    scope: text("scope").notNull(),
    credentialHash: text("credential_hash").notNull(),
    watchHash: text("watch_hash").notNull(),
    nextHash: text("next_hash"),
    nextExpiresAt: integer("next_expires_at"),
    expiresAt: integer("expires_at").notNull(),
    enrolledAt: integer("enrolled_at").notNull(),
    revokedAt: integer("revoked_at"),
    ownerEpoch: text("owner_epoch"),
  },
  (t) => [
    primaryKey({ columns: [t.partition, t.host] }),
    uniqueIndex("hub_enrollments_credential").on(t.partition, t.credentialHash),
    uniqueIndex("hub_enrollments_watch").on(t.partition, t.watchHash),
    uniqueIndex("hub_enrollments_next").on(t.partition, t.nextHash),
  ],
);

/** Approval, enrollment, rotation and revocation as they occurred. */
export const hubEnrollmentAudit = sqliteTable(
  "hub_enrollment_audit",
  {
    partition: text("partition").notNull(),
    id: text("id").notNull(),
    subject: text("subject").notNull(),
    event: text("event").notNull(),
    actor: text("actor").notNull(),
    details: text("details").notNull(),
    occurredAt: integer("occurred_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.partition, t.id] }),
    index("hub_enrollment_audit_time").on(t.partition, t.occurredAt),
  ],
);

/** A report tuple and its latest revision; the body ages out first. */
export const hubReports = sqliteTable(
  "hub_reports",
  {
    partition: text("partition").notNull(),
    incarnation: text("incarnation").notNull(),
    repository: text("repository").notNull(),
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    generation: integer("generation").notNull(),
    revision: integer("revision").notNull(),
    body: text("body"),
    reportedAt: integer("reported_at").notNull(),
  },
  (t) => [
    primaryKey({
      columns: [t.partition, t.incarnation, t.repository, t.kind, t.key],
    }),
    index("hub_reports_time")
      .on(t.partition, t.reportedAt)
      .where(isNotNull(t.body)),
    index("hub_reports_kind_time")
      .on(t.partition, t.kind, t.reportedAt)
      .where(isNotNull(t.body)),
    index("hub_reports_receipt_time")
      .on(t.partition, t.reportedAt)
      .where(sql`${t.kind} = 'receipt'`),
    index("hub_reports_incarnation_rev").on(
      t.partition,
      t.incarnation,
      t.revision,
    ),
    index("hub_reports_projection")
      .on(t.partition, t.incarnation, t.repository, t.kind, t.revision)
      .where(isNotNull(t.body)),
    index("hub_reports_kind_key").on(t.partition, t.kind, t.key),
  ],
);

/**
 * The viewer grants last applied from the hub's settings, in the directory
 * partition: each viewer's identity and the repositories (`all`, or a sorted
 * JSON list of `owner/name` slugs) it may read through `/feed`. Comparing
 * the settings against these rows at startup records every grant addition,
 * edit and removal in `hub_enrollment_audit`.
 */
export const hubViewerGrants = sqliteTable(
  "hub_viewer_grants",
  {
    partition: text("partition").notNull(),
    viewer: text("viewer").notNull(),
    repositories: text("repositories").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.partition, t.viewer] })],
);

/**
 * A cached per-host-partition, per-repository fold of `hub_reports` for
 * the source feed (`/feed`), keyed by `(partition, repository)` in each
 * `host:<id>` partition. Recomputed for the repositories a report changed
 * and rebuilt when `fold_version` advances; holds no state of its own.
 */
export const hubFeedProjections = sqliteTable(
  "hub_feed_projections",
  {
    partition: text("partition").notNull(),
    repository: text("repository").notNull(),
    incarnation: text("incarnation").notNull(),
    foldVersion: integer("fold_version").notNull(),
    revision: integer("revision").notNull(),
    updatedAt: integer("updated_at").notNull(),
    body: text("body").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.partition, t.repository] }),
    index("hub_feed_projections_updated").on(t.partition, t.updatedAt),
  ],
);

/** The largest revision acknowledged for each of the host's incarnations. */
export const hubReportCheckpoints = sqliteTable(
  "hub_report_checkpoints",
  {
    partition: text("partition").notNull(),
    incarnation: text("incarnation").notNull(),
    acknowledgement: integer("acknowledgement").notNull(),
    retiredAt: integer("retired_at"),
  },
  (t) => [
    primaryKey({ columns: [t.partition, t.incarnation] }),
    index("hub_report_checkpoints_retired").on(t.partition, t.retiredAt),
  ],
);

/**
 * One admitted webhook delivery, by its source and delivery id: when it
 * came, what event it named and a SHA-256 of its body, so a delivery id
 * already held, or a body already held under another id, is admitted once.
 * A Linear delivery names the issue it is about, and whether it says the
 * issue left every served queue. Kept 7 days from its arrival, and as long
 * as its body is kept or owes its apply.
 */
export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    partition: text("partition").notNull(),
    source: text("source").notNull(),
    deliveryId: text("delivery_id").notNull(),
    event: text("event").notNull(),
    receivedAt: integer("received_at").notNull(),
    bodyHash: text("body_hash").notNull(),
    issue: text("issue"),
    departure: integer("departure").notNull(),
    hint: text("hint", { mode: "json" }).$type<GitHubReadHint>(),
    sourceVersion: integer("source_version"),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.source, table.deliveryId] }),
    uniqueIndex("webhook_deliveries_body").on(
      table.partition,
      table.source,
      table.bodyHash,
    ),
    index("webhook_deliveries_received").on(table.partition, table.receivedAt),
    // Cross-partition covering index for health source recency queries (`GROUP BY source`).
    index("webhook_deliveries_source_received").on(
      table.source,
      table.receivedAt,
    ),
  ],
);

/**
 * An admitted delivery's body, until it is applied: applying it clears the
 * body, and the row goes 24 hours later. A body, a re-read marker or a
 * departure not yet applied stays, and its
 * delivery's row with it. A cleared body owes nothing and goes with its
 * delivery's row, 7 days after its arrival, read through
 * `webhook_bodies_bodiless`. `size` is the body's length in bytes, 0
 * when none is kept. The partial index covers the partition's pending
 * byte total without reading the body rows. A delivery that would exceed the budget
 * keeps none and is marked for an authoritative re-read (`reread` 1). A
 * tracker issue holding a kept body is an issue the hub holds; when it
 * leaves every served queue its bodies are cleared (`body` null).
 */
export const webhookBodies = sqliteTable(
  "webhook_bodies",
  {
    partition: text("partition").notNull(),
    source: text("source").notNull(),
    deliveryId: text("delivery_id").notNull(),
    body: text("body"),
    size: integer("size").notNull(),
    reread: integer("reread").notNull(),
    issue: text("issue"),
    receivedAt: integer("received_at").notNull(),
    appliedAt: integer("applied_at"),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.source, table.deliveryId] }),
    index("webhook_bodies_applied").on(table.partition, table.appliedAt),
    index("webhook_bodies_pending_size")
      .on(table.partition, table.appliedAt, table.size)
      .where(isNull(table.appliedAt)),
    index("webhook_bodies_bodiless")
      .on(table.partition, table.receivedAt)
      .where(isNull(table.body)),
    index("webhook_bodies_issue").on(
      table.partition,
      table.source,
      table.issue,
    ),
  ],
);

/**
 * The directory's index of admitted GitHub delivery ids, whichever
 * repository's partition admitted them: the redrive job reads it to tell
 * a failed delivery the hub never admitted. Kept 7 days.
 */
export const admittedDeliveries = sqliteTable(
  "admitted_deliveries",
  {
    partition: text("partition").notNull(),
    source: text("source").notNull(),
    deliveryId: text("delivery_id").notNull(),
    admittedAt: integer("admitted_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.source, table.deliveryId] }),
    index("admitted_deliveries_admitted").on(table.partition, table.admittedAt),
  ],
);

/**
 * How many deliveries a source sent in one second, so the webhook
 * listener admits a burst in one second and a sustained rate over a
 * window of seconds without memory shared between requests. Kept a
 * minute, longer than the window it is summed over.
 */
export const webhookRates = sqliteTable(
  "webhook_rates",
  {
    partition: text("partition").notNull(),
    source: text("source").notNull(),
    secondAt: integer("second_at").notNull(),
    count: integer("count").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.source, table.secondAt] }),
    index("webhook_rates_second").on(table.partition, table.secondAt),
  ],
);

/**
 * How far back the redrive job has read a source's delivery log: the
 * newest delivery time a finished run reached, so the next run looks back
 * only to it, less a margin. One row per source in the directory, moved
 * only forward.
 */
export const redriveMarks = sqliteTable(
  "redrive_marks",
  {
    partition: text("partition").notNull(),
    source: text("source").notNull(),
    reachedAt: integer("reached_at").notNull(),
    holdFrom: integer("hold_from"),
  },
  (table) => [primaryKey({ columns: [table.partition, table.source] })],
);

/**
 * One target of the world view: a pull request (`pull:<number>`) or the
 * open pull requests' listing (`repo`) in its repository's partition, or a
 * tracker issue (`linear:<id>`, its team in `scope`) in the directory.
 * `open` and `drive_label` come from its facts; `reported_at` is when a
 * host last reported a drive for it; `departed` says a tracker issue left
 * every served queue, its content cleared. `open`, `drive_label` and the
 * placement (`departed` and `scope`) each keep the version their source
 * gave them (0 before any). A target marked to be read is
 * read once at `read_due_at`, at most 3 times in the minute starting
 * `read_minute_at`. `confirmed_at` is when an authoritative read last
 * confirmed it, `swept_at` when the sweep last read it. `closed_at` is
 * when the work closed (the version of the write that first said so; null
 * while open), which closed work's retention runs from.
 */
export const worldTargets = sqliteTable(
  "world_targets",
  {
    partition: text("partition").notNull(),
    target: text("target").notNull(),
    kind: text("kind").notNull(),
    scope: text("scope"),
    open: integer("open").notNull(),
    openVersion: integer("open_version").notNull(),
    driveLabel: integer("drive_label").notNull(),
    driveLabelVersion: integer("drive_label_version").notNull(),
    reportedAt: integer("reported_at"),
    departed: integer("departed").notNull(),
    placementVersion: integer("placement_version").notNull(),
    markedAt: integer("marked_at"),
    readDueAt: integer("read_due_at"),
    readMinuteAt: integer("read_minute_at").notNull(),
    readsInMinute: integer("reads_in_minute").notNull(),
    copiedAt: integer("copied_at").notNull(),
    confirmedAt: integer("confirmed_at"),
    sweptAt: integer("swept_at"),
    closedAt: integer("closed_at"),
    readRetryDelay: integer("read_retry_delay").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.target] }),
    index("world_targets_due")
      .on(table.partition, table.readDueAt)
      .where(isNotNull(table.readDueAt)),
    index("world_targets_scope").on(
      table.partition,
      table.kind,
      table.scope,
      table.sweptAt,
    ),
    // An open pull request listing is checked against every open pull row, in
    // `openVersion` order, to tell a current listing from one that lags an
    // applied delivery. Partial on `open`, so only a query that looks for open
    // rows can use it and other reads keep the index they planned before.
    index("world_targets_open_pulls")
      .on(table.partition, table.kind, table.openVersion)
      .where(sql`${table.open} = 1`),
    index("world_targets_closed")
      .on(table.partition, table.closedAt)
      .where(isNotNull(table.closedAt)),
  ],
);

/**
 * One fact of a target: its value as JSON (null once cleared), the
 * version its source gave it (an update time, epoch milliseconds), when
 * the hub's copy of it was last written, and when an authoritative read last
 * confirmed it; an applied delivery moves the copy, never the
 * confirmation. A fact an authoritative read no longer lists keeps its row
 * and version, its value cleared and `dropped_at` the time that read began,
 * so a delayed delivery cannot bring it back.
 */
export const worldFacts = sqliteTable(
  "world_facts",
  {
    partition: text("partition").notNull(),
    target: text("target").notNull(),
    fact: text("fact").notNull(),
    value: text("value"),
    version: integer("version").notNull(),
    copiedAt: integer("copied_at").notNull(),
    confirmedAt: integer("confirmed_at"),
    droppedAt: integer("dropped_at"),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.target, table.fact] }),
    index("world_facts_by_head")
      .on(table.partition, table.value)
      .where(sql`${table.fact} = 'head'`),
  ],
);

/**
 * A count in a window, taken by one conditional statement: a host's
 * read-throughs in a minute, or the start of a sweep in an hour. Kept a
 * day.
 */
export const worldRates = sqliteTable(
  "world_rates",
  {
    partition: text("partition").notNull(),
    key: text("key").notNull(),
    windowAt: integer("window_at").notNull(),
    count: integer("count").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.key, table.windowAt] }),
    index("world_rates_window").on(table.partition, table.windowAt),
  ],
);

/**
 * Where a partition's change log stands: the last sequence number a bump
 * took, the log's random id and when it began. A partition begun again (a
 * purge, a restore from the enrollment backup) has another id, which tells
 * a cursor naming the old log apart. Created by the first bump, never
 * trimmed.
 */
export const changeHeads = sqliteTable(
  "change_heads",
  {
    partition: text("partition").notNull(),
    seq: integer("seq").notNull(),
    log: text("log").notNull(),
    startedAt: integer("started_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.partition] })],
);

/**
 * One bump of a target's version in its partition's change log: the
 * sequence number it took (the target's new version), the target, the
 * kinds that moved (their names, comma-separated), a tracker issue's team
 * when it was bumped, and when. Kept 24 hours.
 */
export const changeLog = sqliteTable(
  "change_log",
  {
    partition: text("partition").notNull(),
    seq: integer("seq").notNull(),
    target: text("target").notNull(),
    kinds: text("kinds").notNull(),
    scope: text("scope"),
    at: integer("at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.seq] }),
    index("change_log_at").on(table.partition, table.at),
    index("change_log_target").on(table.partition, table.target, table.seq),
    index("change_log_scope").on(table.partition, table.scope, table.seq),
  ],
);

/**
 * One `changes` call a host holds, in that host's partition, until it is
 * answered or `until_at` passes, and the credential that holds it (`host`
 * or `watch`): a host holds at most 32 at once, at most 31 of them with its
 * watch credential.
 */
export const changeHolds = sqliteTable(
  "change_holds",
  {
    partition: text("partition").notNull(),
    holder: text("holder").notNull(),
    kind: text("kind").notNull(),
    takenAt: integer("taken_at").notNull(),
    untilAt: integer("until_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.holder] }),
    index("change_holds_until").on(table.partition, table.untilAt),
  ],
);

/**
 * The claim on one target of a repository for one stage (`drive` or
 * `followup` on a pull request, `pickup` on a tracker item's work key), in
 * the repository's partition: its latest attempt, the enrolled host it was
 * granted to and the launch metadata that host sent, when it was granted,
 * the lease the host renews, and the end the host wrote onto it. A claim
 * with no end holds its target until `lease_until` plus the drain margin
 * passes; another grant then takes the next attempt over the same row.
 */
export const claims = sqliteTable(
  "hub_claims",
  {
    partition: text("partition").notNull(),
    stage: text("stage").notNull(),
    target: text("target").notNull(),
    attempt: integer("attempt").notNull(),
    host: text("host").notNull(),
    claim: text("claim").notNull(),
    grantedAt: integer("granted_at").notNull(),
    leaseUntil: integer("lease_until").notNull(),
    endedAt: integer("ended_at"),
    end: text("end"),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.stage, table.target] }),
  ],
);

/**
 * The free claim slots a host declared in its latest `hello`, in that
 * host's partition: how many it declared, how many grants since took one,
 * and when it declared them. A grant takes a slot first and gives it back
 * when it was not granted; an end gives back the slot of a claim granted
 * since that `hello`.
 */
export const claimSlots = sqliteTable(
  "hub_claim_slots",
  {
    partition: text("partition").notNull(),
    declared: integer("declared").notNull(),
    taken: integer("taken").notNull(),
    declaredAt: integer("declared_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.partition] })],
);

/**
 * The hub's claim quarantine, in the directory: why it began (a new
 * database, or one restored from the enrollment backup, whose claims may
 * predate grants made since and which does not copy this table), when, and
 * until when the hub grants no new claim. Written once, by the first start
 * that finds no row.
 */
export const quarantine = sqliteTable(
  "quarantine",
  {
    partition: text("partition").notNull(),
    reason: text("reason").notNull(),
    startedAt: integer("started_at").notNull(),
    quarantineUntil: integer("quarantine_until").notNull(),
  },
  (table) => [primaryKey({ columns: [table.partition] })],
);

/** The current or last repository owner. A lapsed row keeps its drain fence. */
export const ownerLeases = sqliteTable(
  "owner_leases",
  {
    partition: text("partition").primaryKey(),
    host: text("host").notNull(),
    leaseUntil: integer("lease_until").notNull(),
  },
  (table) => [
    index("owner_leases_read").on(
      table.partition,
      table.host,
      table.leaseUntil,
    ),
  ],
);

/** The repository's latest disable or undo, mirrored from outside the backup. */
export const ownerDisables = sqliteTable(
  "owner_disables",
  {
    partition: text("partition").primaryKey(),
    generation: integer("generation").notNull(),
    disabledUntil: integer("disabled_until"),
    designatedHost: text("designated_host"),
    proofExpiresAt: integer("proof_expires_at"),
  },
  (table) => [
    index("owner_disables_read").on(
      table.partition,
      table.generation,
      table.disabledUntil,
      table.designatedHost,
      table.proofExpiresAt,
    ),
  ],
);

/** Undo requests sit beside enrollments so completion checks their current membership atomically. */
export const ownerUndos = sqliteTable(
  "owner_undos",
  {
    partition: text("partition").notNull(),
    repository: text("repository").notNull(),
    token: text("token").notNull(),
    generation: integer("generation").notNull(),
    requestedAt: integer("requested_at").notNull(),
    designatedHost: text("designated_host"),
    proofExpiresAt: integer("proof_expires_at"),
    state: text("state", {
      enum: ["pending", "cancelled", "sealed"],
    }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.repository] }),
    index("owner_undos_pending").on(
      table.partition,
      table.state,
      table.repository,
      table.token,
      table.generation,
      table.requestedAt,
      table.designatedHost,
      table.proofExpiresAt,
    ),
  ],
);

/** The first clean hello from each enrolled host during the current undo. */
export const ownerUndoAcks = sqliteTable(
  "owner_undo_acks",
  {
    partition: text("partition").notNull(),
    repository: text("repository").notNull(),
    host: text("host").notNull(),
    acknowledgedAt: integer("acknowledged_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.repository, table.host] }),
    index("owner_undo_acks_read").on(
      table.partition,
      table.repository,
      table.host,
      table.acknowledgedAt,
    ),
  ],
);
