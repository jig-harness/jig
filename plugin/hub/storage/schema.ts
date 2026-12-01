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
  isNull,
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

/**
 * One admitted webhook delivery, by its source and delivery id: when it
 * came, what event it named and a SHA-256 of its body, so a delivery id
 * already held, or a body already held under another id, is admitted once.
 * A Linear delivery names the issue it is about, and whether it says the
 * issue left every served queue. Kept 7 days from its arrival.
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
  },
  (table) => [
    primaryKey({ columns: [table.partition, table.source, table.deliveryId] }),
    uniqueIndex("webhook_deliveries_body").on(
      table.partition,
      table.source,
      table.bodyHash,
    ),
    index("webhook_deliveries_received").on(table.partition, table.receivedAt),
  ],
);

/**
 * An admitted delivery's body, until it is applied and 24 hours after;
 * a body never applied stays. A row that holds no body (a departure, a
 * re-read marker, a cleared body) goes with its delivery's row, 7 days
 * after its arrival, read through `webhook_bodies_bodiless`. `size` is the body's length in bytes, 0
 * when none is kept, so a partition's held bodies are summed from an
 * index. A delivery whose body would take its partition past its budget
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
    index("webhook_bodies_size").on(table.partition, table.size),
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
 * listener admits at most its cap a second without memory shared between
 * requests. Kept a minute.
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
