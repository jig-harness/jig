// Replacing the Hub in a rolling upgrade: a start that proves its handover goes
// on at once, any other one waits out the quarantine, and the recovery log
// repeats every decision.
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { expect, test } from "bun:test";
import {
  installed,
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
const nextHub = { ...old, hub: next.hub };
const quarantined = ({ hub }: World) => hub.hub.quarantine().active;

test("a prepared Hub takes no new work until it is replaced, aborted or late", async () => {
  await using world = await openRollout();
  const { first, second, hub, scratch } = world;
  const [held, waiting, later] = [
    await world.offered(first, 12),
    await world.offered(first, 13),
    await world.offered(second, 14),
  ];
  expect(await world.begin()).toEqual(ok);
  expect(await held.claim()).toEqual(ok);
  expect(await world.prepare("dispatcher")).toEqual(refused("no handover"));
  expect(await world.prepare()).toEqual(ok);
  expect(await world.prepare()).toEqual(refused("already prepared"));
  expect(await waiting.claim()).toMatchObject({ code: "combination-refused" });
  expect(await held.renew()).toMatchObject({ value: [{ status: "renewed" }] });
  expect(world.status()).toMatchObject({ handover: "prepared" });
  expect(await hub.hub.abortHandover(operator)).toEqual(ok);
  expect(await waiting.claim()).toEqual(ok);
  expect(await world.prepare()).toEqual(ok);
  expect(await later.claim()).toMatchObject({ code: "combination-refused" });
  scratch.advance(10 * MINUTE);
  const reopened = await world.offered(second, 15);
  expect(await reopened.claim()).toEqual(ok);
});

test("the same Hub starts again without a pause and gives the handover up", async () => {
  await using world = await openRollout();
  expect(await world.begin()).toEqual(ok);
  expect(await world.prepare()).toEqual(ok);
  await world.replaceHub(old);
  expect(quarantined(world)).toBe(false);
  expect(world.status()).toMatchObject({
    state: "active",
    handover: null,
    hub: { digest: old.hub },
  });
});

const cases = [
  { name: "a crash", cleanStop: false, late: 0, because: "not continuous" },
  {
    name: "a late start",
    cleanStop: true,
    late: 10 * MINUTE,
    because: "not continuous",
  },
] as const;

test.each(cases)(
  "after $name the next Hub waits out the quarantine and the rollout halts",
  async ({ cleanStop, late, because }) => {
    await using world = await openRollout();
    const { first, scratch } = world;
    const job = await world.offered(first, 12);
    expect(await world.begin()).toEqual(ok);
    expect(await world.prepare()).toEqual(ok);
    scratch.advance(late);
    await world.replaceHub(nextHub, { cleanStop });
    expect(quarantined(world)).toBe(true);
    expect(world.status()).toMatchObject({
      state: "halted",
      hub: { digest: next.hub },
      stoppedBecause: expect.stringContaining(because),
    });
    if (!late)
      expect(await job.claim()).toMatchObject({ code: "quarantine-active" });
  },
);

test("a slow handover halts the rollout, and work goes on", async () => {
  await using world = await openRollout();
  const { first, hub, scratch } = world;
  const job = await world.offered(first, 12);
  expect(await world.begin()).toEqual(ok);
  expect(await world.prepare()).toEqual(ok);
  scratch.advance(31_000);
  await world.replaceHub(nextHub);
  expect(quarantined(world)).toBe(false);
  expect(world.status()).toMatchObject({
    state: "halted",
    stoppedBecause: expect.stringContaining("31 s"),
  });
  expect(await job.claim()).toEqual(ok);
  await world.present();
  expect(await world.reserve("dispatcher", [first])).toEqual(refused("halted"));
  expect(
    await hub.hub.resumeRollout({
      ...operator,
      because: "a slow disk",
      approvedForMs: 60 * MINUTE,
    }),
  ).toEqual(ok);
  expect(await world.reserve("dispatcher", [first])).toEqual(ok);
});

test("another Hub package without a handover halts the rollout under way only", async () => {
  await using world = await openRollout();
  expect(await world.add(...world.files)).toEqual(ok);
  await world.replaceHub(nextHub);
  expect(world.status()).toMatchObject({
    state: "idle",
    hub: { digest: next.hub },
  });
  await world.replaceHub(old);
  expect(await world.begin(1, [])).toEqual(ok);
  await world.replaceHub(nextHub);
  expect(quarantined(world)).toBe(false);
  expect(world.status()).toMatchObject({
    state: "halted",
    stoppedBecause: expect.stringContaining("without a prepared handover"),
  });
});

test("a database from before the rollout repeats all of it from the log", async () => {
  await using world = await openRollout();
  const { databasePath } = world.hub.config;
  const kept = `${databasePath}.kept`;
  await world.hub.restart(0, "reconcile", () => {
    copyFileSync(databasePath, kept);
  });
  expect(await world.begin()).toEqual(ok);
  const { first } = world;
  await first.hello(installed(old, { platform: "darwin-arm64" }));
  await first.hello(installed(old));
  expect(await world.prepare()).toEqual(ok);
  let before: ReturnType<typeof rolloutRows> = {};
  await world.replaceHub(nextHub, {
    reason: "restore",
    whileStopped() {
      before = rolloutRows(databasePath);
      for (const suffix of ["", "-wal", "-shm"])
        if (existsSync(databasePath + suffix)) rmSync(databasePath + suffix);
      copyFileSync(kept, databasePath);
    },
  });
  expect(before.rollout_inventory).toHaveLength(2);
  const after = rolloutRows(databasePath);
  for (const table of [
    "rollout_manifest",
    "rollout_transition",
    "rollout_inventory",
  ])
    expect(after[table]).toEqual(before[table]);
  expect(after.rollout_audit).toEqual(
    expect.arrayContaining(before.rollout_audit ?? []),
  );
  // A restore always waits, so the handover was not continuous.
  expect(quarantined(world)).toBe(true);
  expect(world.status()).toMatchObject({ state: "halted" });
});
