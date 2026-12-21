// The way back in a rolling upgrade, and what holds a move up: a transition of
// three steps with an edge in each direction between them.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { createRolloutCommands } from "../../../packages/hub/src/program/rollout-commands.ts";
import type { Transition } from "../../../packages/protocol/src/rolling-upgrade/index.ts";
import { reserveLaunch } from "../hub-enrollment-effects.ts";
import { hex } from "../hub-offer-fixture.ts";
import { revocationOf } from "./files-fixture.ts";
import {
  HOUR,
  installed,
  type Member,
  MINUTE,
  next,
  old,
  openRollout,
  operator,
} from "./hub-fixture.ts";

const ok = expect.objectContaining({ ok: true });
const refused = (reason: string) =>
  expect.objectContaining({
    code: "rollout-refused",
    reason: expect.stringContaining(reason),
  });

/** Baseline, the new Hub, and all the rest at once, with each way back. */
function short(transition: Transition): Transition {
  const [first] = transition.edges;
  assert(first);
  const edge = (fromStep: string, toStep: string, back = false) => ({
    ...first,
    fromStep,
    toStep,
    direction: back ? ("reverse" as const) : ("forward" as const),
    requiresHubHandover: fromStep === "baseline" || toStep === "baseline",
    requiresDrain: fromStep === "tools" || toStep === "tools",
  });
  return {
    ...transition,
    steps: transition.steps.filter(({ step }) =>
      ["baseline", "writer", "tools"].includes(step),
    ),
    edges: [
      edge("baseline", "writer"),
      edge("writer", "tools"),
      edge("tools", "writer", true),
      edge("writer", "baseline", true),
    ],
    evidence: { ...transition.evidence, reverseAgainstTargetState: true },
  };
}

/** A rollout whose Hub is on release B while its hosts are on release A. */
async function halfway() {
  const world = await openRollout({ edit: short });
  expect(await world.begin()).toEqual(ok);
  expect(await world.reserve("writer", [world.first])).toEqual(
    refused("replaces the Hub"),
  );
  expect(await world.prepare()).toEqual(ok);
  await world.replaceHub({ ...old, hub: next.hub });
  await world.present();
  async function permitted(member: Member, toStep: string, from = old) {
    expect(await world.reserve(toStep, [member])).toEqual(ok);
    const { rollout } = await member.hello(installed(from));
    assert(rollout?.reservation);
    const ask = {
      generation: rollout.generation,
      reservationId: rollout.reservation.reservationId,
    };
    return { ask, answer: await member.askSwitch(ask) };
  }
  return { world, permitted, ...world };
}

test("a host and the Hub go back by the edges that lead back", async () => {
  const { world, first, second, permitted, hub } = await halfway();
  await using _world = world;
  expect(await world.reserve("writer", [first])).toEqual(
    refused(`${first.hostId} is at writer already`),
  );
  expect((await permitted(first, "tools")).answer).toMatchObject({
    status: 200,
    permission: { packages: { plugins: { "claude-code": next.plugin } } },
  });
  // It may be installing now, and what comes back then is not known.
  expect(await world.prepare("baseline")).toEqual(
    refused("is about to switch"),
  );
  await first.hello(installed(next), "next");
  // Its new packages were never tested beside the first Hub.
  expect(await world.prepare("baseline")).toEqual(
    refused("was not tested beside the Hub of baseline"),
  );
  // Going back waits for no other host.
  expect((await permitted(first, "writer", next)).answer).toMatchObject({
    permission: { fromStep: "tools", packages: { harness: old.harness } },
  });
  await first.hello(installed(old), "next");
  expect(await world.prepare("baseline")).toEqual(ok);
  expect(await world.reserve("tools", [second])).toEqual(
    refused("a Hub handover is prepared"),
  );
  await world.replaceHub(old);
  expect(hub.hub.quarantine().active).toBe(false);
  expect(
    await hub.hub.finishRollout({
      ...operator,
      leave: [],
      compatible: new Set([old.dispatcher]),
    }),
  ).toMatchObject({ step: "baseline" });
});

test("no move leads to a package that was revoked since", async () => {
  const { world, first, permitted, release } = await halfway();
  await using _world = world;
  await permitted(first, "tools");
  await first.hello(installed(next), "next");
  const revoke = (sequence: number, digest: string) =>
    world.add(
      release.revocation(
        revocationOf(sequence, { componentDigests: [digest] }),
      ),
    );
  // Leaving a revoked package is the point, so only the way to one is closed.
  expect(await world.reserve("writer", [first])).toEqual(ok);
  const { rollout } = await first.hello(installed(next));
  expect(await revoke(1, old.harness)).toEqual(ok);
  assert(rollout?.reservation);
  expect(
    await first.askSwitch({
      generation: rollout.generation,
      reservationId: rollout.reservation.reservationId,
    }),
  ).toMatchObject({ status: 409 });
  await world.hub.hub.releaseSwitch({ ...operator, hostId: first.hostId });
  expect(await world.reserve("writer", [first])).toEqual(
    refused("revocation-1 names"),
  );
  expect(await revoke(2, old.hub)).toEqual(ok);
  expect(await world.prepare("baseline")).toEqual(
    refused("revocation-2 names"),
  );
});

test("a permission is not given while the Hub is being replaced or too late", async () => {
  const { world, first, second, permitted, scratch } = await halfway();
  await using _world = world;
  expect(await world.reserve("tools", [first])).toEqual(ok);
  const { rollout } = await first.hello(installed(old));
  assert(rollout?.reservation);
  const ask = {
    generation: rollout.generation,
    reservationId: rollout.reservation.reservationId,
  };
  expect(await world.prepare("baseline")).toEqual(ok);
  expect(await first.askSwitch(ask)).toMatchObject({
    status: 503,
    code: "hub-busy",
  });
  await world.hub.hub.abortHandover(operator);
  scratch.advance(HOUR);
  expect(await first.askSwitch(ask)).toMatchObject({ status: 409 });
  await world.present();

  // A process whose permission ran out may still be replaced by its installer.
  await permitted(second, "tools");
  scratch.advance(16 * MINUTE);
  expect(await second.hello(installed(old))).toMatchObject({
    rollout: { step: "writer", reservation: { toStep: "tools" } },
  });
  expect(
    await world.hub.hub.finishRollout({
      ...operator,
      leave: [],
      compatible: new Set([old.dispatcher]),
    }),
  ).toEqual(refused("is held by reservation"));
});

test("an effect without a known outcome holds the switch after its attempt", async () => {
  const { world, first, permitted, scratch, hub } = await halfway();
  await using _world = world;
  const { hostId, incarnation, grantRevision } = first.host.state.current();
  const launch = await reserveLaunch(
    hub.hub,
    { hostId, boot: incarnation, grantRevision },
    scratch.clock.now(),
    hex("d"),
    hub.pin.instanceId,
  );
  expect(await hub.hub.consumeEffect(launch)).toEqual(ok);
  expect(
    await hub.hub.recordWorkResult({
      hostId,
      id: "result",
      authorityGeneration: 1,
      nowMs: scratch.clock.now(),
      result: {
        workId: launch.workId,
        attempt: 1,
        leaseId: launch.leaseId,
        idempotencyKey: "result",
        resultKind: "terminal",
        outcome: "failed",
        evidenceRevision: 1,
        completedAtMs: scratch.clock.now(),
      },
    }),
  ).toEqual(ok);
  expect((await permitted(first, "tools")).answer).toMatchObject({
    status: 503,
  });
});

test("a Hub that no step lists starts no rollout", async () => {
  await using world = await openRollout();
  expect(await world.add(...world.files)).toEqual(ok);
  await world.replaceHub({ ...old, hub: old.app });
  expect(
    await world.hub.hub.startRollout({
      ...world.by,
      transitionId: world.transition.transitionId,
      approvedForMs: HOUR,
      maxUnavailable: 1,
    }),
  ).toEqual(refused("no step lists this Hub's package"));
});

test("a rollout ends on a Hub that none of its steps lists, and work goes on", async () => {
  await using world = await openRollout();
  const { first, second, hub } = world;
  expect(await world.begin()).toEqual(ok);
  // An urgent fix of the Hub, brought in the ordinary way.
  await world.replaceHub({ ...old, hub: old.app });
  const work = await world.offered(first, 1);
  expect(await work.claim()).toMatchObject({ code: "combination-refused" });
  const finish = (...leave: Member[]) =>
    hub.hub.finishRollout({
      ...operator,
      leave: leave.map(({ hostId }) => hostId),
      compatible: new Set([old.dispatcher]),
    });
  expect(await finish(first)).toEqual(
    refused("no step lists this Hub. Name every host with --leave"),
  );
  expect(await finish(first, second)).toEqual(ok);
  expect(await work.claim()).toEqual(ok);
  expect(await work.renew()).toMatchObject({
    value: [{ status: "renewed" }],
  });
});

test("a Hub that lost its release key says how the rollout under way ends", async () => {
  await using world = await openRollout();
  const without = createRolloutCommands(world.hub.hub, undefined, old.hub);
  const finish = () => without({ action: "finish", leave: [], ...operator });
  await expect(finish()).rejects.toThrow("takes part in no rollout");
  expect(await world.begin()).toEqual(ok);
  await expect(finish()).rejects.toThrow("put `rollout` back");
});
