// The one coordinator over a PostgreSQL store: the same decisions leave the
// same log and rows as over SQLite, and a Hub that dies at any step of a
// decision comes back with what its log holds, and with nothing else.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { expectSpawnKilled } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { AppendRecoveryEntry } from "../../packages/hub/src/recovery-log/port.ts";
import { RECORDED_TABLES } from "../../packages/hub/src/storage/row-changes.ts";
import { accepted, grant } from "../design/hub-storage-fixture.ts";
import {
  initial,
  reserveLaunch,
} from "../design/hub-storage-recovery-fixture.ts";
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
import { KILLS, openHub, second } from "./postgres-recovery-hub.ts";

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
/** Receipts have random IDs. Give each one a number in the order they come. */
function numbered<Value>(value: Value): Value {
  const ids: string[] = [];
  const text = JSON.stringify(value).replaceAll(UUID, (id) => {
    if (!ids.includes(id)) ids.push(id);
    return `id ${ids.indexOf(id)}`;
  });
  return JSON.parse(text) as Value;
}

/** Note what a Hub appends to its log. */
function noted(f: Prepared) {
  const entries: { partition: string; payload: string }[] = [];
  const append = async (entry: AppendRecoveryEntry) => {
    const { partition, payload } = entry;
    entries.push({ partition, payload: new TextDecoder().decode(payload) });
    return f.anchor.append(entry);
  };
  return { entries, anchor: { ...f.anchor, append } };
}

test.skipIf(!address)(
  "the same decisions leave the same log entries and rows as over SQLite, and each engine restores the other's log",
  async () => {
    await using f = await prepared();
    await using g = await prepared();
    const lite = noted(f);
    const large = noted(g);
    {
      using hub = await openLite(f, { log: lite.anchor });
      await reserveLaunch(hub);
      await hub.stop();
    }
    {
      using hub = await openHub(g.url, large.anchor);
      await reserveLaunch(hub);
      expect(await hub.ready()).toBe(true);
      await hub.stop();
    }
    expect(large.entries.length).toBeGreaterThan(5);
    expect(numbered(large.entries)).toEqual(numbered(lite.entries));
    const rows = await postgresRows(g, RECORDED_TABLES);
    expect(numbered(rows)).toEqual(
      numbered(await sqliteRows(f, RECORDED_TABLES)),
    );
    expect(
      Object.values(rows).filter((found) => found.length).length,
    ).toBeGreaterThan(5);

    // Each empty store takes the other's log.
    const restore = {
      reason: "restore",
      expectedFence: { ...initial, coordinatorFenceToken: 2 },
    } as const;
    using fromLite = await openHub(
      g.url.replace(/[^/]*$/, new URL(f.url).pathname.slice(1)),
      f.anchor,
      restore,
    );
    using fromLarge = await openLite(g, {
      ...restore,
      log: g.anchor,
      coordinator: g.anchor,
    });
    expect(positionOf(fromLite)).toBe(positionOf(fromLarge));
    const restored = await postgresRows(f, RECORDED_TABLES);
    expect(numbered(restored)).toEqual(
      numbered(await sqliteRows(g, RECORDED_TABLES)),
    );
    // A restore withdraws the offers that nobody took.
    expect(numbered({ ...restored, offer: [] })).toEqual(
      numbered({ ...rows, offer: [] }),
    );
  },
  60_000,
);

for (const kill of KILLS)
  test.skipIf(!address)(
    `a Hub killed ${kill.replace("-", " ")} comes back with what its log holds`,
    async () => {
      await using f = await prepared();
      const child = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "postgres-recovery-hub.ts"),
          kill,
          f.url,
          join(f.dir, "anchor.sqlite"),
        ],
        { stdout: "pipe", stderr: "pipe", timeout: 30_000 },
      );
      expectSpawnKilled({
        ...child,
        exitCode: child.signalCode === "SIGKILL" ? null : child.exitCode,
      });
      const isLogged = kill !== "before-append";
      using hub = await openHub(f.url, f.anchor, {
        expectedFence: { ...initial, coordinatorFenceToken: 2 },
      });
      expect(positionOf(hub)).toBe(isLogged ? 2 : 1);
      // The caller asks again, and it is decided once.
      expect(await hub.recordDirectoryGrant(second)).toEqual({
        ok: true,
        changed: !isLogged,
      });
      expect(positionOf(hub)).toBe(2);
      // The same log restores the same rows into a SQLite file.
      const rows = await postgresRows(f, RECORDED_TABLES);
      await hub.stop();
      using _copy = await openLite(f, {
        reason: "restore",
        expectedFence: { ...initial, coordinatorFenceToken: 3 },
      });
      expect(await sqliteRows(f, RECORDED_TABLES)).toEqual(rows);
    },
    60_000,
  );

test.skipIf(!address)(
  "a lost answer to the COMMIT is found out, and a COMMIT that never arrived pauses the Hub until it recovers",
  async () => {
    await using f = await prepared();
    await using proxy = await cutProxy(f.database.url);
    const failures: unknown[] = [];
    const options = {
      timeoutMs: 2_000,
      onFailure: (error: unknown) => void failures.push(error),
    };
    using hub = await openHub(proxy.url.href, f.anchor, options);
    await proxy.breakAt({ at: "COMMIT\0", how: "answer-lost" });
    expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
    expect(await proxy.broken()).toBe(true);
    // Finding out took the time of this turn. The next one has its own.
    await turn();
    expect(positionOf(hub)).toBe(1);
    // The new session records too, or this one would be refused.
    expect(
      await hub.applyDirectoryGrant({
        subject: grant.subject,
        revision: grant.revision,
        destination: "work",
      }),
    ).toEqual(accepted);
    // A read whose answer is lost says no once, and the next one finds out.
    await proxy.breakAt({ at: "SELECT fence,commits", how: "answer-lost" });
    expect(await hub.ready()).toBe(false);
    expect(await proxy.broken()).toBe(true);
    await turn();
    // For a while no other read makes the Hub wait on that server.
    const from = performance.now();
    expect(await hub.ready()).toBe(false);
    expect(performance.now() - from).toBeLessThan(options.timeoutMs / 4);
    await Bun.sleep(options.timeoutMs);
    expect(await hub.ready()).toBe(true);

    // A statement without an answer, before the log heard of the decision: it
    // left nothing, so the caller may ask again.
    const entries = positionOf(hub);
    await proxy.breakAt({
      at: "jig-hub-decisions",
      how: "answer-lost",
    });
    expect(await hub.recordDirectoryGrant(second)).toEqual({
      ok: false,
      code: "busy",
      postgresCode: "deadline",
    });
    expect(await proxy.broken()).toBe(true);
    await turn();
    expect(positionOf(hub)).toBe(entries);
    expect(failures).toEqual([]);

    await proxy.breakAt({ at: "COMMIT\0", how: "request-lost" });
    const paused = { ok: false, code: "recovery-paused" };
    expect(await hub.recordDirectoryGrant(second)).toMatchObject(paused);
    expect(failures).toHaveLength(1);
    expect(await hub.ready()).toBe(false);
    expect(await hub.recordDirectoryGrant(second)).toMatchObject(paused);
    await turn();
    const before = positionOf(hub);
    using next = await openHub(f.url, f.anchor, {
      expectedFence: { ...initial, coordinatorFenceToken: 2 },
    });
    expect(positionOf(next)).toBe((before ?? 0) + 1);
    expect(await next.recordDirectoryGrant(second)).toEqual({
      ok: true,
      changed: false,
    });
  },
  60_000,
);
