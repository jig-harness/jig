// What ends the authority of packages that work together only during a rollout,
// and the command that lets work go on after each of them.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { DAY, NOW, revocationOf } from "./files-fixture.ts";
import {
  HOUR,
  installed,
  type Member,
  MINUTE,
  next,
  old,
  openRollout,
  operator,
  rolloutRows,
  type World,
} from "./hub-fixture.ts";

const ok = expect.objectContaining({ ok: true });
const notTested = { ok: false, code: "combination-refused" } as const;
const renewed = { value: [{ status: "renewed" }] };
const stale = { value: [{ status: "grant-stale" }] };

/** End the rollout and leave these hosts where they are. */
const finish = ({ hub }: World, ...left: readonly Member[]) =>
  hub.hub.finishRollout({
    ...operator,
    leave: left.map(({ hostId }) => hostId),
    compatible: new Set([old.dispatcher]),
  });

/** A rollout whose Hub is new while the first host works with old packages. */
async function mixed(maxAgeMs = 30 * DAY) {
  const world = await openRollout();
  Object.assign(world.trust, { revocationMaxAgeMs: maxAgeMs });
  const { first } = world;
  const job = await world.offered(first, 12);
  expect(await world.begin()).toEqual(ok);
  expect(await job.claim()).toEqual(ok);
  expect(await world.prepare()).toEqual(ok);
  await world.replaceHub({ ...old, hub: next.hub });
  await world.present();
  expect(await job.renew()).toMatchObject(renewed);
  return { world, job };
}

/** An attempt that began a minute before `endMs`, when that moment comes. */
async function workUntil({ scratch, ...world }: World, endMs: number) {
  const { now } = scratch.clock;
  scratch.advance(endMs - MINUTE - now());
  const job = await world.offered(world.first, 15);
  expect(await job.claim()).toEqual(ok);
  scratch.advance(endMs - 1 - now());
  expect(await job.renew()).toMatchObject(renewed);
  scratch.advance(1);
  return job;
}

test("a mixture stops when its transition or a release of it is revoked", async () => {
  for (const named of [
    { transitionIds: ["transition-2"] },
    { manifestDigests: ["source"] },
    { manifestDigests: ["target"] },
  ]) {
    const { world, job } = await mixed();
    await using _world = world;
    const { first, second, transition, release } = world;
    const digests = {
      source: transition.sourceManifestDigest,
      target: transition.targetManifestDigest,
    };
    const revocation = revocationOf(1, {
      ...named,
      ...("manifestDigests" in named && named.manifestDigests
        ? {
            manifestDigests: named.manifestDigests.map(
              (name) => digests[name as keyof typeof digests],
            ),
          }
        : {}),
    });
    expect(await world.add(release.revocation(revocation))).toEqual(ok);
    const later = await world.offered(first, 13);
    expect(await job.renew()).toMatchObject(stale);
    expect(await later.claim()).toEqual(notTested);
    expect(world.status().installations[0]).toMatchObject({
      state: "revoked",
    });
    // What the attempt did is still recorded.
    expect(await job.complete()).toEqual(ok);
    expect(await finish(world, first, second)).toEqual(ok);
    expect(await later.claim()).toEqual(ok);
  }
});

test("a revoked release stops the hosts that run all of it, and no others", async () => {
  await using world = await openRollout();
  const { first, second, transition, release } = world;
  const job = await world.offered(first, 12);
  const later = await world.offered(first, 13);
  expect(await world.begin()).toEqual(ok);
  expect(await job.claim()).toEqual(ok);
  const revoke = (sequence: number, digest: string) =>
    world.add(
      release.revocation(revocationOf(sequence, { manifestDigests: [digest] })),
    );
  expect(await revoke(1, transition.targetManifestDigest)).toEqual(ok);
  expect(world.status()).toMatchObject({ state: "halted" });
  expect(await job.renew()).toMatchObject(renewed);
  expect(await later.claim()).toEqual(ok);

  expect(await revoke(2, transition.sourceManifestDigest)).toEqual(ok);
  expect(await job.renew()).toMatchObject(stale);
  // The rule holds without a rollout too.
  expect(await finish(world)).toMatchObject({ step: "baseline" });
  expect(await job.renew()).toMatchObject(stale);
  await second.hello(installed(old, { harness: next.harness }));
  expect(await (await world.offered(second, 14)).claim()).toEqual(ok);
});

test("a mixture ends with its transition, and finish lets its hosts go on", async () => {
  const { world, job: early } = await mixed();
  await using _world = world;
  const { first, second, transition } = world;
  expect(await early.complete()).toEqual(ok);
  const job = await workUntil(world, transition.expiresAtMs);
  const later = await world.offered(first, 13);
  expect(await job.renew()).toMatchObject(stale);
  expect(await later.claim()).toEqual(notTested);
  expect(world.status().nextAction).toContain("with --leave");
  expect(await job.complete()).toEqual(ok);
  await world.present();
  expect(await finish(world, first, second)).toEqual(ok);
  const after = await world.offered(first, 14);
  expect(await after.claim()).toEqual(ok);
  expect(await after.renew()).toMatchObject(renewed);
});

test("a check of the revocations that got too old stops work until a newer one", async () => {
  const { world, job: early } = await mixed(HOUR);
  await using _world = world;
  const { first, release } = world;
  expect(await early.complete()).toEqual(ok);
  const job = await workUntil(world, NOW + HOUR);
  const later = await world.offered(first, 13);
  expect(await job.renew()).toMatchObject(stale);
  expect(await later.claim()).toEqual(notTested);
  expect(world.status().nextAction).toContain("newer freshness statement");
  expect(await world.add(release.freshness([], NOW + HOUR))).toEqual(ok);
  expect(await job.renew()).toMatchObject(renewed);
  expect(await later.claim()).toEqual(ok);
});

test("a whole release only takes no new work once the time is over", async () => {
  await using world = await openRollout();
  const { first, transition } = world;
  expect(await world.begin()).toEqual(ok);
  const job = await workUntil(world, transition.expiresAtMs);
  expect(await job.renew()).toMatchObject(renewed);
  const later = await world.offered(first, 13);
  expect(await later.claim()).toEqual(notTested);
  await world.present();
  expect(await finish(world)).toMatchObject({ step: "baseline" });
  expect(await later.claim()).toEqual(ok);
});

test("a permitted host takes no work and keeps its place while it may switch", async () => {
  const { world, job } = await mixed();
  await using _world = world;
  const { first, second, hub, scratch } = world;
  expect(await job.complete()).toEqual(ok);
  const later = await world.offered(first, 13);
  expect(await world.reserve("dispatcher", [first])).toEqual(ok);
  // A reservation alone stops nothing.
  const between = await world.offered(first, 16);
  expect(await between.claim()).toEqual(ok);
  expect(await between.complete()).toEqual(ok);
  const { rollout } = await first.hello(installed(old));
  assert(rollout?.reservation);
  expect(
    await first.askSwitch({
      generation: rollout.generation,
      reservationId: rollout.reservation.reservationId,
    }),
  ).toMatchObject({ status: 200 });
  const release = () =>
    hub.hub.releaseSwitch({ ...operator, hostId: first.hostId });
  expect(await later.claim()).toEqual(notTested);
  expect(await (await world.offered(second, 17)).claim()).toEqual(ok);
  expect(await release()).toMatchObject({
    code: "rollout-refused",
    reason: expect.stringContaining("may still switch until"),
  });
  scratch.advance(15 * MINUTE);
  const after = await world.offered(first, 14);
  expect(await after.claim()).toEqual(ok);
  expect(await release()).toEqual(ok);
});

test("a report before the first signed file stores nothing", async () => {
  await using world = await openRollout();
  const { first, hub, files } = world;
  const inventory = () =>
    rolloutRows(hub.config.databasePath).rollout_inventory;
  expect(await first.hello(installed(old))).toMatchObject({
    status: 200,
    rollout: { generation: 0, step: null },
  });
  expect(Object.values(rolloutRows(hub.config.databasePath)).flat()).toEqual(
    [],
  );
  expect(await world.add(...files)).toEqual(ok);
  await first.hello(installed(old));
  expect(inventory()).toHaveLength(1);
});
