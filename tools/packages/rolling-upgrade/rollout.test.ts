// A rolling upgrade from the administrator's first command to the last one, on
// a whole Hub with two hosts: what each decision lets through and what it stops.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { DAY, releaseKey, revocationOf } from "./files-fixture.ts";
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
const refused = (reason: string) =>
  expect.objectContaining({
    code: "rollout-refused",
    reason: expect.stringContaining(reason),
  });
const notTested = { ok: false, code: "combination-refused" } as const;

/** The dispatcher of release B on a host that otherwise runs release A. */
const newDispatcher = installed(old, { dispatcher: next.dispatcher });
const newHarness = { ...newDispatcher, harness: next.harness };

/** Go to `toStep` as a host does: ask, install, start and say hello. */
async function move(
  world: World,
  member: Member,
  toStep: string,
  packages: Parameters<Member["hello"]>[0],
) {
  expect(await world.reserve(toStep, [member])).toEqual(ok);
  const [reservation] = [(await member.hello(present(member))).rollout];
  assert(reservation?.reservation);
  const { permission } = await member.askSwitch({
    generation: reservation.generation,
    reservationId: reservation.reservation.reservationId,
  });
  assert(permission);
  const moved = await member.hello(packages, "next");
  running.set(member, packages);
  return { permission, moved };
}
const running = new Map<Member, Parameters<Member["hello"]>[0]>();
const present = (member: Member) => running.get(member) ?? installed(old);

/** One host works on a job of the new step while time passes. */
async function observe(world: World, member: Member, item: number) {
  const job = await world.offered(member, item);
  expect(await job.claim()).toEqual(ok);
  expect(await job.complete()).toEqual(ok);
  world.scratch.advance(16 * MINUTE);
  await world.present();
}

test("a Hub without a release key does and stores what it did before", async () => {
  await using world = await openRollout({ rollout: false });
  const { first, hub } = world;
  expect(await first.hello(installed(old))).toMatchObject({ status: 426 });
  expect(
    await first.askSwitch({ reservationId: "a".repeat(32), generation: 1 }),
  ).toMatchObject({ status: 404 });
  const job = await world.offered(first, 12);
  expect(await job.claim()).toEqual(ok);
  expect(await job.renew()).toMatchObject({ value: [{ status: "renewed" }] });
  expect(await job.complete()).toEqual(ok);
  await hub.restart();
  expect(hub.hub.rolloutSnapshot()).toBeUndefined();
  const rows = Object.values(rolloutRows(hub.config.databasePath));
  expect(rows).toHaveLength(8);
  expect(rows.flat()).toEqual([]);
});

test("a fleet moves to the next release while it works", async () => {
  await using world = await openRollout();
  const { first, second, hub, scratch } = world;
  expect(await world.begin()).toEqual(ok);
  expect(world.status()).toMatchObject({
    state: "active",
    hub: { digest: old.hub, step: "baseline" },
    unavailable: 0,
  });

  // The Hub goes first. Work goes on under it, and nothing waits afterwards.
  const running = await world.offered(second, 12);
  expect(await running.claim()).toEqual(ok);
  expect(await world.reserve("dispatcher", [first])).toEqual(
    refused("no edge leads"),
  );
  expect(await world.prepare()).toEqual(ok);
  scratch.advance(5_000);
  await world.replaceHub({ ...old, hub: next.hub });
  expect(hub.hub.quarantine().active).toBe(false);
  expect(await running.renew()).toMatchObject({
    value: [{ status: "renewed" }],
  });
  expect(world.status()).toMatchObject({
    state: "active",
    hub: { digest: next.hub },
  });
  await world.present();

  // The first host goes alone, once it holds no work.
  const { permission, moved } = await move(
    world,
    first,
    "dispatcher",
    newDispatcher,
  );
  expect(permission.packages).toMatchObject({
    dispatcher: next.dispatcher,
    harness: old.harness,
  });
  expect(moved.rollout).toMatchObject({
    step: "dispatcher",
    reservation: null,
  });
  expect(await world.reserve("dispatcher", [second])).toEqual(
    refused("is watched until"),
  );
  scratch.advance(4 * MINUTE);
  expect(await running.complete()).toEqual(ok);
  scratch.advance(12 * MINUTE);
  await world.present();
  expect(await world.reserve("dispatcher", [second])).toEqual(
    refused("has not completed a job since"),
  );
  await observe(world, first, 13);
  await move(world, second, "dispatcher", newDispatcher);

  await move(world, first, "harness", newHarness);
  await observe(world, first, 14);
  await move(world, second, "harness", newHarness);
  await move(world, first, "tools", installed(next));
  await observe(world, first, 15);
  expect(world.status()).toMatchObject({ upgraded: 1 });
  const finish = (leave: string[], compatible: string[]) =>
    hub.hub.finishRollout({
      ...operator,
      leave,
      compatible: new Set(compatible),
    });
  const both = [old.dispatcher, next.dispatcher];
  expect(await finish([], both)).toEqual(
    refused(`not at tools yet: ${second.hostId}`),
  );
  await move(world, second, "tools", installed(next));

  // Afterwards the configuration alone says which dispatchers may sign in.
  expect(await finish([], [old.dispatcher])).toEqual(
    refused("compatiblePackageDigests"),
  );
  expect(await finish([], both)).toMatchObject({ step: "tools" });
  expect(world.status()).toMatchObject({ state: "idle", transitionId: null });
  expect(hub.hub.rolloutAudit(50).map(({ action }) => action)).toEqual([
    "finish",
    ...Array.from({ length: 6 }, () => ["settle", "permit", "reserve"]).flat(),
    "hub-start",
    "prepare-handover",
    "start",
    "add",
  ]);
});

test("work starts only beside packages that were tested together", async () => {
  await using world = await openRollout();
  const { first, second, scratch } = world;
  const [held, late, other] = [
    await world.offered(first, 12),
    await world.offered(first, 13),
    await world.offered(second, 14),
  ];
  expect(await world.begin()).toEqual(ok);
  expect(await held.claim()).toEqual(ok);

  // This process runs a harness that no step lists beside its dispatcher.
  expect(
    await first.hello(installed(old, { harness: next.harness })),
  ).toMatchObject({ status: 200, rollout: { step: null, selection: null } });
  expect(world.status().installations[0]).toMatchObject({ state: "unlisted" });
  expect(await late.claim()).toEqual(notTested);
  expect(await held.renew()).toMatchObject({
    value: [{ status: "grant-stale" }],
  });
  expect(await other.claim()).toEqual(ok);
  const { platform: _platform, ...packages } = installed(old);
  expect(await first.hello(installed(old))).toMatchObject({
    rollout: {
      step: "baseline",
      selection: {
        transitionId: world.transition.transitionId,
        targetManifestDigest: world.transition.targetManifestDigest,
        packages,
      },
    },
  });
  expect(await held.renew()).toMatchObject({ value: [{ status: "renewed" }] });

  // Another platform was not tested, whatever the packages.
  await first.hello(installed(old, { platform: "darwin-arm64" }));
  expect(await late.claim()).toEqual(notTested);

  // A dispatcher that no release lists is refused before it replaces this one.
  const { incarnation } = first.host.state.current();
  const unknown = installed(old, { dispatcher: `sha256:${"9".repeat(64)}` });
  expect(await first.hello(unknown, "next")).toMatchObject({ status: 426 });
  await first.hello(installed(old));
  expect(first.host.state.current().incarnation).toBe(incarnation);

  // Both versions of the hello must name the same dispatcher.
  expect(
    await first.hello(installed(old), "same", next.dispatcher),
  ).toMatchObject({ status: 426 });

  // Version 1 of the hello says nothing about the new process.
  await second.host.restart();
  const unreported = await world.offered(second, 15);
  expect(await unreported.claim()).toEqual(notTested);

  // When the transition ends, work goes on and none begins.
  scratch.advance(7 * DAY);
  const ended = await world.offered(first, 16);
  expect(await ended.claim()).toEqual(notTested);
});

test("a revocation stops the packages that it names with the next request", async () => {
  await using world = await openRollout();
  const { first, hub, release } = world;
  const job = await world.offered(first, 12);
  const later = await world.offered(first, 13);
  expect(await world.begin()).toEqual(ok);
  expect(await job.claim()).toEqual(ok);
  const revocation = revocationOf(1, { componentDigests: [old.harness] });
  const signed = release.revocation(revocation);
  // The complete list needs the revocation itself, so neither is kept alone.
  expect(await world.add(release.freshness([revocation]))).toEqual(
    refused("incomplete-evidence"),
  );
  expect(await world.add(release.freshness([revocation]), signed)).toEqual(ok);
  expect(await job.renew()).toMatchObject({
    value: [{ status: "grant-stale" }],
  });
  expect(await later.claim()).toEqual(notTested);
  // The release it leads to is not revoked, so the rollout may go on.
  expect(world.status()).toMatchObject({
    state: "active",
    installations: [{ state: "revoked" }, { state: "revoked" }],
  });
  expect(await world.add(release.freshness([]))).toEqual(
    refused("sequence-replay"),
  );

  const target = revocationOf(2, {
    manifestDigests: [world.transition.targetManifestDigest],
  });
  expect(await world.prepare()).toEqual(ok);
  expect(await world.add(release.revocation(target))).toEqual(ok);
  expect(world.status()).toMatchObject({ state: "halted", handover: null });
  expect(
    await hub.hub.resumeRollout({
      ...operator,
      because: "try",
      approvedForMs: HOUR,
    }),
  ).toEqual(refused("revocation-2 names"));
});

test("of two operators who decide at once, one is refused", async () => {
  await using world = await openRollout();
  const { first, second, hub, by, transition } = world;
  expect(await world.begin(2)).toEqual(ok);
  const start = () =>
    hub.hub.startRollout({
      ...by,
      transitionId: transition.transitionId,
      approvedForMs: DAY,
      maxUnavailable: 2,
    });
  expect(await start()).toEqual(refused("is under way"));
  expect(await world.prepare()).toEqual(ok);
  await world.replaceHub({ ...old, hub: next.hub });
  await world.present();
  const both = await Promise.all([
    world.reserve("dispatcher", [first]),
    world.reserve("dispatcher", [second]),
  ]);
  expect(both.map((result) => result.ok)).toEqual([true, false]);
  expect(both[1]).toEqual(refused("one host goes to a step first"));
  expect(await world.reserve("dispatcher", [first])).toEqual(
    refused("is held by reservation"),
  );
  // A host is reserved again once its reservation was released or ran out.
  expect(
    await hub.hub.releaseSwitch({ ...operator, hostId: first.hostId }),
  ).toEqual(ok);
  expect(await world.reserve("dispatcher", [second])).toEqual(ok);
  expect(await world.reserve("dispatcher", [first])).toEqual(
    refused("one host goes to a step first"),
  );
  world.scratch.advance(HOUR);
  await world.present();
  expect(await world.reserve("dispatcher", [first])).toEqual(ok);
});

test("no more hosts are out than approved, and each repository keeps one", async () => {
  await using world = await openRollout();
  const { first, second, scratch, hub, trust } = world;
  expect(await world.begin()).toEqual(ok);
  expect(await world.prepare()).toEqual(ok);
  await world.replaceHub({ ...old, hub: next.hub });
  await world.present();
  expect(await world.reserve("dispatcher", [first, second])).toEqual(
    refused("one host goes to a step first"),
  );
  // The second host went away, so taking the first one leaves none.
  scratch.advance(3 * MINUTE);
  expect(await world.reserve("dispatcher", [second])).toEqual(
    refused("is not there"),
  );
  await world.present(first);
  expect(await world.reserve("dispatcher", [first])).toEqual(
    refused("2 hosts would be out, and 1 are approved"),
  );
  await second.host.leave("decommission");
  expect(await world.reserve("dispatcher", [first])).toEqual(
    refused("no other host would serve"),
  );
  expect(
    await world.reserve("dispatcher", [first], { announcedPause: true }),
  ).toEqual(ok);

  // A pause stops what moves packages, and so does an approval that ran out.
  const { rollout } = await first.hello(installed(old));
  assert(rollout?.reservation);
  const ask = {
    generation: rollout.generation,
    reservationId: rollout.reservation.reservationId,
  };
  expect(await hub.hub.pauseRollout({ ...operator, because: "lunch" })).toEqual(
    ok,
  );
  expect(await first.askSwitch(ask)).toMatchObject({ status: 409 });
  expect(await world.prepare()).toEqual(refused("paused: lunch"));
  expect(
    await hub.hub.resumeRollout({
      ...operator,
      because: "back",
      approvedForMs: MINUTE,
    }),
  ).toEqual(ok);
  scratch.advance(2 * MINUTE);
  await world.present(first);
  expect(await world.prepare()).toEqual(refused("approval has run out"));
  Object.assign(trust, { revocationMaxAgeMs: MINUTE });
  await hub.hub.resumeRollout({
    ...operator,
    because: "again",
    approvedForMs: HOUR,
  });
  expect(await world.prepare()).toEqual(refused("too old"));
});

test("a delivery of signed files is kept whole or not at all", async () => {
  await using world = await openRollout();
  const { release, transition, files, hub } = world;
  const [source, target, fresh, signed] = files;
  const empty = rolloutRows(hub.config.databasePath);
  const stranger = releaseKey();
  for (const [delivery, reason] of [
    [[], "no signed file"],
    [[source, { schema: "other" }], "file 2 is no signed file"],
    [[source, signed], "add the manifests of both"],
    [[source, target, stranger.transition(transition)], "untrusted-key"],
    [
      [
        source,
        target,
        release.transition({
          ...transition,
          predecessorTransitionId: "transition-1",
        }),
      ],
      "its predecessor transition-1",
    ],
    [
      [
        source,
        target,
        release.transition({
          ...transition,
          steps: transition.steps.map((step) => ({ ...step, app: old.app })),
        }),
      ],
      "leaves out the app",
    ],
    [
      [
        target,
        release.revocation(
          revocationOf(1, {
            manifestDigests: [transition.targetManifestDigest],
          }),
        ),
        source,
        signed,
      ],
      undefined,
    ],
  ] as const) {
    const added = await world.add(...delivery);
    if (reason === undefined) expect(added).toEqual(ok);
    else {
      expect(added).toEqual(refused(reason));
      expect(rolloutRows(hub.config.databasePath)).toEqual(empty);
    }
  }
  // The same release again is refused now that it is revoked.
  expect(await world.add(target)).toEqual(refused("is revoked"));
  expect(await world.add(signed)).toEqual(refused("sequence-replay"));
  const other = revocationOf(1, { componentDigests: [next.app] });
  expect(await world.add(release.revocation(other))).toEqual(
    refused("already recorded otherwise"),
  );
  expect(await world.add(fresh)).toEqual(refused("the revocations end at 1"));
});

test("a rollout starts only when each host that is there can go on", async () => {
  await using world = await openRollout();
  const { first, second, hub, by, transition } = world;
  const start = () =>
    hub.hub.startRollout({
      ...by,
      transitionId: transition.transitionId,
      approvedForMs: DAY,
      maxUnavailable: 1,
    });
  expect(await start()).toEqual(refused("is not recorded here"));
  expect(await world.add(...world.files)).toEqual(ok);
  await first.hello(installed(old));
  await world.present();
  expect(await start()).toEqual(
    refused(`${second.hostId} has not reported its packages`),
  );
  await second.hello(installed(old, { harness: next.harness }));
  expect(await start()).toEqual(
    refused(`${second.hostId} runs packages that no step lists`),
  );
  // One that is away is asked again when it comes back.
  world.scratch.advance(3 * MINUTE);
  await world.present(first);
  expect(await start()).toEqual(ok);
  await world.present();
  expect(world.status()).toMatchObject({
    unavailable: 1,
    installations: expect.arrayContaining([
      expect.objectContaining({ hostId: second.hostId, state: "unlisted" }),
    ]),
  });
});
