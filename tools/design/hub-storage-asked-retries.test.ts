// The unused retries that a person asked for: which ones the Hub lists, and
// since when each waits for a machine.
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
async function ended(f: ReturnType<typeof recoveryFixture>, now = () => 220) {
  const hub = await open(f, { now });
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

test("a retry of a person is listed until it is held or used, and its wait keeps its start", async () => {
  using f = recoveryFixture();
  let nowMs = 220;
  const now = () => nowMs;
  let fence: RecoveredHubStorage["fence"];
  const wait = { workId: WORK, attempt: 1, sinceMs: 220, reported: false };
  {
    using hub = await ended(f, now);
    ({ fence } = hub);
    await retry(hub, "human");
    expect(hub.askedRetries()).toEqual([ASKED]);
    const keep = () => hub.keepRetryWaits("pickups", [ASKED]);
    expect(await keep()).toMatchObject({ changed: true, value: [wait] });
    nowMs = 225;
    expect(await keep()).toMatchObject({ changed: false, value: [wait] });
    // The other loop's list says nothing about it.
    expect(await hub.keepRetryWaits("followups", [])).toMatchObject({
      changed: false,
    });
    expect(await hub.retryWaitReported(wait)).toMatchObject({ ok: true });
  }
  using hub = await open(f, { now, expectedFence: fence });
  const keep = (...waiting: { workId: string; attempt: number }[]) =>
    hub.keepRetryWaits("pickups", waiting);
  expect(await keep(ASKED)).toMatchObject({
    value: [{ ...wait, reported: true }],
  });
  expect(await keep()).toMatchObject({ changed: true, value: [] });
  expect(await keep({ workId: WORK, attempt: 2 })).toMatchObject({
    value: [{ ...wait, attempt: 2, sinceMs: 225 }],
  });

  expect(hub.askedRetries()).toEqual([ASKED]);
  const control = { target: WORK, actor: "owner", revision: 1 };
  await hub.recordWorkControl({
    ...control,
    requestId: "hold",
    action: "hold",
  });
  expect(hub.askedRetries()).toEqual([]);
  f.db.query("DELETE FROM control_request WHERE action='hold'").run();
  expect(hub.askedRetries()).toEqual([ASKED]);
  // A newer attempt used it, also when that one gave its slot back.
  const second = "work_id='work-order' AND attempt_no=2";
  f.db
    .query(
      `INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
      VALUES ('work','work-order',2,'runner','boot',1,'second',900,'failed',225)`,
    )
    .run();
  expect(hub.askedRetries()).toEqual([]);
  f.db.query(`DELETE FROM attempt WHERE ${second}`).run();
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
