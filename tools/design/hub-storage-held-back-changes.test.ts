// Scope: how a reason that holds a repair round back begins, goes on and ends.
// Requests for one more round live in `hub-storage-held-back-one-more.test.ts`.
// SQLite and PostgreSQL say the same.
import { expect, test } from "bun:test";
import { UNREAD_PROVIDER_POLICY } from "../../packages/hub/src/intake/github-provider-policy.ts";
import {
  HOSTS_OUTDATED,
  NO_ALLOWED_RUNNER,
} from "../../packages/hub/src/program/host-choice.ts";
import { keepWorkProviderRefusal } from "../../packages/hub/src/storage/provider-refusal.ts";
import {
  BETWEEN,
  begin,
  CLEAN,
  cardOf,
  control,
  finish,
  HOUR,
  head,
  minuteOf,
  OLDER_CONFLICT,
  readFor,
  reasonOf,
  releaseAll,
  TO_ANSWER,
  UNKNOWN,
} from "./hub-storage-held-back-fixture.ts";
import {
  HEAD,
  MINUTE,
  setupPull,
  WORK,
} from "./hub-storage-older-base-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

test("another commit or attempt begins the hour again, and a read that lapsed does not", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, TO_ANSWER);
  const readTwice = async (at: string) => {
    await on.ingest({ ...TO_ANSWER, head: at });
    const sinceMs = on.now();
    on.advance(HOUR);
    // The newest read is an hour old by now, and says nothing any more.
    expect(on.work()?.repair?.decision).toMatchObject({ kind: "wait" });
    expect(on.work()?.heldBack).toEqual({ reason: "due", sinceMs });
    await on.ingest({ ...TO_ANSWER, head: at });
    expect(on.work()?.heldBack).toEqual({ reason: "due", sinceMs });
  };
  await readTwice(HEAD);
  await readTwice(head(2));
  await finish(f, on, await begin(on));
  on.advance(MINUTE);
  await on.ingest({ ...TO_ANSWER, head: head(2) });
  expect(on.work()?.heldBack).toBeUndefined();
});

test("a pull request that asks for no round is not held back by a hold", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await control(on, "hold");
  for (let minute = 0; minute <= 60; minute += 5) {
    await on.ingest(CLEAN);
    on.advance(5 * MINUTE);
  }
  // A read that lapsed cannot say whether a round would be due.
  expect(on.work()?.heldBack).toBeUndefined();
  on.advance(HOUR);
  expect(on.work()?.heldBack).toBeUndefined();
});

test("the Inbox names the update too, and a restart before a machine is back keeps the time", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  on.hostLooks(false);
  on.work();
  await on.ingest(OLDER_CONFLICT);
  const sinceMs = on.now();
  const outdated = { reason: "machines-outdated", sinceMs } as const;
  await on.reopen();
  on.advance(1000);
  // No machine has asked this Hub for work yet, so none is known to be old.
  await on.ingest(OLDER_CONFLICT);
  for (let time = 0; time < 36; time += 1) {
    on.work();
    await readFor(on, BETWEEN, OLDER_CONFLICT);
  }
  expect(on.work()?.heldBack).toEqual(outdated);
  expect(cardOf(on)).toContain("Every machine needs an update");

  // The last read lapses, and the older wait for evidence takes nothing over.
  on.advance(HOUR);
  expect(on.work()?.repair?.decision).toMatchObject({
    waitingFor: "evidence",
  });
  expect(on.work()?.heldBack).toEqual(outdated);
});

test("with no machine the row and the card of a conflict with an older base ask for one, until an old one is there for an hour", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await on.ingest(OLDER_CONFLICT);
  const sinceMs = on.now();
  await readFor(on, HOUR, OLDER_CONFLICT);
  expect(on.work()?.heldBack).toEqual({ reason: "due", sinceMs });
  expect(reasonOf(on)).toContain("has to free or connect one for it");
  expect(cardOf(on)).toContain("No machine took the repair round that is due");

  on.hostLooks(false);
  await on.ingest(OLDER_CONFLICT);
  const changedMs = on.now();
  for (let time = 0; time < 36; time += 1) {
    on.work();
    await readFor(on, BETWEEN, OLDER_CONFLICT);
  }
  expect(on.work()?.heldBack).toEqual({
    reason: "machines-outdated",
    sinceMs: changedMs,
  });
});

test("reads that are recorded together know the machines too", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  on.hostLooks(false);
  on.readTogether();
  await on.ingest(OLDER_CONFLICT);
  const sinceMs = on.now();
  for (let time = 0; time < 36; time += 1) {
    on.work();
    await readFor(on, BETWEEN, OLDER_CONFLICT);
  }
  expect(on.work()?.heldBack).toEqual({ reason: "machines-outdated", sinceMs });
});

test("an attempt that runs is the reason also where every machine is too old for the conflict", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await on.ingest(TO_ANSWER);
  await begin(on);
  on.hostLooks(false);
  await on.ingest(OLDER_CONFLICT);
  const sinceMs = on.now();
  for (let time = 0; time < 36; time += 1) {
    on.work();
    await readFor(on, BETWEEN, OLDER_CONFLICT);
  }
  expect(on.work()?.heldBack).toEqual({ reason: "working", sinceMs });
});

test("an old machine is not the reason where Jig cannot read the policy", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  on.hostLooks(false);
  on.work();
  const read = [OLDER_CONFLICT, "ci: [broken"] as const;
  await on.ingest(...read);
  const sinceMs = on.now();
  for (let time = 0; time < 36; time += 1) {
    await readFor(on, BETWEEN, ...read);
    on.work();
  }
  expect(on.work()?.heldBack).toEqual({ reason: "evidence", sinceMs });
});

test("a hold says so also where every machine is too old for the round behind it", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  on.hostLooks(false);
  await control(on, "hold");
  await on.ingest(OLDER_CONFLICT);
  const sinceMs = on.now();
  await readFor(on, HOUR, OLDER_CONFLICT);
  expect(on.work()?.heldBack).toEqual({ reason: "hold", sinceMs });
});

test.each([NO_ALLOWED_RUNNER, HOSTS_OUTDATED, UNREAD_PROVIDER_POLICY])(
  "a known cause stands with the time and without another advice: %s",
  async (cause) => {
    using f = recoveryFixture();
    using on = await setupPull(f, CLEAN);
    await on.ingest(TO_ANSWER);
    const since = minuteOf(on.now());
    await keepWorkProviderRefusal(on.hub(), WORK, cause);
    expect(reasonOf(on)).toContain(cause);
    await readFor(on, HOUR, TO_ANSWER);
    await keepWorkProviderRefusal(on.hub(), WORK, cause);
    const said = reasonOf(on);
    expect(said).toContain(`${cause} Repairs have waited since ${since}.`);
    expect(said.split(cause)).toHaveLength(2);
    expect(said).not.toContain("free or connect");
  },
);

test("a reason goes on over a gap in the reads for an hour and no longer", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await on.ingest(TO_ANSWER);
  const dueMs = on.now();
  on.advance(MINUTE);
  await on.ingest(UNKNOWN);
  const unknownMs = on.now();
  await readFor(on, HOUR - MINUTE, UNKNOWN);
  expect(on.work()?.heldBack).toEqual({ reason: "due", sinceMs: dueMs });
  await readFor(on, MINUTE, UNKNOWN);
  expect(on.work()?.heldBack).toEqual({
    reason: "evidence",
    sinceMs: unknownMs,
  });
});

test("a read that lapsed does not carry a hold on that somebody released", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await control(on, "hold");
  await on.ingest(TO_ANSWER);
  const sinceMs = on.now();
  await readFor(on, HOUR, TO_ANSWER);
  expect(on.work()?.heldBack).toEqual({ reason: "hold", sinceMs });
  releaseAll(f);
  on.advance(HOUR);
  expect(on.work()?.repair?.decision).toMatchObject({ reason: "evidence" });
  expect(on.work()?.heldBack).toBeUndefined();
});

test("a hold is not recorded while no read says whether a round is due", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await control(on, "hold");
  await on.ingest(UNKNOWN);
  await readFor(on, HOUR + MINUTE, UNKNOWN);
  expect(on.work()?.heldBack).toBeUndefined();
});

test("a stop is named before a hold", async () => {
  using f = recoveryFixture();
  using on = await setupPull(f, CLEAN);
  await control(on, "hold");
  await control(on, "stop");
  await on.ingest(TO_ANSWER);
  const sinceMs = on.now();
  await readFor(on, HOUR, TO_ANSWER);
  expect(on.work()?.heldBack).toEqual({ reason: "stop", sinceMs });
});
