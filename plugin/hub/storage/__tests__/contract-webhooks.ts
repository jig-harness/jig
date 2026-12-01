/**
 * The storage contract's part for webhook intake: a sample of each of its
 * operations for the query-plan check (`contract.ts` reads
 * `WEBHOOK_SAMPLES` beside its own), and the operations' behaviour, as
 * tests `storageContract` registers on every adapter.
 */
import { describe, expect, test } from "bun:test";
import {
  admitDelivery,
  holdIssue,
  indexAdmittedDelivery,
  purgeIssue,
  readAdmittedDeliveries,
  readHeldIssue,
  takeWebhookSlot,
  trimExpired,
} from "../../core/operations.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { StoragePort } from "../../core/storage.ts";
import { step } from "../../core/storage.ts";
import type { UnitContext } from "../../core/unit.ts";

const P = repositoryPartition("acme/widgets");
const T0 = 1_800_000_000_000;

/** A sample input and the searches its query plan makes (`contract.ts`'s `Sample`). */
export interface WebhookSample {
  readonly partition: string;
  readonly input: unknown;
  readonly searches: readonly string[];
}

const ADMITTED_KEY =
  "admitted_deliveries USING INDEX sqlite_autoindex_admitted_deliveries_1 (partition=? AND source=? AND delivery_id=?)";
const HELD_KEY =
  "held_issues USING INDEX sqlite_autoindex_held_issues_1 (partition=? AND source=? AND issue=?)";

const DELIVERY = {
  source: "github",
  deliveryId: "d-1",
  event: "push",
  receivedAt: T0,
  bodyHash: "hash-1",
  body: '{"a":1}',
  issue: null,
  departure: false,
};

/** One sample per webhook operation; an upsert or insert by its key shows no plan. */
export const WEBHOOK_SAMPLES: Record<string, readonly WebhookSample[]> = {
  takeWebhookSlot: [
    {
      partition: DIRECTORY_PARTITION,
      input: { source: "github", secondAt: T0, cap: 100 },
      searches: [],
    },
  ],
  admitDelivery: [
    {
      partition: P,
      input: DELIVERY,
      // The inserts show no plan; telling a held id from a held body does.
      searches: [
        "webhook_deliveries USING INDEX sqlite_autoindex_webhook_deliveries_1 (partition=? AND source=? AND delivery_id=?)",
      ],
    },
  ],
  indexAdmittedDelivery: [
    {
      partition: DIRECTORY_PARTITION,
      input: { source: "github", deliveryId: "d-1", admittedAt: T0 },
      searches: [],
    },
  ],
  readAdmittedDeliveries: [
    {
      partition: DIRECTORY_PARTITION,
      input: { source: "github", deliveryIds: ["d-1", "d-2"] },
      searches: [ADMITTED_KEY],
    },
  ],
  holdIssue: [
    {
      partition: DIRECTORY_PARTITION,
      input: { source: "linear", issue: "issue-1", at: T0 },
      searches: [],
    },
  ],
  readHeldIssue: [
    {
      partition: DIRECTORY_PARTITION,
      input: { source: "linear", issue: "issue-1" },
      searches: [HELD_KEY],
    },
  ],
  purgeIssue: [
    {
      partition: DIRECTORY_PARTITION,
      input: { source: "linear", issue: "issue-1" },
      searches: [
        "webhook_bodies USING INDEX webhook_bodies_issue (partition=? AND source=? AND issue=?)",
        HELD_KEY,
      ],
    },
  ],
};

/** The trimming samples of the webhook tables, each through its (partition, time) index. */
export const WEBHOOK_TRIM_SAMPLES: readonly WebhookSample[] = [
  ["webhook_deliveries", "received_at", "webhook_deliveries_received"],
  ["webhook_bodies", "applied_at", "webhook_bodies_applied"],
  ["admitted_deliveries", "admitted_at", "admitted_deliveries_admitted"],
  ["held_issues", "last_at", "held_issues_last"],
  ["webhook_rates", "second_at", "webhook_rates_second"],
].map(([table, column, index]) => ({
  partition: P,
  input: { table, column, before: T0, limit: 100 },
  searches: [
    `${table} USING INDEX ${index} (partition=? AND ${column}<?)`,
    `${table} USING INTEGER PRIMARY KEY (rowid=?)`,
  ],
}));

function context(): UnitContext {
  return {
    unit: "test:webhooks",
    signal: new AbortController().signal,
    deadlineAt: T0 + 60_000,
  };
}

function value<T>(
  outcome: { ok: true; value: T } | { ok: false; failure: unknown },
): T {
  if (!outcome.ok)
    throw new Error(`expected a value: ${JSON.stringify(outcome)}`);
  return outcome.value;
}

/** Registers the webhook operations' behaviour against stores `store` opens. */
export function webhookContract(store: () => { storage: StoragePort }): void {
  describe("webhook intake", () => {
    test("a source's slots in one second stop at the cap; the next second starts again", async () => {
      const { storage } = store();
      const take = (secondAt: number) =>
        storage.run(context(), DIRECTORY_PARTITION, takeWebhookSlot, {
          source: "github",
          secondAt,
          cap: 3,
        });
      const taken = [];
      for (let i = 0; i < 4; i++) taken.push(value(await take(T0)).taken);
      expect(taken).toEqual([true, true, true, false]);
      expect(value(await take(T0 + 1000)).taken).toBe(true);
      const other = await storage.run(
        context(),
        DIRECTORY_PARTITION,
        takeWebhookSlot,
        { source: "linear", secondAt: T0, cap: 3 },
      );
      expect(value(other).taken).toBe(true);
    });

    test("a delivery is admitted once by its id, and a body held under another id is not admitted", async () => {
      const { storage } = store();
      const admit = (input: typeof DELIVERY) =>
        storage.run(context(), P, admitDelivery, input);
      expect(value(await admit(DELIVERY))).toEqual({ admission: "admitted" });
      expect(value(await admit({ ...DELIVERY, bodyHash: "other" }))).toEqual({
        admission: "duplicate-id",
      });
      expect(value(await admit({ ...DELIVERY, deliveryId: "d-2" }))).toEqual({
        admission: "replayed-body",
      });
      // Another partition holds its own deliveries.
      const elsewhere = await storage.run(
        context(),
        repositoryPartition("acme/gears"),
        admitDelivery,
        DELIVERY,
      );
      expect(value(elsewhere)).toEqual({ admission: "admitted" });
    });

    test("the directory's index ignores a held id and reads back only the ids it holds", async () => {
      const { storage } = store();
      const index = (deliveryId: string) =>
        storage.run(context(), DIRECTORY_PARTITION, indexAdmittedDelivery, {
          source: "github",
          deliveryId,
          admittedAt: T0,
        });
      expect(value(await index("a")).indexed).toBe(true);
      expect(value(await index("a")).indexed).toBe(false);
      await index("b");
      const read = await storage.run(
        context(),
        DIRECTORY_PARTITION,
        readAdmittedDeliveries,
        { source: "github", deliveryIds: ["a", "c", "b"] },
      );
      expect(value(read).sort()).toEqual(["a", "b"]);
      const none = await storage.run(
        context(),
        DIRECTORY_PARTITION,
        readAdmittedDeliveries,
        { source: "github", deliveryIds: [] },
      );
      expect(value(none)).toEqual([]);
    });

    test("a held issue's purge clears its bodies, keeps others', and forgets the issue", async () => {
      const { storage } = store();
      const linear = (deliveryId: string, issue: string) => ({
        ...DELIVERY,
        source: "linear",
        deliveryId,
        bodyHash: deliveryId,
        issue,
      });
      const admitted = await storage.batch(context(), DIRECTORY_PARTITION, [
        step(admitDelivery, linear("l-1", "issue-1")),
        step(admitDelivery, linear("l-2", "issue-2")),
        step(holdIssue, { source: "linear", issue: "issue-1", at: T0 }),
      ]);
      expect(admitted.ok).toBe(true);
      const held = (issue: string) =>
        storage.run(context(), DIRECTORY_PARTITION, readHeldIssue, {
          source: "linear",
          issue,
        });
      expect(value(await held("issue-1")).held).toBe(true);
      expect(value(await held("issue-2")).held).toBe(false);
      const purged = await storage.run(
        context(),
        DIRECTORY_PARTITION,
        purgeIssue,
        { source: "linear", issue: "issue-1" },
      );
      expect(value(purged)).toEqual({ cleared: 1, released: true });
      expect(value(await held("issue-1")).held).toBe(false);
    });

    test("a body is trimmed only once it was applied, and a delivery id by its arrival", async () => {
      const { storage } = store();
      value(await storage.run(context(), P, admitDelivery, DELIVERY));
      const trim = (table: string, column: string) =>
        storage.run(context(), P, trimExpired, {
          table,
          column,
          before: T0 + 1,
          limit: 10,
        });
      // Never applied: its body stays.
      expect(value(await trim("webhook_bodies", "applied_at")).deleted).toBe(0);
      expect(
        value(await trim("webhook_deliveries", "received_at")).deleted,
      ).toBe(1);
      expect(
        value(await storage.run(context(), P, admitDelivery, DELIVERY)),
      ).toEqual({ admission: "admitted" });
    });
  });
}
