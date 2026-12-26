// The one coordinator over a PostgreSQL store that changes under it, that
// another Hub opens, or that answers late: what the Hub cannot know for certain
// pauses it, and what it refuses changes nothing.
import { expect, test } from "bun:test";
import type * as storage from "../../packages/hub/src/storage/index.ts";
import { RECORDED_TABLES } from "../../packages/hub/src/storage/row-changes.ts";
import { accepted, grant } from "../design/hub-storage-fixture.ts";
import { initial } from "../design/hub-storage-recovery-fixture.ts";
import { pull } from "../design/hub-storage-read-fixture.ts";
import {
  address,
  openLite,
  positionOf,
  type Prepared,
  postgresRows,
  prepared,
  sqliteRows,
  turn,
} from "./hub-postgres-recovery-fixture.ts";
import { cutProxy } from "./postgres-cut-proxy.ts";
import { NOW, openHub, second } from "./postgres-recovery-hub.ts";

/** What the server does to the database while it commits the next grant. */
const onNextGrant = (f: Prepared, change: string) =>
  f.database.owner
    .unsafe(
      `CREATE FUNCTION swapped() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${change}; RETURN NULL; END $$;
       CREATE CONSTRAINT TRIGGER swapped AFTER INSERT ON access_revision DEFERRABLE INITIALLY DEFERRED
         FOR EACH ROW EXECUTE FUNCTION swapped()`,
    )
    .simple();

for (const [name, change] of [
  ["another count of commits", "UPDATE database_origin SET commits=commits+1"],
  ["another instance", "UPDATE instance_root SET instance_id='another'"],
] as const)
  test.skipIf(!address)(
    `a COMMIT without an answer is not taken for stored on a database with ${name}`,
    async () => {
      await using f = await prepared();
      await using proxy = await cutProxy(f.database.url);
      const failures: unknown[] = [];
      using hub = await openHub(proxy.url.href, f.anchor, {
        timeoutMs: 2_000,
        onFailure: (error) => void failures.push(error),
      });
      await onNextGrant(f, change);
      await proxy.breakAt({ at: "COMMIT\0", how: "answer-lost" });
      expect(await hub.recordDirectoryGrant(grant)).toMatchObject({
        ok: false,
        code: "recovery-paused",
      });
      expect(await proxy.broken()).toBe(true);
      expect(failures).toHaveLength(1);
    },
    60_000,
  );

for (const [name, change, refusal] of [
  [
    "another instance's database",
    "UPDATE instance_root SET instance_id='another'",
    "Hub instance identity mismatch",
  ],
  [
    "an older copy of its own database",
    "UPDATE database_origin SET commits=commits-1",
    "The Hub database was replaced",
  ],
] as const)
  test.skipIf(!address)(
    `a new read session on ${name} reads nothing from it`,
    async () => {
      await using f = await prepared();
      const timeoutMs = 1_000;
      using hub = await openHub(f.url, f.anchor, {
        timeoutMs,
        onFailure: () => undefined,
      });
      expect(positionOf(hub)).toBe(0);
      expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
      await f.database.owner.unsafe(change);
      await f.database
        .owner`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`;
      // The first read finds its session gone, and the next one opens another.
      expect(() => positionOf(hub)).toThrow();
      await turn();
      expect(() => positionOf(hub)).toThrow(refusal);
      await Bun.sleep(timeoutMs);
      await expect(
        hub.readViewer(NOW, async (view) => view.feedPosition(NOW, []).serial),
      ).rejects.toThrow();
    },
    60_000,
  );

test.skipIf(!address)(
  "a decision that can't be undone for certain pauses the Hub at once, and a paused Hub records no clean end",
  async () => {
    await using f = await prepared();
    await using proxy = await cutProxy(f.database.url);
    let ends = 0;
    const recordRun: typeof f.anchor.recordRun = (...run) => {
      ends += 1;
      return f.anchor.recordRun(...run);
    };
    using hub = await openHub(
      proxy.url.href,
      { ...f.anchor, recordRun },
      { timeoutMs: 2_000, onFailure: () => undefined },
    );
    const before = ends;
    await proxy.breakAt({
      at: "INSERT INTO access_revision",
      how: "request-lost",
      alone: true,
    });
    expect(await hub.recordDirectoryGrant(grant)).toMatchObject({
      ok: false,
      code: "recovery-paused",
    });
    expect(await proxy.broken()).toBe(true);
    await hub.stop();
    expect(ends).toBe(before);
  },
  60_000,
);

test.skipIf(!address)(
  "a Hub whose log is ahead of its database records no clean end",
  async () => {
    await using f = await prepared();
    await using proxy = await cutProxy(f.database.url);
    let ends = 0;
    const recordRun: typeof f.anchor.recordRun = (...run) => {
      ends += 1;
      return f.anchor.recordRun(...run);
    };
    using hub = await openHub(
      proxy.url.href,
      { ...f.anchor, recordRun },
      { timeoutMs: 2_000, onFailure: () => undefined },
    );
    const before = ends;
    await proxy.breakAt({ at: "COMMIT\0", how: "request-lost" });
    expect(await hub.recordDirectoryGrant(grant)).toMatchObject({
      ok: false,
      code: "recovery-paused",
    });
    await turn();
    await hub.stop();
    expect(ends).toBe(before);
  },
  60_000,
);

test.skipIf(!address)(
  "a Hub that another start has fenced decides, signs and counts nothing more",
  async () => {
    await using f = await prepared();
    const silent = { onFailure: () => undefined };
    using old = await openHub(f.url, f.anchor, silent);
    expect(await old.recordDirectoryGrant(grant)).toEqual(accepted);
    using next = await openHub(f.url, f.anchor, {
      expectedFence: { ...initial, coordinatorFenceToken: 2 },
    });
    const rows = await postgresRows(f);
    expect(await old.recordDirectoryGrant(second)).toMatchObject({
      ok: false,
      code: "recovery-paused",
    });
    expect(await old.sign(() => "signed")).toMatchObject({ ok: false });
    expect(await old.ready()).toBe(false);
    expect(await postgresRows(f)).toEqual(rows);
    expect(await next.recordDirectoryGrant(second)).toEqual(accepted);
  },
  60_000,
);

test.skipIf(!address)(
  "a Hub that starts while another one commits waits for it, and gives up rather than decide beside it",
  async () => {
    await using f = await prepared();
    const logged = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    using old = await openHub(f.url, {
      ...f.anchor,
      async append(entry) {
        const added = await f.anchor.append(entry);
        logged.resolve();
        await release.promise;
        return added;
      },
    });
    const deciding = old.recordDirectoryGrant(grant);
    await logged.promise;
    const start = (coordinatorFenceToken: number) =>
      openHub(f.url, f.anchor, {
        expectedFence: { ...initial, coordinatorFenceToken },
        timeoutMs: 1_000,
        onFailure: () => undefined,
      });
    await expect(start(2)).rejects.toThrow("unavailable");
    release.resolve();
    expect(await deciding).toEqual(accepted);
    {
      using next = await start(3);
      expect(positionOf(next)).toBe(1);
    }
    // Also beside one that wrote nothing which the start reads or writes.
    await f.database.owner.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('jig-hub-decisions'))`;
      await expect(start(4)).rejects.toThrow("unavailable");
    });
    using last = await start(5);
    expect(positionOf(last)).toBe(1);
  },
  60_000,
);

test.skipIf(!address)(
  "a decision doesn't wait for the server's upkeep of its tables",
  async () => {
    await using f = await prepared();
    using hub = await openHub(f.url, f.anchor);
    await f.database.owner.begin(async (tx) => {
      // The lock that a vacuum holds, on each table of the Hub.
      await tx.unsafe(`DO $$ DECLARE name regclass; BEGIN
        FOR name IN SELECT oid FROM pg_class
          WHERE relkind='r' AND relnamespace=current_schema()::regnamespace
        LOOP EXECUTE format('LOCK TABLE %s IN SHARE UPDATE EXCLUSIVE MODE',name); END LOOP;
      END $$`);
      expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
    });
  },
  60_000,
);

test.skipIf(!address)(
  "a database that lacks the last commits, or got others, decides nothing",
  async () => {
    for (const change of ["commits-1", "commits+1"]) {
      await using f = await prepared();
      using hub = await openHub(f.url, f.anchor, {
        onFailure: () => undefined,
      });
      expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
      // The reads have their session already.
      expect(positionOf(hub)).toBe(1);
      await f.database.owner.unsafe(
        `UPDATE database_origin SET commits=${change}`,
      );
      expect(await hub.ready()).toBe(false);
      expect(await hub.recordDirectoryGrant(second)).toMatchObject({
        ok: false,
        code: "recovery-paused",
      });
      expect(positionOf(hub)).toBe(1);
    }
  },
  60_000,
);

test.skipIf(!address)(
  "reads see what is committed while a decision waits for its log, and a held reader keeps its moment",
  async () => {
    await using f = await prepared();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let isHeld = false;
    using hub = await openHub(f.url, {
      ...f.anchor,
      async append(entry) {
        if (isHeld) {
          reached.resolve();
          await release.promise;
        }
        return f.anchor.append(entry);
      },
    });
    expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
    const held = Promise.withResolvers<void>();
    const decided = Promise.withResolvers<void>();
    const reading = hub.readViewer(NOW, async (view) => {
      const read = () => view.feedPosition(NOW, []).serial;
      const before = read();
      held.resolve();
      await decided.promise;
      return [before, read()];
    });
    await held.promise;
    isHeld = true;
    const deciding = hub.recordDirectoryGrant(second);
    await reached.promise;
    const revisions = () =>
      hub.unconfirmedDirectoryGrants().map(({ revision }) => revision);
    expect(revisions()).toEqual([1]);
    expect(positionOf(hub)).toBe(1);
    release.resolve();
    expect(await deciding).toEqual(accepted);
    expect(revisions()).toEqual([2]);
    expect(positionOf(hub)).toBe(2);
    decided.resolve();
    const [before, after] = await reading;
    expect(after).toBe(before);
    const later = await hub.readViewer(
      NOW,
      async (view) => view.feedPosition(NOW, []).serial,
    );
    expect(later).toBeGreaterThan(before ?? 0);
  },
  60_000,
);

/** A pass that keeps so many failed reads as one decision. */
const failedReads = (
  hub: Pick<storage.RecoveredHubStorage, "recordReadsTogether">,
  count: number,
  observedAtMs = 960,
) =>
  Promise.all(
    hub.recordReadsTogether((writes) =>
      Array.from({ length: count }, (_, n) =>
        writes.recordCoverageGap({
          ...pull,
          target: `["pull",${n + 1}]`,
          reason: "server-fault",
          holdUntilAtMs: 2_000,
          observedAtMs,
        }),
      ),
    ),
  );

test.skipIf(!address)(
  "a restore may take longer than the deadline, and a decision that would is refused whole",
  async () => {
    await using f = await prepared();
    const many = 4_000;
    {
      using lite = await openLite(f);
      expect(new Set(await failedReads(lite, many))).toEqual(
        new Set([accepted]),
      );
      await lite.stop();
    }
    const timeoutMs = 2_000;
    using hub = await openHub(f.url, f.anchor, {
      reason: "restore",
      expectedFence: { ...initial, coordinatorFenceToken: 2 },
      timeoutMs,
    });
    const sequence = () => hub.partitionHead(pull.partition)?.sequence;
    expect(sequence()).toBe(1);
    const rows = await postgresRows(f, RECORDED_TABLES);
    expect(rows).toEqual(await sqliteRows(f, RECORDED_TABLES));

    // From here on the Hub serves, and nobody may wait that long.
    let longest = 0;
    let last = performance.now();
    const watch = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 1);
    const refused = await failedReads(hub, many);
    await Bun.sleep(5);
    clearInterval(watch);
    expect(new Set(refused.map((answer) => answer.ok || answer.code))).toEqual(
      new Set(["busy"]),
    );
    // The rest is what the machine itself may add.
    expect(longest).toBeLessThan(timeoutMs + 300);
    // The waits of one turn share the deadline, and the batch used it up. The
    // timer above may run before the Hub starts to count anew; this runs after.
    await turn();
    expect(sequence()).toBe(1);
    expect(await postgresRows(f, RECORDED_TABLES)).toEqual(rows);
    expect(await hub.ready()).toBe(true);
    expect(new Set(await failedReads(hub, 20, 970))).toEqual(
      new Set([accepted]),
    );
    expect(sequence()).toBe(2);
  },
  60_000,
);
