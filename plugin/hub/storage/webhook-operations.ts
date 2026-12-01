/**
 * The one implementation of each webhook intake operation the core names
 * (`plugin/hub/core/webhook-operations.ts`), written as the rest of the
 * storage operations are (`operations.ts`): every statement prepared
 * before the first is sent, each filtering on or writing the partition it
 * was prepared for, and each decision in a statement's condition.
 */
import { failed, ok } from "../../shared/outcome.ts";
import { and, eq, inArray, lt, sql } from "../../shared/vendor/drizzle.mjs";
import {
  admitDelivery,
  holdIssue,
  indexAdmittedDelivery,
  purgeIssue,
  readAdmittedDeliveries,
  readHeldIssue,
  takeWebhookSlot,
} from "../core/webhook-operations.ts";
import type { StorageOperation } from "../core/storage.ts";
import type { Implementation } from "./operations.ts";
import {
  admittedDeliveries,
  heldIssues,
  webhookBodies,
  webhookDeliveries,
  webhookRates,
} from "./schema.ts";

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

const takeWebhookSlotImpl = implement(
  takeWebhookSlot,
  (db, partition, { source, secondAt, cap }) => {
    if (!isTime(secondAt) || !Number.isSafeInteger(cap) || cap < 1)
      return refuse(
        takeWebhookSlot.name,
        "secondAt must be whole milliseconds and cap a whole number above 0",
      );
    const take = db
      .insert(webhookRates)
      .values({ partition, source, secondAt, count: 1 })
      .onConflictDoUpdate({
        target: [
          webhookRates.partition,
          webhookRates.source,
          webhookRates.secondAt,
        ],
        set: { count: sql`${webhookRates.count} + 1` },
        setWhere: lt(webhookRates.count, cap),
      })
      .returning({ count: webhookRates.count })
      .prepare();
    return ok({
      statements: [take],
      run: () => ({ taken: take.all().length > 0 }),
    });
  },
);

const admitDeliveryImpl = implement(admitDelivery, (db, partition, input) => {
  if (!isTime(input.receivedAt))
    return refuse(admitDelivery.name, "receivedAt is no time");
  const key = {
    partition,
    source: input.source,
    deliveryId: input.deliveryId,
  };
  // One statement ignores a held delivery id and a held body hash alike.
  const admit = db
    .insert(webhookDeliveries)
    .values({
      ...key,
      event: input.event,
      receivedAt: input.receivedAt,
      bodyHash: input.bodyHash,
      issue: input.issue,
      departure: input.departure ? 1 : 0,
    })
    .onConflictDoNothing()
    .returning({ id: webhookDeliveries.deliveryId })
    .prepare();
  const keep = db
    .insert(webhookBodies)
    .values({
      ...key,
      body: input.body,
      issue: input.issue,
      receivedAt: input.receivedAt,
    })
    .onConflictDoNothing()
    .prepare();
  const held = db
    .select({ id: webhookDeliveries.deliveryId })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.partition, partition),
        eq(webhookDeliveries.source, input.source),
        eq(webhookDeliveries.deliveryId, input.deliveryId),
      ),
    )
    .prepare();
  return ok({
    statements: [admit, keep, held],
    run: () => {
      if (admit.all().length > 0) {
        keep.run();
        return { admission: "admitted" } as const;
      }
      // Not admitted: the id is held, or else the conflict was the body's.
      return {
        admission:
          held.all().length > 0
            ? ("duplicate-id" as const)
            : ("replayed-body" as const),
      };
    },
  });
});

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

/** The condition that picks `issue`'s held row in `partition`. */
function heldKey(partition: string, source: string, issue: string) {
  return and(
    eq(heldIssues.partition, partition),
    eq(heldIssues.source, source),
    eq(heldIssues.issue, issue),
  );
}

const holdIssueImpl = implement(
  holdIssue,
  (db, partition, { source, issue, at }) => {
    if (!isTime(at)) return refuse(holdIssue.name, "at is no time");
    const hold = db
      .insert(heldIssues)
      .values({ partition, source, issue, lastAt: at })
      .onConflictDoUpdate({
        target: [heldIssues.partition, heldIssues.source, heldIssues.issue],
        set: { lastAt: at },
      })
      .prepare();
    return ok({
      statements: [hold],
      run: () => {
        hold.run();
        return { held: true } as const;
      },
    });
  },
);

const readHeldIssueImpl = implement(
  readHeldIssue,
  (db, partition, { source, issue }) => {
    const read = db
      .select({ issue: heldIssues.issue })
      .from(heldIssues)
      .where(heldKey(partition, source, issue))
      .prepare();
    return ok({
      statements: [read],
      run: () => ({ held: read.all().length > 0 }),
    });
  },
);

const purgeIssueImpl = implement(
  purgeIssue,
  (db, partition, { source, issue }) => {
    const clear = db
      .update(webhookBodies)
      .set({ body: null })
      .where(
        and(
          eq(webhookBodies.partition, partition),
          eq(webhookBodies.source, source),
          eq(webhookBodies.issue, issue),
        ),
      )
      .returning({ id: webhookBodies.deliveryId })
      .prepare();
    const release = db
      .delete(heldIssues)
      .where(heldKey(partition, source, issue))
      .returning({ issue: heldIssues.issue })
      .prepare();
    return ok({
      statements: [clear, release],
      run: () => ({
        cleared: clear.all().length,
        released: release.all().length > 0,
      }),
    });
  },
);

/** The webhook intake's implementations. */
export const WEBHOOK_IMPLEMENTATIONS = [
  takeWebhookSlotImpl,
  admitDeliveryImpl,
  indexAdmittedDeliveryImpl,
  readAdmittedDeliveriesImpl,
  holdIssueImpl,
  readHeldIssueImpl,
  purgeIssueImpl,
] as unknown as Implementation<unknown, unknown>[];

/** The webhook tables a retention rule may trim, and the time column of each. */
export const WEBHOOK_TRIMMABLE = {
  webhook_deliveries: {
    table: webhookDeliveries,
    partition: webhookDeliveries.partition,
    columns: { received_at: webhookDeliveries.receivedAt },
  },
  webhook_bodies: {
    table: webhookBodies,
    partition: webhookBodies.partition,
    columns: { applied_at: webhookBodies.appliedAt },
  },
  admitted_deliveries: {
    table: admittedDeliveries,
    partition: admittedDeliveries.partition,
    columns: { admitted_at: admittedDeliveries.admittedAt },
  },
  held_issues: {
    table: heldIssues,
    partition: heldIssues.partition,
    columns: { last_at: heldIssues.lastAt },
  },
  webhook_rates: {
    table: webhookRates,
    partition: webhookRates.partition,
    columns: { second_at: webhookRates.secondAt },
  },
} as const;
