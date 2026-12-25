// The Hub commits first and waits for the disk without holding up its loop.
// Nothing is acknowledged before the flush, and a failed one ends the writing.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { strict as assert } from "node:assert";
import { basename, join } from "node:path";
import {
  enableLoopStalls,
  type StorageWait,
} from "../../packages/hub/src/adapters/loop-stalls.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
  type RecoveryLogFault,
} from "../../packages/hub/src/recovery-log/sqlite.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import { disk } from "../../packages/hub/src/storage/disk-flush.ts";
import { initialFence } from "../packages/recovery-log/fixture.ts";
import { entry, readHead } from "../packages/recovery-log/sqlite-process.ts";
import {
  accepted,
  databaseAt,
  grant,
  onPostgres,
} from "./hub-storage-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const LOG = "anchor.sqlite-wal";
const DATABASE = "hub.sqlite-wal";
const RUN = "hub.sqlite-run";
const nonce = { credentialId: "key", nonce: "nonce", retainUntilAtMs: 900 };

/** A disk on which every flush waits until the test lets it go. */
function heldDisk() {
  const real = disk.flush;
  const waiting: { file: string; go: (error?: Error) => void }[] = [];
  let arrived = Promise.withResolvers<void>();
  const spy = spyOn(disk, "flush").mockImplementation(async (at) => {
    const held = Promise.withResolvers<void>();
    waiting.push({
      file: basename(at.path),
      go: (error) => (error ? held.reject(error) : held.resolve()),
    });
    arrived.resolve();
    await held.promise;
    await real(at);
  });
  return {
    /** The next flush that waits. It fails the test when it is of another file. */
    async next(file: string) {
      while (!waiting.length) {
        await arrived.promise;
        arrived = Promise.withResolvers<void>();
      }
      const flush = waiting.shift();
      expect(flush?.file).toBe(file);
      return flush?.go ?? (() => undefined);
    },
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}

const settled = async (promise: Promise<unknown>) => {
  await Bun.sleep(5);
  return (
    (await Promise.race([promise.then(() => "settled"), "waiting"])) !==
    "waiting"
  );
};

function commitsIn(path: string) {
  using db = databaseAt(path, { readonly: true });
  return Number(
    db.query("SELECT commits FROM database_origin").values()[0]?.[0],
  );
}

test.skipIf(onPostgres)(
  "a decision waits for the log, the database and the run file in turn, and the loop goes on",
  async () => {
    using f = recoveryFixture();
    using hub = await open(f);
    const path = f.config.databasePath;
    const before = commitsIn(path);
    using held = heldDisk();
    let turns = 0;
    const ticking = setInterval(() => turns++, 1);
    const decided = hub.recordDirectoryGrant(grant);

    const log = await held.next(LOG);
    expect(await settled(decided)).toBe(false);
    // The database must not know what the log could still lose.
    expect(commitsIn(path)).toBe(before);
    log();
    const database = await held.next(DATABASE);
    expect(await settled(decided)).toBe(false);
    expect(commitsIn(path)).toBe(before + 1);
    database();
    const run = await held.next(RUN);
    expect(await settled(decided)).toBe(false);
    run();
    expect(await decided).toEqual(accepted);
    clearInterval(ticking);
    expect(turns).toBeGreaterThan(5);
  },
);

test.skipIf(onPostgres)(
  "the next decision starts only after the last one is on the disk",
  async () => {
    using f = recoveryFixture();
    using hub = await open(f);
    const before = commitsIn(f.config.databasePath);
    using held = heldDisk();
    const first = hub.recordNonce(nonce);
    const second = hub.recordDirectoryGrant(grant);
    (await held.next(DATABASE))();
    const run = await held.next(RUN);
    await Bun.sleep(5);
    expect(commitsIn(f.config.databasePath)).toBe(before + 1);
    run();
    expect(await first).toBe("recorded");
    for (const file of [LOG, DATABASE, RUN]) (await held.next(file))();
    expect(await second).toEqual(accepted);
  },
);

test.skipIf(onPostgres)(
  "a failed flush of the database acknowledges nothing and pauses the Hub for good",
  async () => {
    using f = recoveryFixture();
    const failures: unknown[] = [];
    using hub = await open(f, { onFailure: (error) => failures.push(error) });
    {
      using held = heldDisk();
      const decided = hub.recordDirectoryGrant(grant);
      (await held.next(LOG))();
      (await held.next(DATABASE))(new Error("EIO"));
      expect(await decided).toEqual({ ok: false, code: "recovery-paused" });
    }
    expect(String(failures)).toContain("UnflushedCommit");
    // The disk works again, but what it lost is unknown.
    expect(hub.serving()).toBe(false);
    expect(await hub.recordDirectoryGrant(grant)).toEqual({
      ok: false,
      code: "recovery-paused",
    });
  },
);

test.skipIf(onPostgres)(
  "a failed flush of rows that the log does not hold pauses the Hub too",
  async () => {
    using f = recoveryFixture();
    using hub = await open(f);
    using held = heldDisk();
    const recorded = hub.recordNonce(nonce);
    (await held.next(DATABASE))(new Error("EIO"));
    expect(await recorded).toBe("unavailable");
    expect(hub.serving()).toBe(false);
  },
);

test.skipIf(onPostgres)(
  "a run file that cannot be flushed takes no decision back and stops nothing",
  async () => {
    using f = recoveryFixture();
    using hub = await open(f);
    {
      using held = heldDisk();
      const decided = hub.recordDirectoryGrant(grant);
      for (const file of [LOG, DATABASE]) (await held.next(file))();
      (await held.next(RUN))(new Error("EIO"));
      expect(await decided).toEqual(accepted);
    }
    expect(hub.serving()).toBe(true);
    expect(await hub.recordNonce(nonce)).toBe("recorded");
  },
);

function logs(dir: string) {
  const path = join(dir, "log.sqlite");
  const copyPath = join(dir, "copy.sqlite");
  createSqliteRecoveryLog(path, "hub", ["work"]);
  createSqliteRecoveryCopy(path, copyPath);
  return { path, copyPath };
}

function entriesIn(path: string) {
  using db = new Database(path, { readonly: true });
  return Number(
    db.query("SELECT count(*) FROM recovery_entry").values()[0]?.[0],
  );
}

test("the copy gets an entry only once the log has it on the disk, and both before the answer", async () => {
  using f = recoveryFixture();
  const { path, copyPath } = logs(f.dir);
  using log = openSqliteRecoveryLog(path, { copyPath });
  using held = heldDisk();
  const appended = log.append(entry("one", EMPTY_RECOVERY_CHECKPOINT));
  const first = await held.next("log.sqlite-wal");
  expect([entriesIn(path), entriesIn(copyPath)]).toEqual([1, 0]);
  // A call that comes meanwhile takes its turn.
  const signed = log.withCurrentFence(initialFence, () => true);
  expect(await settled(signed)).toBe(false);
  first();
  const second = await held.next("copy.sqlite-wal");
  expect(entriesIn(copyPath)).toBe(1);
  expect(await settled(appended)).toBe(false);
  second();
  expect(await appended).toMatchObject({ ok: true, value: { seq: 1 } });
  expect(await signed).toEqual({ ok: true, value: true });
});

test.each(["log.sqlite-wal", "copy.sqlite-wal"])(
  "a failed flush of %s leaves the outcome unknown and stops the log",
  async (broken) => {
    using f = recoveryFixture();
    const { path, copyPath } = logs(f.dir);
    const faults: RecoveryLogFault[] = [];
    {
      using log = openSqliteRecoveryLog(path, {
        copyPath,
        onFault: (fault) => faults.push(fault),
      });
      using held = heldDisk();
      const appended = log.append(entry("one", EMPTY_RECOVERY_CHECKPOINT));
      if (broken === "copy.sqlite-wal") (await held.next("log.sqlite-wal"))();
      (await held.next(broken))(new Error("EIO"));
      expect(await appended).toEqual({ ok: false, code: "unavailable" });
      expect(await log.withCurrentFence(initialFence, () => true)).toEqual({
        ok: false,
        code: "unavailable",
      });
    }
    expect(faults.map(({ code }) => code)).toEqual(["log-unavailable"]);
    // The next run finds the log at least as far as its copy.
    using again = openSqliteRecoveryLog(path, { copyPath });
    expect((await readHead(again)).seq).toBe(1);
  },
);

test("closing the log lets a write that waits for the disk end first", async () => {
  using f = recoveryFixture();
  const { path } = logs(f.dir);
  const log = openSqliteRecoveryLog(path);
  {
    using held = heldDisk();
    const appended = log.append(entry("one", EMPTY_RECOVERY_CHECKPOINT));
    const flush = await held.next("log.sqlite-wal");
    log[Symbol.dispose]();
    flush();
    expect(await appended).toMatchObject({ ok: true, value: { seq: 1 } });
  }
  using again = openSqliteRecoveryLog(path);
  expect((await readHead(again)).seq).toBe(1);
});

test("a write that waits for its turn when the log closes is refused and leaves nothing", async () => {
  using f = recoveryFixture();
  const { path } = logs(f.dir);
  const log = openSqliteRecoveryLog(path);
  const one = entry("one", EMPTY_RECOVERY_CHECKPOINT);
  {
    using held = heldDisk();
    const first = log.append(one);
    const flush = await held.next("log.sqlite-wal");
    const second = log.append(one);
    log[Symbol.dispose]();
    flush();
    expect(await first).toMatchObject({ ok: true, value: { seq: 1 } });
    expect(await second).toEqual({ ok: false, code: "unavailable" });
  }
  using again = openSqliteRecoveryLog(path);
  expect((await readHead(again)).seq).toBe(1);
});

test("a Hub that takes over during a flush finds the entry, and the old one writes no more", async () => {
  using f = recoveryFixture();
  const { path } = logs(f.dir);
  using old = openSqliteRecoveryLog(path);
  using coordinator = openSqliteRecoveryCoordinator(path);
  using taker = openSqliteRecoveryLog(path);
  using held = heldDisk();
  const appended = old.append(entry("one", EMPTY_RECOVERY_CHECKPOINT));
  const flush = await held.next("log.sqlite-wal");
  // The fence moves behind the entry, never before it.
  const moved = await coordinator.advanceFence(initialFence, "reconcile");
  assert(moved.ok);
  const head = await readHead(taker, moved.value);
  expect(head.seq).toBe(1);
  flush();
  expect(await appended).toMatchObject({ ok: true, value: { seq: 1 } });
  expect(await old.append(entry("two", head))).toEqual({
    ok: false,
    code: "stale-fence",
  });
  expect(await readHead(taker, moved.value)).toEqual(head);
});

test("a long wait for the disk is reported under its own name and is no stall of the loop", async () => {
  using f = recoveryFixture();
  const { path } = logs(f.dir);
  using log = openSqliteRecoveryLog(path);
  const waits: StorageWait[] = [];
  const stalls: unknown[] = [];
  let time = 0;
  {
    using _monitor = enableLoopStalls({
      now: () => time,
      emit: (stall) => stalls.push(stall),
      emitWait: (wait) => waits.push(wait),
    });
    using held = heldDisk();
    const appended = log.append(entry("one", EMPTY_RECOVERY_CHECKPOINT));
    const flush = await held.next("log.sqlite-wal");
    time += 700;
    flush();
    await appended;
  }
  expect(waits).toEqual([
    { name: "storage.recovery-flush", milliseconds: 700 },
  ]);
  expect(stalls).toEqual([]);
});
