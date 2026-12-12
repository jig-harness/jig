/**
 * The storage contract's part for webhook intake: a sample of each of its
 * operations for the query-plan check (`contract.ts` reads
 * `WEBHOOK_SAMPLES` beside its own), and the operations' behaviour, as
 * tests `storageContract` registers on every adapter.
 */
import { describe, expect, test } from "bun:test";
import { BUMP_SEARCHES } from "./contract-changes.ts";
import {
  admitDelivery,
  admitIssueDelivery,
  indexAdmittedDelivery,
  readAdmittedDeliveries,
  readRedriveMark,
  saveRedriveMark,
  takeWebhookSlot,
  trimExpired,
} from "../../core/operations.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../../core/partitions.ts";
import type { StorageOperation, StoragePort } from "../../core/storage.ts";
import type { UnitContext } from "../../core/unit.ts";
import {
  issueTarget,
  readWorldTargets,
  takeDueRead,
  writeWorld,
} from "../../core/world-operations.ts";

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
const ISSUE_BODIES =
  "webhook_bodies USING INDEX webhook_bodies_issue (partition=? AND source=? AND issue=?)";
const DELIVERY_KEY =
  "webhook_deliveries USING INDEX sqlite_autoindex_webhook_deliveries_1 (partition=? AND source=? AND delivery_id=?)";
const DELIVERY_KEY_OF_BODY =
  "webhook_bodies USING INDEX sqlite_autoindex_webhook_bodies_1 (partition=? AND source=? AND delivery_id=?)";
/** A read of the rate counts under the alias `row`, through the key's index. */
const rateRead = (row: string) =>
  `${row} USING INDEX sqlite_autoindex_webhook_rates_1 (partition=? AND source=? AND second_at>? AND second_at<?)`;
const BODY_SIZES =
  "webhook_bodies USING INDEX webhook_bodies_pending_size (partition=? AND applied_at=?)";

const DELIVERY = {
  source: "github",
  deliveryId: "d-1",
  event: "push",
  receivedAt: T0,
  bodyHash: "hash-1",
  body: '{"a":1}',
  bodyBudget: 1024,
};

/** A Linear delivery about `issue`, from where `place` says. */
const ISSUE_DELIVERY = (
  deliveryId: string,
  issue: string,
  place: "served" | "elsewhere" | "unnamed",
) => ({
  ...DELIVERY,
  source: "linear",
  deliveryId,
  bodyHash: deliveryId,
  issue,
  place,
});

/** One issue's admissions, writes and held facts. */
function issueCopy(storage: StoragePort) {
  const target = issueTarget("issue-1");
  const run = async <Input, Result>(
    op: StorageOperation<Input, Result>,
    input: Input,
  ): Promise<Result> =>
    value(await storage.run(context(), DIRECTORY_PARTITION, op, input));
  return {
    admit: (deliveryId: string, place: "served" | "elsewhere") =>
      run(admitIssueDelivery, ISSUE_DELIVERY(deliveryId, "issue-1", place)),
    write: (change: {
      version?: number;
      title?: string;
      departed?: boolean;
      placedAt?: number;
      readAt?: number;
    }) => {
      const { version = 0, title, departed, placedAt = 0, readAt } = change;
      return run(writeWorld, {
        writes: [
          {
            target,
            kind: "linear",
            facts:
              title === undefined
                ? []
                : [{ fact: "title", value: title, version }],
            ...(departed === undefined
              ? {}
              : {
                  placement: { departed, scope: "ENG", version: placedAt },
                }),
          },
        ],
        now: T0,
        read: readAt === undefined ? null : { at: readAt, swept: false },
        applied: [],
      });
    },
    held: async () => (await run(readWorldTargets, { targets: [target] }))[0],
    facts: async () =>
      (await run(readWorldTargets, { targets: [target] }))[0]?.facts,
    // Past the delay a mark sets before its read.
    due: () => run(takeDueRead, { now: T0 + 60_000 }),
  };
}

/** The limits of a slot taken: 3 in a second, 5 in a window of 4 seconds. */
const SLOT_LIMITS = { burst: 3, windowSeconds: 4, windowCap: 5 } as const;

/** One sample per webhook operation; an upsert or insert by its key shows no plan. */
export const WEBHOOK_SAMPLES: Record<string, readonly WebhookSample[]> = {
  takeWebhookSlot: [
    {
      partition: DIRECTORY_PARTITION,
      input: { source: "github", secondAt: T0, ...SLOT_LIMITS },
      // This second's window, the later seconds and each of their windows
      // read the key's index; the insert shows no plan.
      searches: [rateRead("held"), rateRead("held"), rateRead("later")],
    },
  ],
  admitDelivery: [
    {
      partition: P,
      input: DELIVERY,
      // The inserts show no plan; telling a held id from a held body,
      // and summing the partition's bodies, do.
      searches: [DELIVERY_KEY, BODY_SIZES],
    },
  ],
  admitIssueDelivery: [
    {
      partition: DIRECTORY_PARTITION,
      input: ISSUE_DELIVERY("l-1", "issue-1", "elsewhere"),
      searches: [
        // Held by a kept body, or by the world view; then the purge.
        ISSUE_BODIES,
        "world_targets USING INDEX sqlite_autoindex_world_targets_1 (partition=? AND target=?)",
        ISSUE_BODIES,
        // The departure erases the copy's fact rows.
        "world_facts USING INDEX sqlite_autoindex_world_facts_1 (partition=? AND target=?)",
        "world_facts USING INDEX sqlite_autoindex_world_facts_1 (partition=? AND target=?)",
        DELIVERY_KEY,
        BODY_SIZES,
        DELIVERY_KEY,
        BODY_SIZES,
        // A departure that cleared held facts bumps the issue's version.
        ...BUMP_SEARCHES,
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
  readRedriveMark: [
    {
      partition: DIRECTORY_PARTITION,
      input: { source: "github" },
      searches: [
        "redrive_marks USING INDEX sqlite_autoindex_redrive_marks_1 (partition=? AND source=?)",
      ],
    },
  ],
  saveRedriveMark: [
    {
      partition: DIRECTORY_PARTITION,
      input: { source: "github", reachedAt: T0, holdFrom: null },
      searches: [],
    },
  ],
};

/**
 * The trimming samples of the webhook tables, each through its (partition,
 * time) index; a delivery's trim also looks its body up.
 */
export const WEBHOOK_TRIM_SAMPLES: readonly WebhookSample[] = [
  ["webhook_deliveries", "received_at", "webhook_deliveries_received"],
  ["webhook_bodies", "applied_at", "webhook_bodies_applied"],
  ["webhook_bodies", "received_at", "webhook_bodies_bodiless"],
  ["admitted_deliveries", "admitted_at", "admitted_deliveries_admitted"],
  ["webhook_rates", "second_at", "webhook_rates_second"],
].map(([table, column, index]) => ({
  partition: P,
  input: { table, column, before: T0, limit: 100 },
  searches: [
    `${table} USING INDEX ${index} (partition=? AND ${column}<?)`,
    `${table} USING INTEGER PRIMARY KEY (rowid=?)`,
    ...(table === "webhook_deliveries" ? [DELIVERY_KEY_OF_BODY] : []),
    ...(column === "received_at" && table === "webhook_bodies"
      ? [DELIVERY_KEY]
      : []),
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
    test("a source's slots in one second stop at the burst cap; the window's cap holds across seconds", async () => {
      const { storage } = store();
      const take = (secondAt: number, source = "github") =>
        storage.run(context(), DIRECTORY_PARTITION, takeWebhookSlot, {
          source,
          secondAt,
          ...SLOT_LIMITS,
        });
      const taken = [];
      for (let i = 0; i < 4; i++) taken.push(value(await take(T0)).taken);
      expect(taken).toEqual([true, true, true, false]);
      // The window holds 3 of its 5; two more fit, in any second.
      expect(value(await take(T0 + 1000)).taken).toBe(true);
      expect(value(await take(T0 + 1000)).taken).toBe(true);
      expect(value(await take(T0 + 2000)).taken).toBe(false);
      // A refused delivery is not counted.
      expect(value(await take(T0 + 3000)).taken).toBe(false);
      // Another source holds its own counts.
      expect(value(await take(T0, "linear")).taken).toBe(true);
    });

    test("seconds outside the window are not counted, and the window ends with the current second", async () => {
      const { storage } = store();
      const take = (secondAt: number) =>
        storage.run(context(), DIRECTORY_PARTITION, takeWebhookSlot, {
          source: "github",
          secondAt,
          ...SLOT_LIMITS,
        });
      for (let i = 0; i < 3; i++) await take(T0);
      for (let i = 0; i < 2; i++) await take(T0 + 1000);
      expect(value(await take(T0 + 2000)).taken).toBe(false);
      // The window of 4 seconds ending at T0 + 4000 starts after T0.
      expect(value(await take(T0 + 4000)).taken).toBe(true);
      // A second whose own window is full is refused.
      expect(value(await take(T0 + 1000)).taken).toBe(false);
    });

    test("a slot taken late holds the cap of every later window that includes its second", async () => {
      const { storage } = store();
      const take = async (secondAt: number) =>
        value(
          await storage.run(context(), DIRECTORY_PARTITION, takeWebhookSlot, {
            source: "github",
            secondAt,
            ...SLOT_LIMITS,
          }),
        ).taken;
      for (let i = 0; i < 3; i++) await take(T0 + 2000);
      for (let i = 0; i < 2; i++) await take(T0 + 3000);
      // The window ending at T0 + 3000 holds 5 of 5, and starts after
      // T0 - 1000: an earlier second inside it takes no more.
      expect(await take(T0)).toBe(false);
      expect(await take(T0 + 1000)).toBe(false);
      // A second that window does not hold still does.
      expect(await take(T0 - 1000)).toBe(true);
    });

    test("a slot with limits that are not whole numbers above 0 is refused", async () => {
      const { storage } = store();
      for (const limits of [
        { ...SLOT_LIMITS, burst: 0 },
        { ...SLOT_LIMITS, windowSeconds: 0 },
        { ...SLOT_LIMITS, windowCap: 1.5 },
        { ...SLOT_LIMITS, windowCap: -1 },
      ]) {
        const refused = await storage.run(
          context(),
          DIRECTORY_PARTITION,
          takeWebhookSlot,
          { source: "github", secondAt: T0, ...limits },
        );
        expect(refused.ok ? null : refused.failure.code).toBe("refused");
      }
    });

    test("a delivery is admitted once by its id, and a body held under another id is not admitted", async () => {
      const { storage } = store();
      const admit = (input: typeof DELIVERY) =>
        storage.run(context(), P, admitDelivery, input);
      const admitted = {
        admission: "admitted",
        reread: false,
        heldBodyBytes: 7,
      } as const;
      expect(value(await admit(DELIVERY))).toEqual(admitted);
      expect(value(await admit({ ...DELIVERY, bodyHash: "other" }))).toEqual({
        admission: "duplicate-id",
        reread: false,
        heldBodyBytes: null,
      });
      expect(value(await admit({ ...DELIVERY, deliveryId: "d-2" }))).toEqual({
        admission: "replayed-body",
        reread: false,
        heldBodyBytes: null,
      });
      // Another partition holds its own deliveries.
      const elsewhere = await storage.run(
        context(),
        repositoryPartition("acme/gears"),
        admitDelivery,
        DELIVERY,
      );
      expect(value(elsewhere)).toEqual(admitted);
    });

    test("a body that would take its partition past the budget is not kept, and is marked for a re-read", async () => {
      const { storage } = store();
      const admit = (deliveryId: string, body: string) =>
        storage.run(context(), P, admitDelivery, {
          ...DELIVERY,
          deliveryId,
          bodyHash: deliveryId,
          body,
          bodyBudget: 10,
        });
      expect(value(await admit("d-1", "123456"))).toEqual({
        admission: "admitted",
        reread: false,
        heldBodyBytes: 6,
      });
      // 6 bytes held, 5 more would make 11.
      expect(value(await admit("d-2", "12345"))).toEqual({
        admission: "admitted",
        reread: true,
        heldBodyBytes: 6,
      });
      expect(value(await admit("d-3", "1234"))).toEqual({
        admission: "admitted",
        reread: false,
        heldBodyBytes: 10,
      });
    });

    test("100 MiB of applied deliveries do not fill the pending body budget", async () => {
      const { storage } = store();
      const budget = 100 * 1024 * 1024;
      const body = "a".repeat(10 * 1024 * 1024);
      const applied = [];
      for (let index = 0; index < 10; index++) {
        const delivery = { source: "github", deliveryId: `applied-${index}` };
        expect(
          value(
            await storage.run(context(), P, admitDelivery, {
              ...DELIVERY,
              ...delivery,
              bodyHash: delivery.deliveryId,
              body,
              bodyBudget: budget,
            }),
          ).reread,
        ).toBe(false);
        applied.push(delivery);
      }
      value(
        await storage.run(context(), P, writeWorld, {
          writes: [],
          now: T0,
          read: null,
          applied,
        }),
      );
      expect(
        value(
          await storage.run(context(), P, admitDelivery, {
            ...DELIVERY,
            bodyBudget: budget,
          }),
        ),
      ).toEqual({ admission: "admitted", reread: false, heldBodyBytes: 7 });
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

    test("an issue delivery is filtered unless served or held, and a held issue's move out clears its bodies", async () => {
      const { storage } = store();
      const admit = (
        deliveryId: string,
        issue: string,
        place: "served" | "elsewhere" | "unnamed",
      ) =>
        storage
          .run(
            context(),
            DIRECTORY_PARTITION,
            admitIssueDelivery,
            ISSUE_DELIVERY(deliveryId, issue, place),
          )
          .then(value);
      expect(await admit("l-0", "issue-1", "unnamed")).toEqual({
        admission: "filtered",
      });
      expect(await admit("l-1", "issue-1", "served")).toEqual({
        admission: "admitted",
        reread: false,
        departure: false,
      });
      expect(await admit("l-2", "issue-2", "served")).toMatchObject({
        admission: "admitted",
      });
      expect(await admit("l-3", "issue-1", "unnamed")).toEqual({
        admission: "admitted",
        reread: false,
        departure: false,
      });
      expect(await admit("l-4", "issue-1", "elsewhere")).toEqual({
        admission: "admitted",
        reread: false,
        departure: true,
      });
      // Its bodies are cleared, issue-2's kept; and it is no longer held.
      expect(await admit("l-5", "issue-1", "elsewhere")).toEqual({
        admission: "filtered",
      });
      expect(await admit("l-6", "issue-2", "elsewhere")).toMatchObject({
        departure: true,
      });
      expect(await admit("l-7", "issue-2", "unnamed")).toEqual({
        admission: "filtered",
      });
    });

    test("an issue the world view holds is held with no body, until it departs", async () => {
      const { storage } = store();
      const admit = (
        deliveryId: string,
        issue: string,
        place: "elsewhere" | "unnamed",
      ) =>
        storage
          .run(
            context(),
            DIRECTORY_PARTITION,
            admitIssueDelivery,
            ISSUE_DELIVERY(deliveryId, issue, place),
          )
          .then(value);
      const copy = async (issue: string, departed: boolean) =>
        value(
          await storage.run(context(), DIRECTORY_PARTITION, writeWorld, {
            writes: [
              {
                target: issueTarget(issue),
                kind: "linear",
                facts: [],
                placement: { departed, scope: "ENG", version: 1 },
              },
            ],
            now: T0,
            read: null,
            applied: [],
          }),
        );
      await copy("issue-1", false);
      await copy("issue-2", false);
      await copy("issue-3", true);
      expect(await admit("w-1", "issue-1", "unnamed")).toMatchObject({
        admission: "admitted",
      });
      expect(await admit("w-2", "issue-2", "elsewhere")).toMatchObject({
        departure: true,
      });
      // Its departure is still to apply: the copy no longer holds it.
      expect(await admit("w-3", "issue-2", "unnamed")).toEqual({
        admission: "filtered",
      });
      expect(await admit("w-4", "issue-3", "elsewhere")).toEqual({
        admission: "filtered",
      });
    });

    test("an admitted departure clears the copied facts at once, and nothing older brings them back", async () => {
      const { storage } = store();
      const target = issueTarget("issue-1");
      const write = async (version: number, title: string) =>
        value(
          await storage.run(context(), DIRECTORY_PARTITION, writeWorld, {
            writes: [
              {
                target,
                kind: "linear",
                facts: [{ fact: "title", value: title, version }],
              },
            ],
            now: T0,
            read: null,
            applied: [],
          }),
        );
      const facts = async () =>
        value(
          await storage.run(context(), DIRECTORY_PARTITION, readWorldTargets, {
            targets: [target],
          }),
        )[0]?.facts;
      await write(T0 - 10, "copied");
      value(
        await storage.run(
          context(),
          DIRECTORY_PARTITION,
          admitIssueDelivery,
          ISSUE_DELIVERY("w-1", "issue-1", "elsewhere"),
        ),
      );
      expect(await facts()).toEqual({});
      await write(T0 - 5, "older than the departure");
      expect(await facts()).toEqual({});
    });

    test("an admitted departure takes no content until a newer placement returns the issue", async () => {
      const { admit, write, facts } = issueCopy(store().storage);
      await write({ departed: false, placedAt: T0 - 20 });
      await admit("w-1", "elsewhere");
      // Later than the departure, but nothing says the issue is back.
      await write({ version: T0 + 1, title: "after the departure" });
      await write({
        version: T0 + 1,
        title: "read since",
        readAt: T0 + 2,
      });
      expect(await facts()).toEqual({});
      await write({ departed: false, placedAt: T0 + 2 });
      await write({ version: T0 - 5, title: "older than the departure" });
      expect(await facts()).toEqual({});
      await write({ version: T0 + 3, title: "back" });
      expect((await facts())?.title?.value).toBe("back");
    });

    test("a departure of an issue held only by a body keeps later-written older facts out", async () => {
      const { admit, write, facts } = issueCopy(store().storage);
      await admit("w-1", "served");
      await admit("w-2", "elsewhere");
      await write({ version: T0 - 5, title: "older than the departure" });
      await write({ version: T0 + 1, title: "after the departure" });
      expect(await facts()).toEqual({});
      await write({ departed: false, placedAt: T0 + 1 });
      await write({ version: T0 - 5, title: "older than the departure" });
      expect(await facts()).toEqual({});
      await write({ version: T0 + 1, title: "back" });
      expect((await facts())?.title?.value).toBe("back");
    });

    test("a placement older than an admitted departure does not return the issue", async () => {
      const { admit, write, facts, held, due } = issueCopy(store().storage);
      await write({ departed: false, placedAt: T0 - 20 });
      await admit("w-1", "elsewhere");
      // Newer than the held placement, older than the departure.
      expect(await write({ departed: false, placedAt: T0 - 10 })).toMatchObject(
        { conflicts: [issueTarget("issue-1")] },
      );
      await write({ version: T0 + 1, title: "after the departure" });
      expect(await held()).toMatchObject({ departed: true, facts: {} });
      // Only a read can say where the issue is now.
      expect(await due()).toMatchObject({ target: issueTarget("issue-1") });
      // One begun before the departure cannot.
      await write({ departed: false, placedAt: T0 - 10, readAt: T0 - 1 });
      expect(await held()).toMatchObject({ departed: true });
      await write({
        departed: false,
        placedAt: T0 - 10,
        version: T0 - 10,
        title: "read since",
        readAt: T0 + 1,
      });
      expect(await held()).toMatchObject({ departed: false });
      expect((await facts())?.title?.value).toBe("read since");
    });

    test("an issue a read brought back is held before its departure is applied", async () => {
      const { admit, write, facts, held } = issueCopy(store().storage);
      await write({ departed: false, placedAt: T0 - 20 });
      await admit("w-1", "elsewhere");
      // A read begun after the departure finds the issue in a served queue.
      await write({
        departed: false,
        placedAt: T0 + 5,
        version: T0 + 5,
        title: "back",
        readAt: T0 + 1,
      });
      expect(await held()).toMatchObject({ departed: false });
      expect(await admit("w-2", "elsewhere")).toMatchObject({
        admission: "admitted",
        departure: true,
      });
      expect(await facts()).toEqual({});
    });

    test("a read begun before the newest version a departure erased is read again, and a later one returns the issue", async () => {
      const { admit, write, facts, held, due } = issueCopy(store().storage);
      // The source's clock runs ahead of the hub's.
      await write({
        departed: false,
        placedAt: T0 - 20,
        version: T0 + 100,
        title: "ahead",
      });
      await admit("w-1", "elsewhere");
      const back = (readAt: number) =>
        write({
          departed: false,
          placedAt: T0 + 120,
          version: T0 + 120,
          title: "back",
          readAt,
        });
      expect(await back(T0 + 50)).toMatchObject({
        conflicts: [issueTarget("issue-1")],
      });
      expect(await held()).toMatchObject({ departed: true, facts: {} });
      expect(await due()).toMatchObject({ target: issueTarget("issue-1") });
      await back(T0 + 150);
      expect(await held()).toMatchObject({ departed: false });
      expect((await facts())?.title?.value).toBe("back");
    });

    test("applying a departure keeps the time its admission set", async () => {
      const { admit, write, facts } = issueCopy(store().storage);
      await write({ version: T0 - 10, title: "copied" });
      await admit("w-1", "elsewhere");
      await write({ departed: true, placedAt: T0 - 20 });
      await write({ departed: false, placedAt: T0 - 15 });
      await write({ version: T0 - 5, title: "older than the departure" });
      expect(await facts()).toEqual({});
    });

    test("the redrive mark moves only forward", async () => {
      const { storage } = store();
      const read = () =>
        storage
          .run(context(), DIRECTORY_PARTITION, readRedriveMark, {
            source: "github",
          })
          .then(value);
      const save = (reachedAt: number) =>
        storage
          .run(context(), DIRECTORY_PARTITION, saveRedriveMark, {
            source: "github",
            reachedAt,
            holdFrom: null,
          })
          .then(value);
      expect(await read()).toEqual({ reachedAt: null, holdFrom: null });
      expect(await save(T0)).toEqual({ moved: true });
      expect(await save(T0 - 1)).toEqual({ moved: false });
      expect(await read()).toEqual({ reachedAt: T0, holdFrom: null });
      expect(await save(T0 + 1)).toEqual({ moved: true });
      expect(await read()).toEqual({ reachedAt: T0 + 1, holdFrom: null });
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
      // Never applied: its body stays, and its delivery's row with it.
      expect(value(await trim("webhook_bodies", "applied_at")).deleted).toBe(0);
      expect(
        value(await trim("webhook_deliveries", "received_at")).deleted,
      ).toBe(0);
      value(
        await storage.run(context(), P, writeWorld, {
          writes: [],
          now: T0,
          read: null,
          applied: [DELIVERY],
        }),
      );
      expect(value(await trim("webhook_bodies", "applied_at")).deleted).toBe(1);
      expect(
        value(await trim("webhook_deliveries", "received_at")).deleted,
      ).toBe(1);
      expect(
        value(await storage.run(context(), P, admitDelivery, DELIVERY)),
      ).toEqual({ admission: "admitted", reread: false, heldBodyBytes: 7 });
    });

    test("a delivery applied after its row's seven days has its body cleared, and its rows trimmed", async () => {
      const { storage } = store();
      value(await storage.run(context(), P, admitDelivery, DELIVERY));
      const appliedAt = T0 + 8 * 24 * 60 * 60 * 1000;
      value(
        await storage.run(context(), P, writeWorld, {
          writes: [],
          now: appliedAt,
          read: null,
          applied: [DELIVERY],
        }),
      );
      const trim = (table: string, column: string, before: number) =>
        storage
          .run(context(), P, trimExpired, { table, column, before, limit: 10 })
          .then(value);
      // The applied delivery is still recognized by its row.
      expect(
        value(await storage.run(context(), P, admitDelivery, DELIVERY)),
      ).toEqual({
        admission: "duplicate-id",
        reread: false,
        heldBodyBytes: null,
      });
      // The applied body is gone, so nothing keeps the row past its seven days.
      expect(
        await trim("webhook_deliveries", "received_at", appliedAt - 1),
      ).toEqual({ deleted: 1 });
      // The bodiless row ages out a day after it was applied.
      expect(await trim("webhook_bodies", "applied_at", appliedAt + 1)).toEqual(
        { deleted: 1 },
      );
    });

    test("a row that holds no body is trimmed by its arrival once nothing is owed", async () => {
      const { storage } = store();
      value(await storage.run(context(), P, admitDelivery, DELIVERY));
      // Over the budget: admitted by id, its row holding no body.
      expect(
        value(
          await storage.run(context(), P, admitDelivery, {
            ...DELIVERY,
            deliveryId: "d-2",
            bodyHash: "hash-2",
            bodyBudget: 0,
          }),
        ),
      ).toEqual({ admission: "admitted", reread: true, heldBodyBytes: 7 });
      const trim = () =>
        storage
          .run(context(), P, trimExpired, {
            table: "webhook_bodies",
            column: "received_at",
            before: T0 + 1,
            limit: 10,
          })
          .then(value);
      // The re-read marker is owed until it is applied.
      expect(await trim()).toEqual({ deleted: 0 });
      value(
        await storage.run(context(), P, writeWorld, {
          writes: [],
          now: T0,
          read: null,
          applied: [{ ...DELIVERY, deliveryId: "d-2" }],
        }),
      );
      expect(await trim()).toEqual({ deleted: 1 });
      expect(await trim()).toEqual({ deleted: 0 });
    });
  });
}
