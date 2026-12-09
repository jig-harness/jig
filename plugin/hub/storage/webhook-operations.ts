/**
 * The one implementation of each webhook intake operation the core names
 * (`plugin/hub/core/webhook-operations.ts`), written as the rest of the
 * storage operations are (`operations.ts`): every statement prepared
 * before the first is sent, each filtering on or writing the partition it
 * was prepared for, and each decision in a statement's condition.
 */
import { failed, ok } from "../../shared/outcome.ts";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from "../../shared/vendor/drizzle.mjs";
import {
  type Admission,
  admitDelivery,
  admitIssueDelivery,
  type DeliveryInput,
  indexAdmittedDelivery,
  readAdmittedDeliveries,
  readRedriveMark,
  saveRedriveMark,
  takeWebhookSlot,
} from "../core/webhook-operations.ts";
import type { StorageOperation } from "../core/storage.ts";
import { issueTarget } from "../core/world-operations.ts";
import type { HubDatabase, Implementation } from "./operations.ts";
import {
  admittedDeliveries,
  redriveMarks,
  webhookBodies,
  webhookDeliveries,
  webhookRates,
  worldTargets,
} from "./schema.ts";
import { forgetContent } from "./world-write.ts";

/** The most delivery ids one read of the admitted index takes. */
const MOST_IDS = 1_000;

function implement<Input, Result>(
  op: StorageOperation<Input, Result>,
  prepare: Implementation<Input, Result>["prepare"],
): Implementation<Input, Result> {
  return { op, prepare };
}

const isTime = (value: unknown): value is number => Number.isSafeInteger(value);

const refuse = (op: string, reason: string) =>
  failed("refused", `${op}: ${reason}`);

const isWhole = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;

const takeWebhookSlotImpl = implement(
  takeWebhookSlot,
  (db, partition, { source, secondAt, burst, windowSeconds, windowCap }) => {
    if (
      !isTime(secondAt) ||
      !isWhole(burst) ||
      !isWhole(windowSeconds) ||
      !isWhole(windowCap)
    )
      return refuse(
        takeWebhookSlot.name,
        "secondAt must be whole milliseconds, and burst, windowSeconds and windowCap whole numbers above 0",
      );
    // One statement: the select yields its row only while every window
    // that holds this second is below its cap, and only a yielded row
    // inserts the second's count or raises it, so the window holds on both
    // paths; an existing second's count is raised only while it is below
    // the burst cap. A delivery can be counted after later ones (its time
    // is taken before its body is read), so the windows are the one ending
    // with its second and the one ending with each later counted second
    // that still holds it. The select has a WHERE, which SQLite needs to
    // read the conflict clause that follows it.
    const span = windowSeconds * 1000;
    const ofSource = (row: string) =>
      sql`${sql.raw(row)}.partition = ${partition} and ${sql.raw(row)}.source = ${source}`;
    const sumEnding = (end: unknown) =>
      sql`(select coalesce(sum(held.count), 0) from ${webhookRates} as held where ${ofSource("held")} and held.second_at > ${end} - ${span} and held.second_at <= ${end})`;
    const laterFull = sql`exists (select 1 from ${webhookRates} as later where ${ofSource("later")} and later.second_at > ${secondAt} and later.second_at < ${secondAt + span} and ${sumEnding(sql.raw("later.second_at"))} >= ${windowCap})`;
    const take = db
      .insert(webhookRates)
      .select(
        sql`select ${partition}, ${source}, ${secondAt}, 1 where ${sumEnding(secondAt)} < ${windowCap} and not ${laterFull}`,
      )
      .onConflictDoUpdate({
        target: [
          webhookRates.partition,
          webhookRates.source,
          webhookRates.secondAt,
        ],
        set: { count: sql`${webhookRates.count} + 1` },
        setWhere: lt(webhookRates.count, burst),
      })
      .returning({ count: webhookRates.count })
      .prepare();
    return ok({
      statements: [take],
      run: () => ({ taken: take.all().length > 0 }),
    });
  },
);

/** Why a delivery's input cannot be admitted; null when it can. */
function admissionInputFault(input: DeliveryInput): string | null {
  if (!isTime(input.receivedAt)) return "receivedAt is no time";
  if (!Number.isSafeInteger(input.bodyBudget) || input.bodyBudget < 0)
    return "bodyBudget must be a whole number of bytes, 0 or more";
  return null;
}

/**
 * The statements that admit one delivery to `partition`: its row (one
 * insert that ignores a held delivery id and a held body hash alike), its
 * body row in each of three forms (kept; left for a re-read; none, for a
 * departure), the read that tells a held id from a held body, and the sum
 * of the bytes the partition's bodies hold.
 */
function admissionStatements(
  db: HubDatabase,
  partition: string,
  input: DeliveryInput,
  issue: string | null,
  departure: boolean,
) {
  const key = { partition, source: input.source, deliveryId: input.deliveryId };
  const bodyRow = { ...key, issue, receivedAt: input.receivedAt };
  const keepAs = (body: string | null, size: number, reread: number) =>
    db
      .insert(webhookBodies)
      .values({ ...bodyRow, body, size, reread })
      .onConflictDoNothing()
      .prepare();
  const size = new TextEncoder().encode(input.body).byteLength;
  return {
    size,
    admit: db
      .insert(webhookDeliveries)
      .values({
        ...key,
        event: input.event,
        receivedAt: input.receivedAt,
        bodyHash: input.bodyHash,
        hint: input.hint ?? null,
        sourceVersion: input.sourceVersion ?? null,
        issue,
        departure: departure ? 1 : 0,
      })
      .onConflictDoNothing()
      .returning({ id: webhookDeliveries.deliveryId })
      .prepare(),
    keep: keepAs(input.body, size, 0),
    reread: keepAs(null, 0, 1),
    none: keepAs(null, 0, 0),
    held: db
      .select({ id: webhookDeliveries.deliveryId })
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.partition, partition),
          eq(webhookDeliveries.source, input.source),
          eq(webhookDeliveries.deliveryId, input.deliveryId),
        ),
      )
      .prepare(),
    total: db
      .select({
        bytes: sql<number>`coalesce(sum(${webhookBodies.size}), 0)`,
      })
      .from(webhookBodies)
      .where(
        and(
          eq(webhookBodies.partition, partition),
          isNull(webhookBodies.appliedAt),
        ),
      )
      .prepare(),
  };
}

type AdmissionStatements = ReturnType<typeof admissionStatements>;

/** The statements of `admissionStatements`, as the storage port lists them. */
function listed(statements: AdmissionStatements) {
  const { admit, keep, reread, none, held, total } = statements;
  return [admit, keep, reread, none, held, total];
}

/**
 * Runs one admission inside the operation's transaction: the row, then
 * its body kept when it fits the budget, else none and marked for a
 * re-read; a departure keeps none. Not admitted, it says which held thing
 * it met.
 */
function runAdmission(
  statements: AdmissionStatements,
  budget: number,
  departure: boolean,
  mustRead = false,
): { admission: Admission; reread: boolean; heldBodyBytes: number | null } {
  if (statements.admit.all().length === 0)
    return {
      admission:
        statements.held.all().length > 0 ? "duplicate-id" : "replayed-body",
      reread: false,
      heldBodyBytes: null,
    };
  if (departure) {
    statements.none.run();
    return { admission: "admitted", reread: false, heldBodyBytes: null };
  }
  const bytes = Number(statements.total.all()[0]?.bytes ?? 0);
  if (!mustRead && bytes + statements.size <= budget) {
    statements.keep.run();
    return {
      admission: "admitted",
      reread: false,
      heldBodyBytes: bytes + statements.size,
    };
  }
  statements.reread.run();
  return { admission: "admitted", reread: true, heldBodyBytes: bytes };
}

const admitDeliveryImpl = implement(admitDelivery, (db, partition, input) => {
  const fault = admissionInputFault(input);
  if (fault !== null) return refuse(admitDelivery.name, fault);
  const statements = admissionStatements(db, partition, input, null, false);
  return ok({
    statements: listed(statements),
    run: () => runAdmission(statements, input.bodyBudget, false),
  });
});

const admitIssueDeliveryImpl = implement(
  admitIssueDelivery,
  (db, partition, input) => {
    const fault = admissionInputFault(input);
    if (fault !== null) return refuse(admitIssueDelivery.name, fault);
    const { source, issue, place } = input;
    const ofIssue = and(
      eq(webhookBodies.partition, partition),
      eq(webhookBodies.source, source),
      eq(webhookBodies.issue, issue),
    );
    // The hub holds an issue while it keeps a body for it, or its world view
    // holds it, not departed. An admitted departure departs the copy at
    // once, so one held again was brought back since, whether or not that
    // departure is applied yet.
    const copied = db
      .select({ target: worldTargets.target })
      .from(worldTargets)
      .where(
        and(
          eq(worldTargets.partition, partition),
          eq(worldTargets.target, issueTarget(issue)),
          eq(worldTargets.departed, 0),
        ),
      )
      .prepare();
    const holds = db
      .select({ id: webhookBodies.deliveryId })
      .from(webhookBodies)
      .where(
        and(
          ofIssue,
          sql`(${isNotNull(webhookBodies.body)} or ${webhookBodies.reread} = 1)`,
        ),
      )
      .limit(1)
      .prepare();
    const purge = db
      .update(webhookBodies)
      .set({ body: null, size: 0, reread: 0 })
      .where(ofIssue)
      .prepare();
    const forget = forgetContent(
      db,
      partition,
      issueTarget(issue),
      input.receivedAt,
      input.sourceVersion,
    );
    const placement =
      input.sourceVersion === undefined
        ? null
        : db
            .select({
              version: worldTargets.placementVersion,
              departed: worldTargets.departed,
            })
            .from(worldTargets)
            .where(
              and(
                eq(worldTargets.partition, partition),
                eq(worldTargets.target, issueTarget(issue)),
              ),
            )
            .prepare();
    const newestQueued =
      input.sourceVersion === undefined || place !== "elsewhere"
        ? null
        : db
            .select({ version: webhookDeliveries.sourceVersion })
            .from(webhookBodies)
            .innerJoin(webhookDeliveries, bodyOfDelivery)
            .where(
              and(
                ofIssue,
                isNull(webhookBodies.appliedAt),
                eq(webhookDeliveries.departure, 0),
                sql`(${webhookBodies.body} is not null or ${webhookBodies.reread} = 1)`,
                sql`${webhookDeliveries.sourceVersion} >= ${input.sourceVersion}`,
              ),
            )
            .orderBy(sql`${webhookDeliveries.sourceVersion} desc`)
            .limit(1)
            .prepare();
    const staying = admissionStatements(db, partition, input, issue, false);
    const leaving = admissionStatements(db, partition, input, issue, true);
    return ok({
      statements: [
        holds,
        copied,
        purge,
        ...(placement === null ? [] : [placement]),
        ...(newestQueued === null ? [] : [newestQueued]),
        ...forget.statements,
        ...listed(staying),
        ...listed(leaving),
      ],
      run: () => {
        const held = () => holds.all().length > 0 || copied.all().length > 0;
        if (place !== "served" && !held())
          return { admission: "filtered" } as const;
        const heldPlacement = placement?.get();
        const mustOrder =
          place === "elsewhere" || heldPlacement?.departed === 1;
        const newest = Math.max(
          heldPlacement?.version ?? 0,
          newestQueued?.get()?.version ?? 0,
        );
        const revision = input.sourceVersion;
        if (mustOrder && revision !== undefined && revision < newest)
          return { admission: "filtered" } as const;
        const mustRead =
          mustOrder && revision !== undefined && revision === newest;
        const departure = place === "elsewhere" && !mustRead;
        const { admission, reread } = runAdmission(
          departure ? leaving : staying,
          input.bodyBudget,
          departure,
          mustRead,
        );
        // Only a newly admitted departure can clear what is held now. A
        // duplicate or replayed old departure must not erase a later body.
        if (departure && admission === "admitted") {
          purge.run();
          const bumped = forget.run();
          if (bumped > 0) return { admission, reread, departure, bumped };
        }
        return { admission, reread, departure };
      },
    });
  },
);

const indexAdmittedDeliveryImpl = implement(
  indexAdmittedDelivery,
  (db, partition, { source, deliveryId, admittedAt }) => {
    if (!isTime(admittedAt))
      return refuse(indexAdmittedDelivery.name, "admittedAt is no time");
    const index = db
      .insert(admittedDeliveries)
      .values({ partition, source, deliveryId, admittedAt })
      .onConflictDoNothing()
      .returning({ id: admittedDeliveries.deliveryId })
      .prepare();
    return ok({
      statements: [index],
      run: () => ({ indexed: index.all().length > 0 }),
    });
  },
);

const readAdmittedDeliveriesImpl = implement(
  readAdmittedDeliveries,
  (db, partition, { source, deliveryIds }) => {
    if (deliveryIds.length > MOST_IDS)
      return refuse(
        readAdmittedDeliveries.name,
        `at most ${MOST_IDS} delivery ids a read`,
      );
    const read = db
      .select({ id: admittedDeliveries.deliveryId })
      .from(admittedDeliveries)
      .where(
        and(
          eq(admittedDeliveries.partition, partition),
          eq(admittedDeliveries.source, source),
          inArray(admittedDeliveries.deliveryId, [...deliveryIds]),
        ),
      )
      .prepare();
    return ok({
      statements: [read],
      run: () =>
        deliveryIds.length === 0 ? [] : read.all().map((row) => row.id),
    });
  },
);

const readRedriveMarkImpl = implement(
  readRedriveMark,
  (db, partition, { source }) => {
    const read = db
      .select({
        reachedAt: redriveMarks.reachedAt,
        holdFrom: redriveMarks.holdFrom,
      })
      .from(redriveMarks)
      .where(
        and(
          eq(redriveMarks.partition, partition),
          eq(redriveMarks.source, source),
        ),
      )
      .prepare();
    return ok({
      statements: [read],
      run: () => ({
        reachedAt: read.all()[0]?.reachedAt ?? null,
        holdFrom: read.all()[0]?.holdFrom ?? null,
      }),
    });
  },
);

const saveRedriveMarkImpl = implement(
  saveRedriveMark,
  (db, partition, { source, reachedAt, holdFrom }) => {
    if (!isTime(reachedAt))
      return refuse(saveRedriveMark.name, "reachedAt is no time");
    const holdUpdate =
      holdFrom === null
        ? sql`null`
        : sql`case when ${redriveMarks.holdFrom} is null then ${holdFrom} else min(${redriveMarks.holdFrom}, ${holdFrom}) end`;
    const movesMark =
      holdFrom === null
        ? lt(redriveMarks.reachedAt, reachedAt)
        : sql`${lt(redriveMarks.reachedAt, reachedAt)} or ${isNull(redriveMarks.holdFrom)} or ${lt(redriveMarks.holdFrom, holdFrom)}`;
    const save = db
      .insert(redriveMarks)
      .values({ partition, source, reachedAt, holdFrom })
      .onConflictDoUpdate({
        target: [redriveMarks.partition, redriveMarks.source],
        set: {
          reachedAt: sql`max(${redriveMarks.reachedAt}, ${reachedAt})`,
          holdFrom: holdUpdate,
        },
        setWhere: movesMark,
      })
      .returning({ reachedAt: redriveMarks.reachedAt })
      .prepare();
    return ok({
      statements: [save],
      run: () => ({ moved: save.all().length > 0 }),
    });
  },
);

/** The webhook intake's implementations. */
export const WEBHOOK_IMPLEMENTATIONS = [
  takeWebhookSlotImpl,
  admitDeliveryImpl,
  admitIssueDeliveryImpl,
  indexAdmittedDeliveryImpl,
  readAdmittedDeliveriesImpl,
  readRedriveMarkImpl,
  saveRedriveMarkImpl,
] as unknown as Implementation<unknown, unknown>[];

/**
 * Whether a body row still owes its apply: not applied, and holding a body,
 * a re-read mark or a departure. One whose body was cleared owes nothing.
 */
const owed = sql`(${webhookBodies.appliedAt} is null and (${webhookBodies.body} is not null or ${webhookBodies.reread} = 1 or ${webhookDeliveries.departure} = 1))`;

const bodyOfDelivery = sql`${webhookBodies.partition} = ${webhookDeliveries.partition} and ${webhookBodies.source} = ${webhookDeliveries.source} and ${webhookBodies.deliveryId} = ${webhookDeliveries.deliveryId}`;

/**
 * The webhook tables a retention rule may trim, the time columns of each,
 * and, for a column that trims only some rows, which: `webhook_bodies` by
 * `received_at` trims only the rows that hold no body and owe nothing.
 */
export const WEBHOOK_TRIMMABLE = {
  webhook_deliveries: {
    table: webhookDeliveries,
    partition: webhookDeliveries.partition,
    columns: { received_at: webhookDeliveries.receivedAt },
    // Applying what is owed needs its delivery's event, and a kept body is
    // read back with it, so the row stays while its body row owes or keeps.
    only: {
      received_at: sql`not exists (select 1 from ${webhookBodies} where ${bodyOfDelivery} and (${owed} or ${webhookBodies.body} is not null))`,
    },
  },
  webhook_bodies: {
    table: webhookBodies,
    partition: webhookBodies.partition,
    columns: {
      applied_at: webhookBodies.appliedAt,
      received_at: webhookBodies.receivedAt,
    },
    only: {
      received_at: sql`${webhookBodies.body} is null and not exists (select 1 from ${webhookDeliveries} where ${bodyOfDelivery} and ${owed})`,
    },
  },
  admitted_deliveries: {
    table: admittedDeliveries,
    partition: admittedDeliveries.partition,
    columns: { admitted_at: admittedDeliveries.admittedAt },
  },
  webhook_rates: {
    table: webhookRates,
    partition: webhookRates.partition,
    columns: { second_at: webhookRates.secondAt },
  },
} as const;
