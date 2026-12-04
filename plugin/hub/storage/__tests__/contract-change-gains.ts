/**
 * The storage contract's part for what the change feed must not lose: a
 * subscription that gains a target, a queue or the scope inside a partition
 * its cursor already covers, a log trimmed only from its oldest bump, a
 * tracker issue leaving one served team for another, and a departure
 * admitted from a webhook. Registered by `storageContract` on every adapter.
 */
import { describe, expect, test } from "bun:test";
import { readChanges } from "../../core/change-operations.ts";
import { trimExpired } from "../../core/operations.ts";
import { DIRECTORY_PARTITION } from "../../core/partitions.ts";
import type { StoragePort } from "../../core/storage.ts";
import { admitIssueDelivery } from "../../core/webhook-operations.ts";
import { removeUnswept, writeWorld } from "../../core/world-operations.ts";
import {
  changeStore,
  host,
  ISSUE,
  issue,
  P,
  pull,
  REPOSITORY,
  T0,
} from "./contract-changes.ts";

const pullTarget = (number: number, kinds?: string[]) => ({
  kind: "pull",
  repository: REPOSITORY,
  pull: number,
  ...(kinds === undefined ? {} : { kinds }),
});

/** Registers the feed's no-loss rules against stores `store` gives. */
export function changeGainsContract(
  store: () => { readonly storage: StoragePort },
): void {
  const opened = () => changeStore(store);

  describe("what the change feed keeps", () => {
    test("a target added in a partition the cursor covers is resynchronized", async () => {
      const { call, write } = await opened();
      const first = await call({ targets: [pullTarget(1)] });
      // Pull request 2 moves while the subscriber watches pull request 1 only.
      await write([pull(2, { head: "x" }, 1)]);
      await write([pull(1, { head: "y" }, 1)]);
      const moved = await call({
        targets: [pullTarget(1)],
        cursor: first.body.cursor,
      });
      expect(moved.body.changes).toHaveLength(1);
      const widened = await call({
        targets: [pullTarget(1), pullTarget(2)],
        cursor: moved.body.cursor,
      });
      expect(widened.body.resync).toEqual({
        code: "subscription-added",
        repositories: [],
        queues: [],
        targets: [{ kind: "pull", repository: REPOSITORY, pull: 2 }],
      });
      // A kind the target did not follow before is added too.
      const narrow = await call({ targets: [pullTarget(1, ["checks"])] });
      const wider = await call({
        targets: [pullTarget(1, ["checks", "head"])],
        cursor: narrow.body.cursor,
      });
      expect(wider.body.resync?.targets).toEqual([
        { kind: "pull", repository: REPOSITORY, pull: 1 },
      ]);
      // The same subscriptions again add nothing.
      const same = await call({
        targets: [pullTarget(1), pullTarget(2)],
        cursor: widened.body.cursor,
      });
      expect(same.body).toEqual({ cursor: widened.body.cursor, changes: [] });
    });

    test("a queue the host's scope gains while its cursor holds the directory is resynchronized", async () => {
      const { call } = await opened();
      const first = await call({ scope: true }, host(["ENG"]));
      const gained = await call(
        { scope: true, cursor: first.body.cursor },
        host(["ENG", "ops"]),
      );
      expect(gained.body.resync).toEqual({
        code: "subscription-added",
        repositories: [],
        queues: ["OPS"],
        targets: [],
      });
    });

    test("the scope added to a cursor minted for targets alone is resynchronized", async () => {
      const { call } = await opened();
      const first = await call({ targets: [pullTarget(1)] }, host([]));
      const scoped = await call(
        { scope: true, targets: [pullTarget(1)], cursor: first.body.cursor },
        host([]),
      );
      expect(scoped.body.resync).toEqual({
        code: "subscription-added",
        repositories: [REPOSITORY],
        queues: [],
        targets: [],
      });
    });

    test("a log is trimmed only from its oldest bump, and a sweep's departure is stamped when it commits", async () => {
      const { run, call } = await opened();
      const first = await call({ targets: [pullTarget(1)] });
      // Two bumps whose times run against their numbers.
      for (const [now, version] of [
        [T0 + 100, 1],
        [T0, 2],
      ] as const)
        await run(writeWorld, {
          writes: [pull(1, { head: `h${version}` }, version)],
          now,
          read: null,
          applied: [],
        });
      expect(
        await run(trimExpired, {
          table: "change_log",
          column: "at",
          before: T0 + 50,
          limit: 10,
        }),
      ).toEqual({ deleted: 0 });
      const both = await call({
        targets: [pullTarget(1)],
        cursor: first.body.cursor,
      });
      expect(both.body.changes?.map((change) => change.version)).toEqual([
        1, 2,
      ]);
      expect(
        await run(trimExpired, {
          table: "change_log",
          column: "at",
          before: T0 + 200,
          limit: 10,
        }),
      ).toEqual({ deleted: 2 });

      await run(
        writeWorld,
        {
          writes: [issue(ISSUE, "ENG", "one", 1)],
          now: T0,
          read: null,
          applied: [],
        },
        DIRECTORY_PARTITION,
      );
      await run(
        removeUnswept,
        { scope: "ENG", before: T0 + 10, now: T0 + 900 },
        DIRECTORY_PARTITION,
      );
      const rows = await run(
        readChanges,
        { after: 0, limit: 10 },
        DIRECTORY_PARTITION,
      );
      expect(rows.changes.map((row) => row.at)).toEqual([T0, T0 + 900]);
    });

    test("an issue moving to another served team is seen leaving by the old team's hosts", async () => {
      const { call, write } = await opened();
      const first = await call({ scope: true }, host(["ENG"]));
      const other = await call({ scope: true }, host(["OPS"]));
      await write([issue(ISSUE, "ENG", "one", 1)], DIRECTORY_PARTITION);
      await write([issue(ISSUE, "OPS", "one", 2)], DIRECTORY_PARTITION);
      const left = await call(
        { scope: true, cursor: first.body.cursor },
        host(["ENG"]),
      );
      expect(left.body.changes).toEqual([
        {
          kind: "linear",
          queue: "ENG",
          id: ISSUE,
          version: 1,
          kinds: ["state"],
        },
        {
          kind: "linear",
          queue: "ENG",
          id: ISSUE,
          version: 3,
          kinds: ["state"],
        },
      ]);
      const arrived = await call(
        { scope: true, cursor: other.body.cursor },
        host(["OPS"]),
      );
      expect(arrived.body.changes).toEqual([
        {
          kind: "linear",
          queue: "OPS",
          id: ISSUE,
          version: 2,
          kinds: ["state"],
        },
      ]);
    });

    test("a departure admitted from a webhook bumps the issue's state", async () => {
      const { run, write } = await opened();
      await write([issue(ISSUE, "ENG", "one", 1)], DIRECTORY_PARTITION);
      const admitted = await run(
        admitIssueDelivery,
        {
          source: "linear",
          deliveryId: "gone",
          event: "Issue",
          receivedAt: T0 + 10,
          bodyHash: "gone",
          body: "{}",
          bodyBudget: 1_000_000,
          issue: ISSUE,
          place: "elsewhere",
        },
        DIRECTORY_PARTITION,
      );
      expect(admitted).toMatchObject({ admission: "admitted", bumped: 1 });
      const rows = await run(
        readChanges,
        { after: 1, limit: 10 },
        DIRECTORY_PARTITION,
      );
      expect(
        rows.changes.map(({ target, scope, kinds }) => [target, scope, kinds]),
      ).toEqual([[`linear:${ISSUE}`, "ENG", ["state"]]]);
    });

    test("the largest approved scope's cursor is accepted on the next call", async () => {
      const { call } = await opened();
      const repositories = Array.from(
        { length: 500 },
        (_, index) =>
          `o${String(index).padStart(38, "0")}/${"n".repeat(97)}${String(index).padStart(3, "0")}`,
      );
      const queues = Array.from(
        { length: 500 },
        (_, index) => `Q${String(index).padStart(254, "0")}`,
      );
      const base = host();
      const widest = {
        ...base,
        scope: { repositories, queues },
        request: { ...base.request, repositories, queues },
      };
      const targets = repositories.slice(0, 50).map((repository, index) => ({
        kind: "pull",
        repository,
        pull: index + 1,
        kinds: ["checks", "reviews"],
      }));
      const first = await call({ scope: true, targets }, widest);
      expect(first.status).toBe(200);
      expect(first.body.cursor?.length).toBeLessThan(200_000);
      const next = await call(
        { scope: true, targets, cursor: first.body.cursor },
        widest,
      );
      expect(next.body).toEqual({ cursor: first.body.cursor, changes: [] });
    });

    test("a cursor this hub cannot read is expired with a fresh one, and only a cursor of no sealed shape is refused", async () => {
      const { call, identity, now } = await opened();
      const expired = async (cursor: string) => {
        const answer = await call({ scope: true, cursor });
        expect([answer.status, answer.body.resync?.code]).toEqual([
          200,
          "cursor-expired",
        ]);
        expect(answer.body.cursor).toBeString();
      };
      // Longer than any cursor this release mints.
      await expired(`${"A".repeat(400_001)}.${"B".repeat(43)}`);
      // Sealed by this hub, in a form this release does not read.
      await expired(
        await identity.sealCursor({ v: 3, h: "sample-host", t: now(), p: {} }),
      );
      await expired(
        await identity.sealCursor({ v: 2, h: "sample-host", t: now(), p: 7 }),
      );
      await expired(
        await identity.sealCursor({
          v: 2,
          h: "sample-host",
          t: now(),
          p: { [P]: ["log", -1, 0, [], {}] },
        }),
      );
      const shapeless = await call({ scope: true, cursor: "no-cursor" });
      expect([shapeless.status, shapeless.body.error?.code]).toEqual([
        400,
        "invalid-cursor",
      ]);
    });
  });
}
