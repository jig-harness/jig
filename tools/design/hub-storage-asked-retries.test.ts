// The unused retries that a person asked for: which ones the Hub lists, in
// which order, and that each long wait is reported once.
import { expect, test } from "bun:test";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  offerToRunner,
  open,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

const WORK = "work-order";
const ASKED = { workId: WORK, attempt: 1, askedAtMs: 220 };

/** Ask for one more attempt, as the dashboard or a service does. */
async function retry(
  hub: RecoveredHubStorage,
  principalKind: "human" | "service",
) {
  const decided = await hub.decideViewerWork(
    `retry-${principalKind}`,
    (rows) => ({
      value: rows.record({
        action: "retry",
        principalId: "alice",
        principalKind,
        key: "retry",
        payloadDigest: "digest",
        requestId: "retry-1",
        requestRevision: 1,
        workId: WORK,
        repoId: "sample/widgets",
        attempt: 1,
        arguments: { attempt: 1 },
        reason: null,
        outcome: {},
      }),
      keep: true,
    }),
  );
  expect(decided).toEqual({ ok: true, value: undefined });
}

/** A Hub whose work ended its only attempt. */
async function ended(f: ReturnType<typeof recoveryFixture>) {
  const hub = await open(f, { now: () => 220 });
  const claim = await offerToRunner(hub, runner);
  expect(await hub.claimWork(claim)).toMatchObject({ ok: true });
  expect(
    await hub.releaseLease({
      id: "release",
      workId: WORK,
      attempt: 1,
      leaseId: "lease",
      hostId: runner.hostId,
      authorityGeneration: 1,
      reason: "failed",
      nowMs: 220,
    }),
  ).toMatchObject({ ok: true });
  expect(hub.askedRetries()).toEqual([]);
  return hub;
}

test("a retry of a person is listed until it is used, and its long wait is reported once", async () => {
  using f = recoveryFixture();
  let fence: RecoveredHubStorage["fence"];
  {
    using hub = await ended(f);
    ({ fence } = hub);
    await retry(hub, "human");
    expect(hub.askedRetries()).toEqual([ASKED]);
    const report = () => hub.reportRetryWaits([ASKED]);
    expect(await report()).toMatchObject({ ok: true, value: [ASKED] });
    expect(await report()).toMatchObject({ ok: true, value: [] });
  }
  using hub = await open(f, {
    now: () => 230,
    expectedFence: fence,
  });
  expect(await hub.reportRetryWaits([ASKED])).toMatchObject({ value: [] });
  // The next attempt may wait long too.
  const next = { ...ASKED, attempt: 2 };
  expect(await hub.reportRetryWaits([ASKED, next])).toMatchObject({
    value: [next],
  });
  expect(hub.askedRetries()).toEqual([ASKED]);
  f.db.query("UPDATE work_order SET remaining=0").run();
  expect(hub.askedRetries()).toEqual([]);
});

test("a retry of a service, or one from before the Hub kept who asked, is not listed", async () => {
  using f = recoveryFixture();
  using hub = await ended(f);
  await retry(hub, "service");
  expect(f.db.query("SELECT remaining FROM work_order").values()).toEqual([
    [1],
  ]);
  expect(hub.askedRetries()).toEqual([]);
});
