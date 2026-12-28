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
import {
  offeredSources,
  sourceId,
} from "../../packages/hub/src/storage/source-bindings.ts";
import { targetKey } from "../../packages/hub/src/storage/work.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  configuredPublisher,
  EVIDENCE,
  newWish,
  publisherPoll,
} from "./hub-merge-fixture.ts";
import { hubFiles } from "./hub-restore-fixture.ts";
import { type Action, PLACES, SUBJECT } from "./hub-store-bindings-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { claim, ISSUE, openOffers } from "./hub-offers-fixture.ts";
import { openWork, storeWork } from "./hub-work-fixture.ts";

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

async function expectLinked(records: readonly ModeRecord[]) {
  for (const [index, record] of records.entries()) {
    const before = records[index - 1];
    expect(record.priorDigest).toBe(
      before ? await sha256Hex(serializeModeRecord(before)) : null,
    );
  }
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
    expect(hub.records()).toHaveLength(3);
    await expectLinked(hub.records());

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

for (const place of PLACES)
  test(`a move into a registry or back that a kill leaves ${place} has one place that answers`, async () => {
    using hub = installation();
    const landed = place !== "unlogged";
    hub.start("bind");
    hub.start("to-registry", place);
    expect(hub.start().found.inRegistry).toBe(landed ? true : undefined);
    expect(hub.start("to-registry").outcome).toEqual({
      ok: true,
      changed: !landed,
    });
    // From here on the store takes no decision for the owner.
    for (const action of ["bind", "remove", "confirm"] as const)
      expect(hub.start(action).outcome).toEqual({
        ok: false,
        code: "person-required",
      });
    expect(hub.records()).toHaveLength(1);
    // A restore does not bring the store's answer back.
    expect(hub.restoreFrom(hub.copy()).found.inRegistry).toBe(true);

    // The way back brings the registry's later versions with the answer.
    hub.start("from-registry", place);
    expect(hub.start().found.inRegistry).toBe(landed ? undefined : true);
    expect(hub.records()).toHaveLength(landed ? 3 : 1);
    if (!landed) hub.start("from-registry");
    expect(hub.start().found).toMatchObject({
      confirmed: true,
      record: { mode: "managed", authorityGeneration: 3 },
    });
    await expectLinked(hub.records());
    // A backup from before a move gets it from the log.
    const copy = hub.copy();
    hub.start("to-registry");
    expect(hub.restoreFrom(copy).found.inRegistry).toBe(true);
  }, 60_000);

for (const place of PLACES)
  test(`a give-back that a kill leaves ${place} goes on where it stopped`, () => {
    using hub = installation();
    const landed = place !== "unlogged";
    hub.start("bind");
    hub.start("give-back", place);
    expect(hub.start().found.giveBack).toBe(landed ? "giving-back" : undefined);
    expect(hub.start("give-back").outcome).toEqual({
      ok: true,
      changed: !landed,
    });
    hub.start("call-off", place);
    expect(hub.start().found.giveBack).toBe(landed ? undefined : "giving-back");
    hub.start("give-back");
    hub.start("remove", place);
    expect(hub.start().found.giveBack).toBe(
      landed ? "given-back" : "giving-back",
    );
    if (!landed) hub.start("remove");
    expect(hub.restoreFrom(hub.copy()).found.giveBack).toBe("given-back");
    hub.start("confirm");
    hub.start("bind", place);
    expect(hub.start().found.giveBack).toBe(landed ? undefined : "given-back");
    // The mark adds no version to what a registry would take over.
    expect(hub.records()).toHaveLength(landed ? 3 : 2);
  }, 60_000);

for (const place of PLACES)
  test(`another Hub's pull request that a kill leaves ${place} stops the source once it is known`, () => {
    using hub = installation();
    const landed = place !== "unlogged";
    hub.start("bind");
    hub.start("other-hub", place);
    expect(hub.start().found.otherHub).toBe(landed ? "hub-b" : undefined);
    expect(hub.start("other-hub").now.otherHub).toBe("hub-b");
    for (const action of ["bind", "to-registry"] as const)
      expect(hub.start(action).outcome).toEqual({
        ok: false,
        code: "person-required",
      });
    hub.start("confirm", place);
    expect(hub.start().found.otherHub).toBe(landed ? undefined : "hub-b");
    expect(hub.start("confirm").now).toMatchObject({ confirmed: true });
    expect(hub.records()).toHaveLength(1);
  }, 60_000);

test("only a pull request from after the binding and the last word of the operator counts", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const change = { subject: SUBJECT, instanceId: "hub", actor: "operator" };
  const other = { ...SUBJECT, repoId: "1002" };
  const boundAt = (subject: typeof SUBJECT) =>
    hub.hub.storedSource(subject, hub.hub.fence.recoveryEpoch)?.record
      ?.updatedAtMs ?? 0;
  const seen = async (subject: typeof SUBJECT, openedAtMs: number) => {
    await hub.hub.noteOtherHub({ subject, instanceId: "hub-b", openedAtMs });
    return hub.hub.storedSource(subject, hub.hub.fence.recoveryEpoch)?.otherHub;
  };
  // This store does not bind it, so it says nothing of it.
  expect(await seen(SUBJECT, Number.MAX_SAFE_INTEGER)).toBeUndefined();
  await hub.hub.bindSource(change);
  const first = boundAt(SUBJECT);
  scratch.advance(60_000);
  await hub.hub.bindSource({ ...change, subject: other });
  const second = boundAt(other);
  expect(second).toBeGreaterThan(first);

  expect(await seen(SUBJECT, first)).toBeUndefined();
  expect(await seen(other, first + 1)).toBeUndefined();
  scratch.advance(60_000);
  expect(await seen(other, second + 1)).toBe("hub-b");
  // The one source stops, and the time that counts for the other one stays.
  expect(await seen(SUBJECT, first)).toBeUndefined();
  expect(await seen(SUBJECT, first + 1)).toBe("hub-b");
  // The binding can be ended while it waits, and confirming ends the wait.
  expect((await hub.hub.removeSource(change)).ok).toBe(true);
  scratch.advance(60_000);
  await hub.hub.confirmSourceOwner(SUBJECT, "operator");
  expect(await seen(other, second + 1)).toBeUndefined();
  // Each word of the operator counts from its own time.
  scratch.advance(60_000);
  const spoken = scratch.clock.now();
  await hub.hub.confirmSourceOwner(SUBJECT, "operator");
  expect(await seen(other, spoken - 1)).toBeUndefined();
  expect(await seen(other, spoken + 1)).toBe("hub-b");
});

test("a named registry that decided for itself keeps the store from answering again", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { hub: storage } = hub;
  const change = { subject: SUBJECT, instanceId: "hub", actor: "operator" };
  const stored = () =>
    storage.storedSource(SUBJECT, storage.fence.recoveryEpoch);
  const says = async (
    authorityGeneration: number,
    pinnedInstanceId?: string,
    record?: ModeRecord,
  ) => {
    const facts = {
      subject: SUBJECT,
      authorityGeneration,
      ...(record ? { record } : {}),
      head: "a".repeat(40),
      verifiedAtMs: 1,
    };
    await storage.noteRegistry(
      pinnedInstanceId
        ? { ...facts, mode: "managed", pinnedInstanceId }
        : { ...facts, mode: "unmanaged", proof: "explicit-record" },
    );
    return stored()?.inRegistry;
  };
  // An owner that this store does not know has nothing to keep back.
  expect(await says(1, "hub-b")).toBeUndefined();
  expect(stored()).toBeUndefined();
  await storage.bindSource(change);
  // A registry without a version, or with one from here, decided nothing new.
  expect(await says(0)).toBeUndefined();
  const [bound] = storage.storedHistories(SUBJECT)[0]?.records ?? [];
  if (!bound) throw new HubFixtureError("nothing is bound");
  expect(await says(1, "hub", bound)).toBeUndefined();
  // The same Hub at the same generation, in a history that began elsewhere.
  expect(
    await says(1, "hub", { ...bound, updatedAtMs: bound.updatedAtMs + 1 }),
  ).toBe(true);

  // An append-only registry without a version bound the source to nobody.
  const back = (records: readonly ModeRecord[]) =>
    storage.moveFromRegistry([{ subject: SUBJECT, records }], "operator");
  expect((await back([])).ok).toBe(true);
  expect(stored()).toMatchObject({ record: { authorityGeneration: 1 } });
  expect(await says(2)).toBe(true);
  const [first] = storage.storedHistories(SUBJECT)[0]?.records ?? [];
  if (!first) throw new HubFixtureError("nothing is bound");
  expect(await back([{ ...first, pinnedInstanceId: "hub-b" }])).toMatchObject({
    ok: false,
    code: "stale-revision",
  });
  expect(stored()?.inRegistry).toBe(true);
});

test("an offer from before another Hub was seen is not claimed", async () => {
  await using offers = await openOffers();
  const { hub, dispatch } = offers;
  await offers.join();
  const subject = {
    kind: "repository",
    forgeId: FORGE,
    ownerId: "9001",
    repoId: String(REPO_ID),
  } as const;
  await hub.hub.bindSource({ subject, instanceId: "hub", actor: "operator" });
  const { cursor } = await offers.feed.poll(null);
  await dispatch();
  const served = await offers.feed.poll(cursor);
  await hub.hub.noteOtherHub({
    subject,
    instanceId: "hub-b",
    openedAtMs: Number.MAX_SAFE_INTEGER,
  });
  expect(await claim(offers, served)).toMatchObject({
    ok: false,
    code: "work-unavailable",
  });
  await hub.hub.confirmSourceOwner(subject, "operator");
  expect(await claim(offers, served, "later")).toMatchObject({ ok: true });
});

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
  // A restore that nobody has confirmed holds it back just the same.
  const inEpoch = (epoch: number) =>
    storeWork(hub, (db) => {
      db.run(
        "UPDATE event_record SET body=json_set(body,'$.recoveryEpoch',?) WHERE family='source-owner'",
        [epoch],
      );
    });
  inEpoch(hub.hub.fence.recoveryEpoch - 1);
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
  expect((await reserve()).status).toBe(403);
  inEpoch(hub.hub.fence.recoveryEpoch);

  // From the reservation to the outcome the binding stays, because GitHub may
  // merge at any moment between them.
  const open = { ok: false, code: "exclusive-target-conflict" } as const;
  const reserved = await reserve();
  expect(reserved).toMatchObject({
    status: 200,
    payload: { step: "reserved" },
  });
  expect(await hub.hub.removeSource(change)).toEqual(open);
  const { reservation } = reserved.payload as { reservation: string };
  expect(
    await signed({
      step: "consume",
      requestId,
      evidence: EVIDENCE,
      reservation,
    }),
  ).toMatchObject({ status: 200, payload: { step: "admitted" } });
  scratch.advance(3_600_000);
  expect(await hub.hub.removeSource(change)).toEqual(open);
  expect(
    await signed({
      step: "settle",
      requestId,
      reservation,
      outcome: { kind: "merged", mergeCommitSha: "c".repeat(40) },
    }),
  ).toMatchObject({ status: 200 });
  expect((await hub.hub.removeSource(change)).ok).toBe(true);
});

test("an offer decided after the binding ended is refused, whatever was found before", async () => {
  await using offers = await openOffers();
  const { hub, dispatch } = offers;
  await offers.join();
  const subject = {
    kind: "repository",
    forgeId: FORGE,
    ownerId: "9001",
    repoId: String(REPO_ID),
  } as const;
  const change = { subject, instanceId: "hub", actor: "operator" };
  expect((await hub.hub.bindSource(change)).ok).toBe(true);
  const removedFirst = {
    ...hub.hub,
    offerWork: async (...[terms]: Parameters<typeof hub.hub.offerWork>) => {
      await hub.hub.removeSource(change);
      return await hub.hub.offerWork(terms);
    },
  };
  await expect(dispatch(ISSUE, {}, removedFirst)).rejects.toMatchObject({
    code: "recovery-paused",
  });
  expect((await hub.hub.bindSource(change)).ok).toBe(true);
  // A team of the same ID that is not bound any more is another source.
  const team = {
    ...change,
    subject: {
      kind: "tracker",
      trackerInstanceId: "tracker-1",
      trackerNamespace: String(REPO_ID),
    },
  } as const;
  expect((await hub.hub.bindSource(team)).ok).toBe(true);
  expect((await hub.hub.removeSource(team)).ok).toBe(true);
  await dispatch();
  // The offer is open now, so it is the removal that has to wait.
  expect(await hub.hub.removeSource(change)).toMatchObject({ ok: false });
});

test("an offer from before a restore cannot be claimed until its owner is confirmed", async () => {
  await using offers = await openOffers();
  const { hub, feed, dispatch } = offers;
  await offers.join();
  const subject = {
    kind: "repository",
    forgeId: FORGE,
    ownerId: "9001",
    repoId: String(REPO_ID),
  } as const;
  const change = { subject, instanceId: "hub", actor: "operator" };
  expect((await hub.hub.bindSource(change)).ok).toBe(true);
  await dispatch();
  const served = await feed.poll(null);
  // The offer outlives the quarantine of a restore, which is shorter.
  storeWork(hub, (db) => {
    db.run(
      "UPDATE event_record SET body=json_set(body,'$.recoveryEpoch',?) WHERE family='source-owner'",
      [hub.hub.fence.recoveryEpoch - 1],
    );
  });
  expect(await claim(offers, served)).toEqual({
    ok: false,
    code: "work-unavailable",
  });
  expect((await hub.hub.confirmSourceOwner(subject, "operator")).ok).toBe(true);
  expect(await claim(offers, served)).toMatchObject({ ok: true });
});

test("a clock that went back gives a removal that a registry accepts", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const change = { subject: SUBJECT, instanceId: "hub", actor: "operator" };
  await hub.hub.bindSource(change);
  scratch.advance(-60_000);
  expect((await hub.hub.removeSource(change)).ok).toBe(true);
  const { record } =
    hub.hub.storedSource(SUBJECT, hub.hub.fence.recoveryEpoch) ?? {};
  expect(record?.drainedRemoval?.drainedAtMs).toBe(record?.updatedAtMs);
});

test("a claim is held by every repository and team that its offer concerns", () => {
  const branch = targetKey({
    kind: "branch",
    sourceInstanceId: FORGE,
    repositoryId: "1001",
    ref: "refs/heads/jig/issue-1-1",
  });
  const issue = "issue:tracker-1:team-1:lin-1";
  const [repository, team] = [
    sourceId(FORGE, "1001"),
    sourceId("tracker-1", "team-1"),
  ];
  expect(offeredSources([issue], [branch]).toSorted()).toEqual(
    [repository, team].toSorted(),
  );
  // A follow-up is work on the pull request, and settles the team's issue.
  expect(
    offeredSources([`pull:${FORGE}:1001:7`, issue], []).toSorted(),
  ).toEqual([repository, team].toSorted());
});
