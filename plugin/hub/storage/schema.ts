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
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "../../shared/vendor/drizzle.mjs";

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
