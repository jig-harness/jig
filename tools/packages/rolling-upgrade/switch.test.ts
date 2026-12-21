// One host's switch in a rolling upgrade: who gets the permission, what it
// waits for, and how the next report settles it.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  installed,
  MINUTE,
  next,
  old,
  openRollout,
  operator,
} from "./hub-fixture.ts";

const ok = expect.objectContaining({ ok: true });
const newDispatcher = installed(old, { dispatcher: next.dispatcher });

/** A rollout whose Hub was replaced, with the first host reserved. */
async function reserved() {
  const world = await openRollout();
  const { first, second } = world;
  const job = await world.offered(first, 12);
  expect(await world.begin()).toEqual(ok);
  expect(await job.claim()).toEqual(ok);
  expect(await world.prepare()).toEqual(ok);
  await world.replaceHub({ ...old, hub: next.hub });
  await world.present();
  expect(await world.reserve("dispatcher", [first])).toEqual(ok);
  const { rollout } = await first.hello(installed(old));
  assert(rollout?.reservation);
  const ask = {
    generation: rollout.generation,
    reservationId: rollout.reservation.reservationId,
  };
  return { world, first, second, job, ask, reservation: rollout.reservation };
}

test("a permission waits for the host's work and is the same when asked again", async () => {
  const { world, first, second, job, ask, reservation } = await reserved();
  await using _world = world;
  expect(reservation).toMatchObject({ toStep: "dispatcher" });
  expect(await first.askSwitch(ask)).toMatchObject({
    status: 503,
    code: "hub-busy",
  });
  expect(await job.complete()).toEqual(ok);
  expect(
    await first.askSwitch({ ...ask, generation: ask.generation + 1 }),
  ).toMatchObject({ status: 409 });
  expect(await second.askSwitch(ask)).toMatchObject({ status: 409 });
  const given = await first.askSwitch(ask);
  expect(given).toMatchObject({
    status: 200,
    permission: { fromStep: "poller", toStep: "dispatcher" },
  });
  world.scratch.advance(MINUTE);
  const again = await first.askSwitch(ask);
  expect(again.permission?.permissionId).toBe(given.permission?.permissionId);
  expect(again.permission?.expiresAtMs).toBe(given.permission?.expiresAtMs);

  // A permitted host may be on its way, so the Hub is not replaced now.
  expect(await world.prepare()).not.toEqual(ok);
  expect(await first.hello(newDispatcher, "next")).toMatchObject({
    rollout: { step: "dispatcher", reservation: null },
  });
  expect(await first.askSwitch(ask)).toMatchObject({ status: 409 });
});

test("a host that comes back unchanged is free again once its permission ended", async () => {
  const { world, first, job, ask } = await reserved();
  await using _world = world;
  expect(await job.complete()).toEqual(ok);
  expect(await first.askSwitch(ask)).toMatchObject({ status: 200 });
  // Another process cannot take over the permission.
  expect(await first.hello(installed(old), "next")).toMatchObject({
    rollout: { reservation: { toStep: "dispatcher" } },
  });
  expect(await first.askSwitch(ask)).toMatchObject({ status: 409 });
  world.scratch.advance(15 * MINUTE);
  expect(world.status().installations).toContainEqual(
    expect.objectContaining({ hostId: first.hostId, state: "held" }),
  );
  expect(await first.hello(installed(old))).toMatchObject({
    rollout: { step: "poller", reservation: null },
  });
  await world.present();
  expect(await world.reserve("dispatcher", [first])).toEqual(ok);
});

test("a switch without a permission halts the rollout", async () => {
  const { world, first } = await reserved();
  await using _world = world;
  expect(await first.hello(newDispatcher, "next")).toMatchObject({
    status: 200,
  });
  expect(world.status()).toMatchObject({
    state: "halted",
    stoppedBecause: expect.stringContaining("without a permission"),
  });
});

test("a released reservation gives no permission", async () => {
  const { world, first, job, ask } = await reserved();
  await using _world = world;
  expect(await job.complete()).toEqual(ok);
  expect(
    await world.hub.hub.releaseSwitch({ ...operator, hostId: first.hostId }),
  ).toEqual(ok);
  expect(await first.askSwitch(ask)).toMatchObject({ status: 409 });
});
