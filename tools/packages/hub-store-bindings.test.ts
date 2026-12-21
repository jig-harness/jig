// Scope: the bindings a Hub keeps itself, as its storage decides them: what a
// kill at each write leaves, the record chain a registry can take over, the
// pause after a restore, and the merges that wait with it.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnKilled,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { sha256Hex } from "../../packages/hub/src/core/source-bindings/digest.ts";
import {
  type ModeRecord,
  serializeModeRecord,
} from "../../packages/hub/src/core/source-bindings/mode-record.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  configuredPublisher,
  EVIDENCE,
  newWish,
  publisherPoll,
} from "./hub-merge-fixture.ts";
import { hubFiles } from "./hub-restore-fixture.ts";
import { type Action, PLACES, SUBJECT } from "./hub-store-bindings-fixture.ts";
import { openWork } from "./hub-work-fixture.ts";

const fixture = join(import.meta.dirname, "hub-store-bindings-fixture.ts");

function installation() {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-store-bindings-"));
  const { storage, backup } = hubFiles(dir);
  provision(storage);
  function life(
    reason: "reconcile" | "restore",
    action?: Action,
    place?: (typeof PLACES)[number],
  ) {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        fixture,
        dir,
        reason,
        ...(action ? [action] : []),
        ...(place ? [place] : []),
      ],
      { timeout: 20_000 },
    );
    if (place) {
      expectSpawnKilled(result, "killed Hub");
      return undefined;
    }
    expectSpawnExit(result, 0, "Hub");
    return JSON.parse(result.stdout.toString());
  }
  return {
    start: (...given: [Action?, (typeof PLACES)[number]?]) =>
      life("reconcile", ...given),
    /** Put a copy of the database back, and restore it. */
    restoreFrom(copy: string) {
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(storage.databasePath + suffix, { force: true });
      copyFileSync(copy, storage.databasePath);
      return life("restore");
    },
    copy() {
      using db = new Database(storage.databasePath);
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      copyFileSync(storage.databasePath, backup);
      return backup;
    },
    /** Every version of the one binding, oldest first. */
    records(): ModeRecord[] {
      using db = new Database(storage.databasePath, { readonly: true });
      return db
        .query(
          "SELECT body FROM event_record WHERE family='source-binding' ORDER BY revision",
        )
        .values()
        .map(([body]) => JSON.parse(String(body)).record);
    },
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

for (const place of PLACES)
  test(`a kill that leaves a decision ${place} leaves all of it or nothing`, async () => {
    using hub = installation();
    const landed = place !== "unlogged";
    hub.start("bind", place);
    const bound = { confirmed: true, record: { authorityGeneration: 1 } };
    const again = hub.start("bind");
    // The owner and its first binding come together, or neither does.
    if (landed) expect(again.found).toMatchObject(bound);
    else expect(again.found).toBeUndefined();
    expect(again.outcome).toEqual({ ok: true, changed: !landed });
    expect(again.now).toMatchObject(bound);

    hub.start("remove", place);
    const removed = { mode: "unmanaged", authorityGeneration: 2 };
    expect(hub.start().found.record).toMatchObject(
      landed ? removed : { mode: "managed", authorityGeneration: 1 },
    );
    if (!landed) hub.start("remove");
    expect(hub.start("bind").now.record).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub",
      authorityGeneration: 3,
    });

    // Each version names the one before it, as a registry requires.
    const records = hub.records();
    expect(records).toHaveLength(3);
    for (const [index, record] of records.entries()) {
      const before = records[index - 1];
      expect(record.priorDigest).toBe(
        before ? await sha256Hex(serializeModeRecord(before)) : null,
      );
    }

    const paused = hub.restoreFrom(hub.copy());
    expect(paused.found).toMatchObject({ confirmed: false });
    expect(hub.start("bind").outcome).toEqual({
      ok: false,
      code: "person-required",
    });
    hub.start("confirm", place);
    expect(hub.start().found.confirmed).toBe(landed);
    expect(hub.start("confirm").now.confirmed).toBe(true);
    expect(hub.records()).toHaveLength(3);
  }, 60_000);

test("a backup from before the first binding gets it from the log, and waits too", () => {
  using hub = installation();
  hub.start();
  const copy = hub.copy();
  hub.start("bind");
  expect(hub.restoreFrom(copy).found).toMatchObject({
    confirmed: false,
    record: { mode: "managed" },
  });
  expect(hub.start().found.confirmed).toBe(false);
  expect(hub.start("confirm").now.confirmed).toBe(true);
  // The next restore asks again.
  expect(hub.restoreFrom(hub.copy()).found.confirmed).toBe(false);
}, 60_000);

test("a merge from the dashboard waits while the store holds the repository back", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const change = { subject: SUBJECT, instanceId: "hub", actor: "operator" };
  expect((await hub.hub.bindSource(change)).ok).toBe(true);
  const requestId = await newWish(hub, headers, "held-back");
  const reserve = () =>
    signed({ step: "reserve", requestId, evidence: EVIDENCE });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "prepare" },
  });

  expect((await hub.hub.removeSource(change)).ok).toBe(true);
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
  expect((await reserve()).status).toBe(403);

  // The wish is kept, and goes on once the repository is bound again.
  expect((await hub.hub.bindSource(change)).ok).toBe(true);
  expect(await reserve()).toMatchObject({
    status: 200,
    payload: { step: "reserved" },
  });
});
