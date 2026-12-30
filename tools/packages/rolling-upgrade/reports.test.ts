// What a host's report and its permission count for: only the process that
// serves now speaks for a host, packages change only with a permission, and a
// permission rests on what still holds when it is given.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { canonicalDigest } from "../../../packages/protocol/src/effect-journal.ts";
import { HUB_SCHEMA_VERSION } from "../../../packages/hub/src/storage/version.ts";
import { DAY, manifestOf, NOW, revocationOf } from "./files-fixture.ts";
import {
  HOUR,
  installed,
  MINUTE,
  next,
  old,
  openRollout,
  operator,
  rolloutRows,
} from "./hub-fixture.ts";

const ok = expect.objectContaining({ ok: true });
const newDispatcher = installed(old, { dispatcher: next.dispatcher });
const HALTED = {
  state: "halted",
  stoppedBecause: expect.stringContaining("without a permission"),
};

/** A rollout whose Hub was replaced, so that the dispatchers come next. */
async function started({ maxAgeMs = 30 * DAY, maxUnavailable = 1 } = {}) {
  const world = await openRollout();
  Object.assign(world.trust, { revocationMaxAgeMs: maxAgeMs });
  const { first } = world;
  expect(await world.begin(maxUnavailable)).toEqual(ok);
  expect(await world.prepare()).toEqual(ok);
  await world.replaceHub({ ...old, hub: next.hub });
  await world.present();
  /** Reserve the first host. What it then has to ask with. */
  const reserve = async (options?: { announcedPause: boolean }) => {
    expect(await world.reserve("dispatcher", [first], options)).toEqual(ok);
    const { rollout } = await first.hello(installed(old));
    assert(rollout?.reservation);
    return {
      generation: rollout.generation,
      reservationId: rollout.reservation.reservationId,
    };
  };
  return { world, first, reserve };
}

test("only the process that serves a host now says what the host runs", async () => {
  const { world, first } = await started();
  await using _world = world;
  const { incarnation } = first.host.state.current();
  await first.hello(installed(old), "next");
  const before = rolloutRows(world.hub.config.databasePath);
  expect(
    await world.hub.hub.reportPackages({
      hostId: first.hostId,
      boot: incarnation,
      installed: newDispatcher,
      compatible: new Set(),
    }),
  ).toMatchObject({ code: "incarnation-fenced" });
  expect(rolloutRows(world.hub.config.databasePath)).toEqual(before);
});

test("a host that changes its packages unasked halts the rollout, tested or not", async () => {
  const { world, first } = await started();
  await using _world = world;
  expect(await first.hello(installed(old), "next")).toMatchObject({
    status: 200,
  });
  expect(world.status()).toMatchObject({ state: "active" });
  expect(await first.hello(newDispatcher, "next")).toMatchObject({
    rollout: { step: "dispatcher" },
  });
  expect(world.status()).toMatchObject(HALTED);
});

test("a permission that was given up may still have been used", async () => {
  const { world, first, reserve } = await started();
  await using _world = world;
  expect(await first.askSwitch(await reserve())).toMatchObject({ status: 200 });
  world.scratch.advance(15 * MINUTE);
  expect(
    await world.hub.hub.releaseSwitch({ ...operator, hostId: first.hostId }),
  ).toEqual(ok);
  await first.hello(newDispatcher, "next");
  expect(world.status()).toMatchObject({ state: "active" });
  // It was one permission for one step, and for this host alone.
  await first.hello(installed(old), "next");
  expect(world.status()).toMatchObject(HALTED);
  const resume = () =>
    world.hub.hub.resumeRollout({
      ...{ ...operator, because: "looked at it", approvedForMs: DAY },
    });
  expect(await resume()).toEqual(ok);
  await world.second.hello(newDispatcher, "next");
  expect(world.status()).toMatchObject(HALTED);
});

test("a reservation without a permission allows no other packages", async () => {
  const { world, first, reserve } = await started();
  await using _world = world;
  await reserve();
  expect(
    await world.hub.hub.releaseSwitch({ ...operator, hostId: first.hostId }),
  ).toEqual(ok);
  await first.hello(newDispatcher, "next");
  expect(world.status()).toMatchObject(HALTED);
});

test("the first report of a host changes nothing", async () => {
  await using world = await openRollout();
  const { first, second, by, transition } = world;
  expect(await world.add(...world.files)).toEqual(ok);
  await first.hello(installed(old));
  await world.present(first);
  const { transitionId } = transition;
  expect(
    await world.hub.hub.startRollout({
      ...{ ...by, transitionId, approvedForMs: DAY, maxUnavailable: 2 },
    }),
  ).toEqual(ok);
  expect(await second.hello(installed(old), "next")).toMatchObject({
    rollout: { step: "baseline" },
  });
  expect(world.status()).toMatchObject({ state: "active" });
});

test("a process does not become another package while it runs", async () => {
  const { world, first, reserve } = await started();
  await using _world = world;
  expect(await first.askSwitch(await reserve())).toMatchObject({ status: 200 });
  await first.hello(newDispatcher);
  expect(world.status()).toMatchObject(HALTED);
});

test("a permission ends with the approval and with the last check of the revocations", async () => {
  const { world, first, reserve } = await started({ maxAgeMs: HOUR });
  await using _world = world;
  const ask = await reserve();
  const { scratch, hub } = world;
  const approve = (approvedForMs: number) =>
    hub.hub.resumeRollout({ ...operator, because: "go on", approvedForMs });
  scratch.advance(NOW + 50 * MINUTE - scratch.clock.now());
  await world.present();
  expect(await approve(5 * MINUTE)).toEqual(ok);
  expect((await first.askSwitch(ask)).permission?.expiresAtMs).toBe(
    NOW + 55 * MINUTE,
  );

  const other = await started({ maxAgeMs: HOUR });
  await using _other = other.world;
  const again = await other.reserve();
  other.world.scratch.advance(
    NOW + 50 * MINUTE - other.world.scratch.clock.now(),
  );
  await other.world.present();
  expect((await other.first.askSwitch(again)).permission?.expiresAtMs).toBe(
    NOW + HOUR,
  );
});

test("a host waits for its permission until another one serves, unless the pause was announced", async () => {
  const { world, first, reserve } = await started({ maxUnavailable: 2 });
  await using _world = world;
  const ask = await reserve();
  world.scratch.advance(3 * MINUTE);
  await world.present(first);
  expect(await first.askSwitch(ask)).toMatchObject({
    status: 503,
    code: "hub-busy",
  });
  await world.present();
  expect(await first.askSwitch(ask)).toMatchObject({ status: 200 });
  // What was given once is told again, whoever left since.
  world.scratch.advance(3 * MINUTE);
  await world.present(first);
  expect(await first.askSwitch(ask)).toMatchObject({ status: 200 });

  const alone = await started();
  await using _alone = alone.world;
  await alone.world.second.host.leave("decommission");
  const announced = await alone.reserve({ announcedPause: true });
  expect(await alone.first.askSwitch(announced)).toMatchObject({ status: 200 });
});

test("a handover that ran out holds nothing up", async () => {
  await using world = await openRollout();
  expect(await world.begin()).toEqual(ok);
  expect(await world.prepare()).toEqual(ok);
  const finish = () =>
    world.hub.hub.finishRollout({
      ...operator,
      leave: [],
      compatible: new Set([old.dispatcher]),
    });
  const held = { reason: "a Hub handover is prepared" };
  expect(await finish()).toMatchObject(held);
  expect(await world.reserve("dispatcher", [world.first])).toMatchObject(held);
  expect(world.status()).toMatchObject({ handover: "prepared" });
  world.scratch.advance(10 * MINUTE);
  await world.present();
  expect(world.status()).toMatchObject({ handover: null });
  expect(await world.reserve("dispatcher", [world.first])).toMatchObject({
    reason: expect.stringContaining("no edge leads"),
  });
  expect(await finish()).toMatchObject({ ok: true, step: "baseline" });
  // Nothing is left of it, so this Hub may change its package as always.
  await world.replaceHub({ ...old, hub: next.hub });
  expect(world.hub.hub.quarantine().active).toBe(false);
});

test("either hello keeps what the process runs, also before any rollout", async () => {
  await using world = await openRollout();
  const { first, second } = world;
  await first.hello(installed(old), "next");
  await second.host.restart();
  const kept = [first, second].map(({ hostId, host }) => {
    using db = new Database(world.hub.config.databasePath, { readonly: true });
    const row = db
      .query<{ body: string }, [string, string]>(
        `SELECT body FROM event_record WHERE p='directory' AND family='host-packages'
          AND entity=? AND binding=? ORDER BY revision DESC`,
      )
      .get(hostId, host.state.current().incarnation);
    return row && JSON.parse(row.body);
  });
  expect(kept).toEqual([
    { version: 1, packages: installed(old) },
    { version: 1, packages: { dispatcher: old.dispatcher } },
  ]);
  expect(rolloutRows(world.hub.config.databasePath)).toMatchObject({
    rollout_inventory: [],
  });
});

test("a revoked dispatcher cannot come back with the older hello", async () => {
  await using world = await openRollout();
  const { second, release, files } = world;
  expect(await world.add(...files)).toEqual(ok);
  await second.host.restart();
  const revocation = revocationOf(1, { componentDigests: [old.dispatcher] });
  expect(await world.add(release.revocation(revocation))).toEqual(ok);
  await expect(second.host.restart()).rejects.toMatchObject({
    code: "version-incompatible",
  });
});

test("nor can a dispatcher whose every release is revoked", async () => {
  await using world = await openRollout();
  const { second, release, files, transition } = world;
  const { sourceManifestDigest, targetManifestDigest } = transition;
  // A release that changed other packages lists the same dispatcher.
  const { dispatcher } = old;
  const later = manifestOf({ ...next, dispatcher }, 3, HUB_SCHEMA_VERSION);
  const revoke = (sequence: number, manifest: string) =>
    world.add(
      release.revocation(
        revocationOf(sequence, { manifestDigests: [manifest] }),
      ),
    );
  // No release that the Hub knows lists it yet.
  expect(await revoke(1, `sha256:${"9".repeat(64)}`)).toEqual(ok);
  await second.host.restart();
  // Without its freshness statement, which names no revocation.
  expect(await world.add(files[0], files[1])).toEqual(ok);
  // The release that it does not belong to says nothing about it.
  expect(await revoke(2, targetManifestDigest)).toEqual(ok);
  await second.host.restart();
  expect(await world.add(release.manifest(later))).toEqual(ok);
  expect(await revoke(3, sourceManifestDigest)).toEqual(ok);
  await second.host.restart();
  expect(await revoke(4, canonicalDigest(later))).toEqual(ok);
  await expect(second.host.restart()).rejects.toMatchObject({
    code: "version-incompatible",
  });
});

test("a host asks again when the rollout ended during its hello", async () => {
  await using world = await openRollout();
  using known = spyOn(world.hub.hub, "knowsDispatcher").mockReturnValue(true);
  expect(await world.first.hello(newDispatcher, "next")).toMatchObject({
    status: 503,
    code: "hub-busy",
  });
  expect(known).toHaveBeenCalledTimes(1);
});
