/**
 * The storage contract's part for the world view: a sample of each of its
 * operations for the query-plan check (`contract.ts` reads `WORLD_SAMPLES`
 * beside its own), and the operations' behaviour, as tests
 * `storageContract` registers on every adapter.
 */
import { describe, expect, test } from "bun:test";
import { BUMP_SEARCHES } from "./contract-changes.ts";
import { writeReport } from "../../core/host-operations.ts";
import { trimExpired } from "../../core/operations.ts";
import { hostPartition, repositoryPartition } from "../../core/partitions.ts";
import type { StorageOperation, StoragePort } from "../../core/storage.ts";
import type { UnitContext } from "../../core/unit.ts";
import { admitDelivery } from "../../core/webhook-operations.ts";
import {
  completeDueRead,
  noteDriveReports,
  readDriveReports,
  readUnapplied,
  readWorldTargets,
  removeUnswept,
  takeDueRead,
  type TargetWrite,
  takeWorldRate,
  writeWorld,
} from "../../core/world-operations.ts";

const P = repositoryPartition("acme/widgets");
const T0 = 1_800_000_000_000;
const MINUTE = 60_000;

/** A sample input and the searches its query plan makes (`contract.ts`'s `Sample`). */
interface WorldSample {
  readonly partition: string;
  readonly input: unknown;
  readonly searches: readonly string[];
}

const TARGET_KEY =
  "world_targets USING INDEX sqlite_autoindex_world_targets_1 (partition=? AND target=?)";
const FACTS_KEY =
  "world_facts USING INDEX sqlite_autoindex_world_facts_1 (partition=? AND target=?)";
const FACT_KEY =
  "world_facts USING INDEX sqlite_autoindex_world_facts_1 (partition=? AND target=? AND fact=?)";
const SCOPE_KEY =
  "world_targets USING INDEX world_targets_scope (partition=? AND kind=? AND scope=?)";
const times = (count: number, search: string) =>
  Array.from({ length: count }, () => search);
const sample = (input: unknown, searches: readonly string[]) => [
  { partition: P, input, searches },
];

/** One sample per world operation; an upsert or insert by its key shows no plan. */
export const WORLD_SAMPLES: Record<string, readonly WorldSample[]> = {
  writeWorld: sample(
    {
      writes: [
        {
          target: "pull:1",
          kind: "pull",
          facts: [{ fact: "state", value: "open", version: 1 }],
          replaces: ["check:"],
          open: { value: true, version: 1 },
          driveLabel: { value: true, version: 1 },
          placement: { departed: false, scope: "ENG", version: 1 },
          mark: true,
        },
      ],
      now: T0,
      read: { at: T0, swept: true },
      applied: [{ source: "github", deliveryId: "d" }],
    },
    [
      // The team before the write, three flags, the placement read, three
      // stamps, the mark and the placement a departure's listing row takes.
      ...times(10, TARGET_KEY),
      // The time a departure bounds the placement's return by.
      "world_facts USING INDEX sqlite_autoindex_world_facts_1 (partition=? AND target=? AND fact=?)",
      // The newest erased, the purge, the held facts and the replacement's
      // delete.
      FACTS_KEY,
      FACTS_KEY,
      FACTS_KEY,
      "world_facts USING INDEX sqlite_autoindex_world_facts_1 (partition=? AND target=?)",
      "webhook_bodies USING INDEX sqlite_autoindex_webhook_bodies_1 (partition=? AND source=? AND delivery_id=?)",
      "webhook_bodies USING INDEX webhook_bodies_pending_size (partition=? AND applied_at=?)",
      ...BUMP_SEARCHES,
    ],
  ),
  readUnapplied: sample({ limit: 10 }, [
    "webhook_bodies USING INDEX webhook_bodies_pending_size (partition=? AND applied_at=?)",
    "webhook_deliveries USING INDEX sqlite_autoindex_webhook_deliveries_1 (partition=? AND source=? AND delivery_id=?)",
  ]),
  markByHead: sample({ head: "abc", now: T0 }, [
    TARGET_KEY,
    "world_facts USING INDEX world_facts_by_head (partition=? AND value=?)",
  ]),
  pullsByHead: sample({ head: "abc" }, [
    "world_facts USING INDEX world_facts_by_head (partition=? AND value=?)",
  ]),
  takeDueRead: sample({ now: T0 }, [
    TARGET_KEY,
    "world_targets USING INDEX world_targets_due (partition=? AND read_due_at<?)",
  ]),
  completeDueRead: sample({ target: "pull:1", recoverAt: T0 }, [TARGET_KEY]),
  listTargets: sample(
    { kind: "pull", after: "", limit: 10, openOnly: true, activeSince: T0 },
    [
      "world_targets USING INDEX sqlite_autoindex_world_targets_1 (partition=? AND target>?)",
      // The ledger mark that keeps a target active below the freshness bound.
      "world_facts USING INDEX sqlite_autoindex_world_facts_1 (partition=? AND target=? AND fact=?)",
    ],
  ),
  noteDriveReports: sample({ targets: ["pull:1"], at: T0 }, []),
  clearDriveReports: sample({ before: T0 }, [
    "world_targets USING INDEX world_targets_scope (partition=?)",
  ]),
  readDriveReports: [null, { at: T0, row: 1 }].map((after) => ({
    partition: P,
    input: { since: T0, after, limit: 10 },
    searches: [
      "hub_reports USING INDEX hub_reports_kind_time (partition=? AND kind=? AND reported_at>?)",
      "hub_report_checkpoints EXISTS USING INDEX sqlite_autoindex_hub_report_checkpoints_1 (partition=? AND incarnation=?)",
    ],
  })),
  removeUnswept: sample({ scope: "ENG", before: T0, now: T0 }, [
    ...BUMP_SEARCHES,
    ...times(2, FACTS_KEY),
    ...times(
      3,
      "world_targets USING INDEX world_targets_scope (partition=? AND kind=? AND scope=?)",
    ),
  ]),
  readWorldTargets: [
    ...sample({ targets: ["pull:1"] }, [TARGET_KEY, FACTS_KEY]),
    // A `repo` read also checks every open pull in the partition, in
    // `openVersion` order, for one its listing omits.
    ...sample({ targets: ["repo"] }, [
      TARGET_KEY,
      FACTS_KEY,
      "world_targets USING INDEX world_targets_open_pulls (partition=? AND kind=? AND open_version>?)",
    ]),
  ],
  takeWorldRate: sample({ key: "host", windowAt: T0, cap: 30 }, []),
  clearUnseenRows: sample({ scope: "ENG", before: T0, now: T0 }, [
    ...BUMP_SEARCHES,
    `world_facts EXISTS ${FACT_KEY.slice("world_facts ".length)}`,
    ...times(6, FACT_KEY),
    ...times(2, SCOPE_KEY),
  ]),
  markRowDependents: sample(
    {
      embedded: ["ENG-1"],
      issues: ["ENG-2"],
      except: "linear:x",
      now: T0,
      limit: 100,
    },
    // Counted by team first, then marked: twice, every fact of the
    // directory, since a row names an issue only in its value.
    [
      ...times(2, TARGET_KEY),
      ...times(
        2,
        "world_facts USING INDEX sqlite_autoindex_world_facts_1 (partition=?)",
      ),
    ],
  ),
  readQueueRows: sample(
    { scope: "ENG", assignees: ["u1"], states: ["Todo"], limit: 250 },
    [
      ...times(3, FACT_KEY),
      ...times(2, SCOPE_KEY),
      "world_targets USING INDEX world_targets_due (partition=? AND read_due_at>?)",
    ],
  ),
  // The Linear issues of the directory, each one's key read from its facts.
  readEmbeddedIssues: sample({ keys: ["ENG-1"] }, [
    ...times(3, FACT_KEY),
    "world_targets USING INDEX world_targets_scope (partition=? AND kind=?)",
  ]),
};

/** The plans of a trim of the windowed counts and of closed work. */
export const WORLD_TRIM_SAMPLES: readonly WorldSample[] = [
  ...sample(
    { table: "world_rates", column: "window_at", before: T0, limit: 100 },
    [
      "world_rates USING INDEX world_rates_window (partition=? AND window_at<?)",
      "world_rates USING INTEGER PRIMARY KEY (rowid=?)",
    ],
  ),
  ...sample(
    { table: "world_targets", column: "closed_at", before: T0, limit: 100 },
    [
      FACTS_KEY,
      TARGET_KEY,
      // The expired targets, once for the facts and once for the targets.
      ...times(
        2,
        "world_targets USING INDEX world_targets_closed (partition=? AND closed_at<?)",
      ),
    ],
  ),
];

/** Registers the world view's behaviour tests against stores `store` gives. */
export function worldContract(
  store: () => { readonly storage: StoragePort },
): void {
  const context = (): UnitContext => ({
    unit: "test:world",
    signal: new AbortController().signal,
    deadlineAt: T0 + MINUTE,
  });
  const opened = () => {
    const { storage } = store();
    const run = async <I, R>(
      op: StorageOperation<I, R>,
      input: I,
      partition = P,
    ): Promise<R> => {
      const outcome = await storage.run(context(), partition, op, input);
      if (!outcome.ok) throw new Error(JSON.stringify(outcome.failure));
      return outcome.value;
    };
    const write = (
      target: Omit<TargetWrite, "target" | "kind" | "facts"> &
        Partial<TargetWrite>,
      { now = T0, readAt }: { now?: number; readAt?: number } = {},
    ) =>
      run(writeWorld, {
        writes: [{ target: "pull:1", kind: "pull", facts: [], ...target }],
        now,
        read: readAt === undefined ? null : { at: readAt, swept: false },
        applied: [],
      });
    const held = async () =>
      (await run(readWorldTargets, { targets: ["pull:1"] }))[0];
    return { storage, run, write, held };
  };
  const fact = (name: string, value: string, version: number) => ({
    fact: name,
    value,
    version,
  });

  describe("the world view", () => {
    test("a delivery writes a newer version, moved or not, and no older one", async () => {
      const { write, held } = opened();
      await write({ facts: [fact("state", "a", 1)] });
      expect(await write({ facts: [fact("state", "a", 3)] })).toEqual({
        changed: [],
        conflicts: [],
        bumped: 0,
      });
      await write({ facts: [fact("state", "b", 2)] });
      expect((await held())?.facts.state).toMatchObject({
        value: "a",
        version: 3,
        confirmedAt: null,
      });
    });

    test("a write of facts alone, or of a mark alone, is accepted", async () => {
      const { write, run } = opened();
      await write({ facts: [fact("state", "a", 1)] });
      await write({ mark: true });
      expect(await run(takeDueRead, { now: T0 + 10_000 })).toEqual({
        target: "pull:1",
        kind: "pull",
      });
    });

    test("a flag moves only by a version newer than its own", async () => {
      const { write, held } = opened();
      await write({ open: { value: false, version: 5 } });
      await write({ open: { value: true, version: 4 } });
      await write({ open: { value: true, version: 4 } }, { readAt: T0 });
      expect((await held())?.open).toBe(false);
      await write({ open: { value: true, version: 6 } });
      expect((await held())?.open).toBe(true);
    });

    test("a delivery of a flag or placement at its held version with another value marks its target", async () => {
      const { write, held, run } = opened();
      await write({ open: { value: false, version: 5 } });
      expect(await write({ open: { value: true, version: 5 } })).toEqual({
        changed: [],
        conflicts: ["pull:1"],
        bumped: 0,
      });
      const issue = { target: "linear:1", kind: "linear" as const };
      const placed = (departed: boolean) => ({
        ...issue,
        placement: { departed, scope: "ENG", version: 5 },
      });
      await write(placed(false));
      expect(await write(placed(true))).toEqual({
        changed: [],
        conflicts: ["linear:1"],
        bumped: 0,
      });
      expect((await held())?.open).toBe(false);
      expect(await run(takeDueRead, { now: T0 + 20_000 })).not.toBeNull();
    });

    test("a read older than a held flag or placement that says otherwise confirms nothing", async () => {
      const { write, run } = opened();
      const issue = { target: "linear:1", kind: "linear" as const };
      await write({ driveLabel: { value: true, version: 5 } });
      await write({
        ...issue,
        placement: { departed: false, scope: "ENG", version: 5 },
      });
      await write(
        { driveLabel: { value: false, version: 4 } },
        { now: T0 + 5, readAt: T0 + 5 },
      );
      await write(
        {
          ...issue,
          placement: { departed: true, scope: null, version: 4 },
        },
        { now: T0 + 5, readAt: T0 + 5 },
      );
      expect(
        (await run(readWorldTargets, { targets: ["pull:1", "linear:1"] })).map(
          (target) => [target.target, target.confirmedAt, target.departed],
        ),
      ).toEqual([
        ["pull:1", null, false],
        ["linear:1", null, false],
      ]);
      const due = [
        await run(takeDueRead, { now: T0 + 20_000 }),
        await run(takeDueRead, { now: T0 + 20_000 }),
      ];
      expect(due.map((read) => read?.target).sort()).toEqual([
        "linear:1",
        "pull:1",
      ]);
    });

    test("an older read confirms neither the newer fact nor its target", async () => {
      const { write, held, run } = opened();
      await write({ facts: [fact("state", "new", 3)] });
      await write(
        { facts: [fact("state", "old", 2), fact("head", "h", 2)] },
        { now: T0 + 5, readAt: T0 + 5 },
      );
      const target = await held();
      expect(target?.confirmedAt).toBeNull();
      expect(target?.facts.state).toMatchObject({
        value: "new",
        confirmedAt: null,
      });
      expect(target?.facts.head?.confirmedAt).toBe(T0 + 5);
      expect(await run(takeDueRead, { now: T0 + 20_000 })).not.toBeNull();
    });

    test("a read drops what it no longer lists, but not what arrived after it began", async () => {
      const { write, held } = opened();
      await write({ facts: [fact("check:old", "ok", 1)] });
      await write({ facts: [fact("check:new", "ok", 3)] }, { now: T0 + 20 });
      await write(
        { facts: [fact("check:kept", "ok", 2)], replaces: ["check:"] },
        { now: T0 + 30, readAt: T0 + 10 },
      );
      expect(Object.keys((await held())?.facts ?? {}).sort()).toEqual([
        "check:kept",
        "check:new",
      ]);
    });

    test("a delayed delivery cannot bring back a fact a read dropped", async () => {
      const { write, held, run } = opened();
      await write({ facts: [fact("check:a", "ok", 1)] });
      await write(
        { facts: [], replaces: ["check:"] },
        { now: T0 + 30, readAt: T0 + 10 },
      );
      await write({ facts: [fact("check:a", "ok", 1)] });
      expect((await held())?.facts).toEqual({});
      expect(await run(takeDueRead, { now: T0 + 20_000 })).toBeNull();
      // Newer than the dropped version, but not than the read: only a read can say.
      expect(await write({ facts: [fact("check:a", "no", 2)] })).toEqual({
        changed: [],
        conflicts: ["pull:1"],
        bumped: 0,
      });
      await write({ facts: [fact("check:a", "again", T0 + 40)] });
      expect((await held())?.facts["check:a"]?.value).toBe("again");
    });

    test("a later read brings back a dropped fact, and an earlier one does not", async () => {
      const { write, held } = opened();
      await write({ facts: [fact("check:a", "ok", 1)] });
      await write(
        { facts: [], replaces: ["check:"] },
        { now: T0 + 30, readAt: T0 + 10 },
      );
      const listed = { facts: [fact("check:a", "ok", 1)] };
      await write(listed, { now: T0 + 40, readAt: T0 + 5 });
      expect((await held())?.facts).toEqual({});
      await write(listed, { now: T0 + 60, readAt: T0 + 50 });
      expect((await held())?.facts["check:a"]?.value).toBe("ok");
    });

    test("a read that missed a newer fact does not confirm its target", async () => {
      const { write, held, run } = opened();
      await write({ facts: [fact("check:new", "ok", 3)] }, { now: T0 + 20 });
      await write(
        { facts: [], replaces: ["check:"] },
        { now: T0 + 30, readAt: T0 + 10 },
      );
      expect((await held())?.confirmedAt).toBeNull();
      expect(await run(takeDueRead, { now: T0 + 20_000 })).not.toBeNull();
    });

    test("a sweep keeps an issue written or placed since it began", async () => {
      const { write, run } = opened();
      const issue = (target: string, scope: string, version: number) => ({
        target,
        kind: "linear" as const,
        placement: { departed: false, scope, version },
      });
      await write(issue("linear:gone", "ENG", 1));
      await write(issue("linear:moved", "OPS", 1));
      await write(issue("linear:moved", "ENG", 2), { now: T0 + 20 });
      await write(issue("linear:new", "ENG", 1), { now: T0 + 20 });
      expect(
        await run(removeUnswept, {
          scope: "ENG",
          before: T0 + 10,
          now: T0 + 1_000,
        }),
      ).toEqual({ removed: ["linear:gone"], bumped: 1 });
    });

    test("a sweep departure fences earlier in-queue deliveries", async () => {
      const { write, run } = opened();
      const target = "linear:gone";
      const held = async () =>
        (await run(readWorldTargets, { targets: [target] }))[0];
      const issue = (version: number, title: string) => ({
        target,
        kind: "linear" as const,
        placement: { departed: false, scope: "ENG", version },
        facts: [fact("title", title, version)],
      });
      await write(issue(T0, "Original"));
      await run(removeUnswept, {
        scope: "ENG",
        before: T0 + 100,
        now: T0 + 1_000,
      });
      await write(issue(T0 + 50, "Delayed"), { now: T0 + 200 });
      expect(await held()).toMatchObject({ departed: true, facts: {} });

      await write(issue(T0 + 50, "Current"), {
        now: T0 + 320,
        readAt: T0 + 300,
      });
      expect(await held()).toMatchObject({
        departed: false,
        facts: { title: { value: "Current" } },
      });
    });

    test("each later read that still omits a dropped fact holds it gone", async () => {
      const { write, held } = opened();
      await write({ facts: [fact("check:a", "ok", 1)] });
      const omitted = { facts: [], replaces: ["check:"] };
      await write(omitted, { now: T0 + 110, readAt: T0 + 100 });
      await write(omitted, { now: T0 + 210, readAt: T0 + 200 });
      expect(
        await write({ facts: [fact("check:a", "late", T0 + 150)] }),
      ).toEqual({ changed: [], conflicts: ["pull:1"], bumped: 0 });
      expect((await held())?.facts).toEqual({});
    });

    test("a fact first seen after a read omitted it is judged against that read", async () => {
      const { write, held } = opened();
      await write(
        { facts: [], replaces: ["check:"] },
        { now: T0 + 30, readAt: T0 + 10 },
      );
      expect(await write({ facts: [fact("check:a", "late", 2)] })).toEqual({
        changed: [],
        conflicts: ["pull:1"],
        bumped: 0,
      });
      await write(
        { facts: [fact("check:a", "older", 2)] },
        { now: T0 + 40, readAt: T0 + 5 },
      );
      expect((await held())?.facts).toEqual({});
      await write({ facts: [fact("check:a", "new", T0 + 20)] });
      expect((await held())?.facts["check:a"]?.value).toBe("new");
    });

    test("a read that brings a dropped fact back keeps its newest version", async () => {
      const { write, held } = opened();
      await write({ facts: [fact("check:a", "ok", 100)] });
      await write(
        { facts: [], replaces: ["check:"] },
        { now: T0 + 30, readAt: T0 + 10 },
      );
      const listed = { facts: [fact("check:a", "back", 50)] };
      await write(listed, { now: T0 + 50, readAt: T0 + 40 });
      await write({ facts: [fact("check:a", "between", 75)] });
      expect((await held())?.facts["check:a"]).toMatchObject({
        value: "back",
        version: 100,
      });
      // The same value read again confirms it, whatever its version says.
      await write(listed, { now: T0 + 70, readAt: T0 + 60 });
      expect((await held())?.confirmedAt).toBe(T0 + 60);
    });

    test("a sweep keeps an issue any accepted write reached since it began", async () => {
      const { write, run } = opened();
      const issue = (target: string) => ({
        target,
        kind: "linear" as const,
        placement: { departed: false, scope: "ENG", version: 1 },
        facts: [fact("title", "t", 1)],
      });
      for (const name of ["gone", "version", "flag", "marked"])
        await write(issue(`linear:${name}`));
      const later = { now: T0 + 20 };
      const only = (name: string) => ({
        target: `linear:${name}`,
        kind: "linear" as const,
      });
      await write(
        { ...only("version"), facts: [fact("title", "t", 2)] },
        later,
      );
      await write(
        { ...only("flag"), open: { value: true, version: 2 } },
        later,
      );
      await write({ ...only("marked"), mark: true }, later);
      expect(
        await run(removeUnswept, {
          scope: "ENG",
          before: T0 + 10,
          now: T0 + 1_000,
        }),
      ).toEqual({ removed: ["linear:gone"], bumped: 1 });
    });

    test("a delivery older than a departure stays out after the issue returns", async () => {
      const { write, held } = opened();
      const placed = (departed: boolean, version: number) => ({
        departed,
        scope: "ENG",
        version,
      });
      await write({ placement: placed(true, 3) });
      await write({ placement: placed(false, 4) });
      await write({ facts: [fact("title", "erased", 2)] });
      expect((await held())?.facts).toEqual({});
    });

    test("closed work is trimmed from its closing, and reopened work is not", async () => {
      const { write, held, run } = opened();
      const trim = (before: number) =>
        run(trimExpired, {
          table: "world_targets",
          column: "closed_at",
          before,
          limit: 10,
        });
      await write({
        facts: [fact("state", "closed", 1)],
        open: { value: false, version: T0 },
      });
      await write({ open: { value: false, version: T0 + 50 } });
      await write({ target: "pull:2", open: { value: false, version: T0 } });
      await write({ target: "pull:2", open: { value: true, version: T0 + 1 } });
      expect(await trim(T0)).toEqual({ deleted: 0 });
      expect(await trim(T0 + 1)).toEqual({ deleted: 1 });
      expect(await held()).toBeUndefined();
      expect(await run(readWorldTargets, { targets: ["pull:2"] })).toHaveLength(
        1,
      );
    });

    test("an unapplied delivery, with a body or a re-read mark, outlives retention", async () => {
      const { run } = opened();
      for (const [deliveryId, bodyBudget] of [
        ["kept", 1_000],
        ["reread", 0],
      ] as const)
        await run(admitDelivery, {
          source: "github",
          deliveryId,
          event: "check_run",
          bodyHash: deliveryId,
          body: "{}",
          bodyBudget,
          receivedAt: T0,
        });
      for (const table of ["webhook_deliveries", "webhook_bodies"])
        expect(
          await run(trimExpired, {
            table,
            column: "received_at",
            before: T0 + 1,
            limit: 10,
          }),
        ).toEqual({ deleted: 0 });
      expect(await run(readUnapplied, { limit: 10 })).toHaveLength(2);
    });

    test("a departure clears the facts, and only a newer placement brings them back", async () => {
      const { write, held } = opened();
      const placed = (departed: boolean, version: number) => ({
        departed,
        scope: "ENG",
        version,
      });
      await write({
        facts: [fact("title", "t", 1)],
        placement: placed(false, 1),
      });
      expect(await write({ placement: placed(true, 3) })).toMatchObject({
        changed: [{ target: "pull:1", facts: ["title"] }],
      });
      await write({
        facts: [fact("title", "stale", 2)],
        placement: placed(false, 2),
      });
      expect(await held()).toMatchObject({ departed: true, facts: {} });
      await write({
        facts: [fact("title", "back", 4)],
        placement: placed(false, 4),
      });
      expect((await held())?.facts.title?.value).toBe("back");
    });

    test("an older read return after a departure is stale and schedules a re-read", async () => {
      const { write, held, run } = opened();
      const placed = (departed: boolean, version: number) => ({
        departed,
        scope: "ENG",
        version,
      });
      await write({ placement: placed(true, 100) });
      await write(
        { placement: placed(false, 90) },
        { now: T0 + 5, readAt: T0 + 5 },
      );
      expect(await held()).toMatchObject({ departed: true, confirmedAt: null });
      expect(await run(takeDueRead, { now: T0 + 20_000 })).not.toBeNull();
    });

    test("a repeated fact name, or too many facts or prefixes, is refused", async () => {
      const { storage } = opened();
      const many = (count: number) =>
        Array.from({ length: count }, (_, at) => `f${at}`);
      for (const target of [
        { facts: [fact("a", "1", 3), fact("a", "2", 2)] },
        { facts: many(501).map((name) => fact(name, "v", 1)) },
        { facts: [], replaces: many(21) },
      ]) {
        const outcome = await storage.run(context(), P, writeWorld, {
          writes: [{ target: "pull:1", kind: "pull", ...target }],
          now: T0,
          read: null,
          applied: [],
        });
        expect(outcome.ok ? null : outcome.failure.code).toBe("refused");
      }
    });

    test("a target whose minute is spent stays marked and hides no other", async () => {
      const { write, run } = opened();
      const start = Math.ceil(T0 / MINUTE) * MINUTE;
      for (const at of [0, 11_000, 22_000]) {
        await write({ mark: true }, { now: start + at });
        await run(takeDueRead, { now: start + at + 10_000 });
      }
      // Marked by a unit whose clock is still in the minute before, so the
      // target is due while this minute has no read left for it.
      await write({ mark: true }, { now: start - 20_000 });
      await write({ target: "pull:2", mark: true }, { now: start });
      expect(await run(takeDueRead, { now: start + 40_000 })).toEqual({
        target: "pull:2",
        kind: "pull",
      });
      expect(await run(takeDueRead, { now: start + 40_000 })).toBeNull();
      expect(await run(takeDueRead, { now: start + MINUTE })).toEqual({
        target: "pull:1",
        kind: "pull",
      });
    });

    test("a claimed read survives a stop and does not erase a later mark", async () => {
      const { run } = opened();
      const target = "pull:1";
      const mark = (now: number) =>
        run(writeWorld, {
          writes: [{ target, kind: "pull", facts: [], mark: true }],
          now,
          read: null,
          applied: [],
        });
      await mark(T0);
      expect(
        await run(takeDueRead, {
          now: T0 + 10_000,
          recoverAt: T0 + 40_000,
        }),
      ).toEqual({ target, kind: "pull" });
      expect(await run(takeDueRead, { now: T0 + 39_999 })).toBeNull();
      expect(
        await run(takeDueRead, {
          now: T0 + 40_000,
          recoverAt: T0 + 70_000,
        }),
      ).toEqual({ target, kind: "pull" });
      await mark(T0 + 42_000);
      expect(
        await run(completeDueRead, {
          target,
          recoverAt: T0 + 70_000,
        }),
      ).toEqual({ completed: false });
      // The later mark waits for the claim to lapse instead of pulling its
      // due time forward.
      expect(await run(takeDueRead, { now: T0 + 52_000 })).toBeNull();
      expect(
        await run(takeDueRead, {
          now: T0 + 70_000,
          recoverAt: T0 + 82_000,
        }),
      ).toEqual({ target, kind: "pull" });
      expect(
        await run(completeDueRead, {
          target,
          recoverAt: T0 + 82_000,
        }),
      ).toEqual({ completed: true });
      expect(await run(takeDueRead, { now: T0 + 100_000 })).toBeNull();
    });

    test("a mark never moves a pending read due earlier", async () => {
      const { run } = opened();
      const target = "pull:1";
      const due = async () =>
        (await run(readWorldTargets, { targets: [target] }))[0]?.readDueAt ??
        null;
      const mark = (now: number) =>
        run(writeWorld, {
          writes: [{ target, kind: "pull", facts: [], mark: true }],
          now,
          read: null,
          applied: [],
        });

      await mark(T0);
      expect(await due()).toBe(T0 + 10_000);
      await mark(T0 + 5_000);
      expect(await due()).toBe(T0 + 10_000);

      // A mark made while a claim runs waits for the claim to lapse.
      expect(
        await run(takeDueRead, { now: T0 + 10_000, recoverAt: T0 + 40_000 }),
      ).toEqual({ target, kind: "pull" });
      await mark(T0 + 15_000);
      expect(await due()).toBe(T0 + 40_000);
      expect(await run(takeDueRead, { now: T0 + 39_999 })).toBeNull();
      expect(
        await run(takeDueRead, { now: T0 + 40_000, recoverAt: T0 + 70_000 }),
      ).toEqual({ target, kind: "pull" });

      // A timed-out read's backoff is not pulled forward either, nor is the
      // reset time a rate-limited read names.
      expect(
        await run(completeDueRead, {
          target,
          recoverAt: T0 + 70_000,
          retryFrom: T0 + 40_000,
        }),
      ).toEqual({ completed: true });
      expect(await due()).toBe(T0 + 100_000);
      await mark(T0 + 50_000);
      expect(await due()).toBe(T0 + 100_000);
      expect(
        await run(takeDueRead, { now: T0 + 100_000, recoverAt: T0 + 130_000 }),
      ).toEqual({ target, kind: "pull" });
      expect(
        await run(completeDueRead, {
          target,
          recoverAt: T0 + 130_000,
          notBefore: T0 + 400_000,
        }),
      ).toEqual({ completed: true });
      expect(await due()).toBe(T0 + 400_000);
      await mark(T0 + 200_000);
      expect(await due()).toBe(T0 + 400_000);
    });

    test("drive reports are listed a page at a time", async () => {
      const { run, storage } = opened();
      const host = hostPartition("h1");
      const written = await storage.run(context(), host, writeReport, {
        incarnation: "i1",
        records: [1, 2, 3].map((pull) => ({
          repository: "acme/widgets",
          kind: "drive-ledger",
          key: String(pull),
          revision: pull,
          generation: 1,
          body: {},
        })),
        now: T0,
      });
      expect(written.ok).toBe(true);
      const first = await run(
        readDriveReports,
        { since: T0, after: null, limit: 2 },
        host,
      );
      const rest = await run(
        readDriveReports,
        { since: T0, after: first.next, limit: 2 },
        host,
      );
      expect([...first.drives, ...rest.drives].map((d) => d.pull)).toEqual([
        1, 2, 3,
      ]);
      expect(rest.next).toBeNull();
    });

    test("a windowed count is capped, and trimmed after its window", async () => {
      const { run } = opened();
      const take = () =>
        run(takeWorldRate, { key: "host", windowAt: T0, cap: 1 });
      expect(await take()).toEqual({ taken: true });
      expect(await take()).toEqual({ taken: false });
      expect(
        await run(trimExpired, {
          table: "world_rates",
          column: "window_at",
          before: T0 + 1,
          limit: 10,
        }),
      ).toEqual({ deleted: 1 });
    });

    test("a reader of unapplied deliveries finds none in an empty store", async () => {
      const { run } = opened();
      expect(await run(readUnapplied, { limit: 1 })).toEqual([]);
      expect(await run(noteDriveReports, { targets: [], at: T0 })).toEqual({
        noted: 0,
      });
    });
  });
}
