// An attempt whose host went away: once its lease has run out by more than the
// grace, the Hub ends it, frees what only its launch held, and gives the work's
// try back once. An attempt with a proposal waits for its own host.
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  LAPSE_GRACE_MS,
  RESULT_AWAY_MS,
  resultAwayDeadlinesAfter,
  resultsOwedByHosts,
} from "../../packages/hub/src/storage/lapse.ts";
import { retryPublicationObstacle } from "../../packages/hub/src/storage/retry.ts";
import { assignment, branch } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  offerToRunner,
  open,
  recoveryFixture,
  reservationId,
  reserveLaunch,
  runner,
} from "./hub-storage-recovery-fixture.ts";

/** The claim's lease of the fixture ends at 900. */
const LEASE_END = 900;

function opened(f: Fixture) {
  let nowMs = 220;
  return {
    at: (ms: number) => {
      nowMs = ms;
    },
    hub: open(f, { now: () => nowMs }),
  };
}

const state = (f: Fixture) => ({
  terminals: f.db
    .query("SELECT terminal FROM attempt ORDER BY attempt_no")
    .values()
    .flat(),
  remaining: f.db.query("SELECT remaining FROM work_order").values().flat(),
  targets: f.db
    .query("SELECT count(*) FROM exclusive_target WHERE p='work'")
    .values()
    .flat(),
});

const renew = (hub: RecoveredHubStorage, nowMs: number, attempt = 1) =>
  hub.renewLeases({
    ...runner,
    authorityGeneration: 1,
    nowMs,
    leases: [
      {
        leaseId: attempt === 1 ? "lease" : "lease-2",
        workId: "work-order",
        attempt,
      },
    ],
  });

test("an attempt whose host went away is ended once, after the grace", async () => {
  using f = recoveryFixture();
  const { at, hub: opening } = opened(f);
  using hub = await opening;
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject({ ok: true });
  at(LEASE_END + LAPSE_GRACE_MS - 1);
  expect(await hub.lapseAttempts()).toMatchObject({ ok: true, value: [] });
  expect(state(f).terminals).toEqual([null]);

  at(LEASE_END + LAPSE_GRACE_MS);
  expect(await hub.lapseAttempts()).toMatchObject({
    ok: true,
    value: [
      {
        workId: "work-order",
        attempt: 1,
        hostId: runner.hostId,
        givenBack: true,
        targetsFreed: true,
      },
    ],
  });
  // The agent's launch stays for its host to settle; it holds nothing now.
  expect(hub.effectStatus(reservationId)?.state).toBe("possibly-started");
  expect(state(f)).toEqual({
    terminals: ["released:lease-lapsed"],
    remaining: [1],
    targets: [0],
  });
  expect(await hub.lapseAttempts()).toMatchObject({ ok: true, value: [] });
  // Nor does it keep a person from asking for another try.
  expect(
    retryPublicationObstacle(
      drizzle({ client: f.db }),
      "work-order",
      LEASE_END + LAPSE_GRACE_MS,
    ),
  ).toBeUndefined();
  // The host that held it learns that it is over.
  expect(await renew(hub, LEASE_END + LAPSE_GRACE_MS)).toMatchObject({
    ok: true,
    value: [{ status: "attempt-closed" }],
  });
});

/** Claim the work and hand in its result. */
async function propose(hub: RecoveredHubStorage) {
  const claim = await offerToRunner(hub, runner);
  expect(await hub.claimWork(claim)).toMatchObject({ ok: true });
  expect(
    await hub.recordWorkResult({
      hostId: runner.hostId,
      authorityGeneration: 1,
      nowMs: 220,
      id: "proposal",
      result: {
        idempotencyKey: "proposal",
        workId: "work-order",
        attempt: 1,
        leaseId: "lease",
        resultKind: "proposal",
        outcome: "proposed",
        evidenceRevision: 1,
        patchDigest: `sha256:${"7".repeat(64)}`,
        completedAtMs: 210,
      },
    }),
  ).toMatchObject({ ok: true });
}

test("an attempt that proposed waits for its own host however long", async () => {
  using f = recoveryFixture();
  const { at, hub: opening } = opened(f);
  using hub = await opening;
  await propose(hub);
  at(LEASE_END + 10 * LAPSE_GRACE_MS);
  expect(await hub.lapseAttempts()).toMatchObject({ ok: true, value: [] });
  expect(state(f)).toMatchObject({ terminals: [null], targets: [2] });

  // Its host may never come back. A person's stop ends it, a hold does not.
  const control = (action: string) =>
    f.db.run(
      `INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments)
        VALUES ('work','${action}','work-order','${action}','owner',1,'{}')`,
    );
  control("hold");
  expect(await hub.lapseAttempts()).toMatchObject({ ok: true, value: [] });
  control("stop");
  expect(await hub.lapseAttempts()).toMatchObject({
    value: [{ workId: "work-order", givenBack: false, targetsFreed: true }],
  });
  expect(state(f)).toMatchObject({
    terminals: ["released:stopped"],
    remaining: [0],
    targets: [0],
  });
});

test("a stopped attempt is waited for while a write of it is under way", async () => {
  using f = recoveryFixture();
  const { at, hub: opening } = opened(f);
  using hub = await opening;
  await propose(hub);
  f.db.run(
    `INSERT INTO effect VALUES ('work','write','work-order',1,'${"4".repeat(32)}',
      'forge.write','{}','digest',1,'possibly-sent','{}',1)`,
  );
  f.db.run(
    `INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments)
      VALUES ('work','stop','work-order','stop','owner',1,'{}')`,
  );
  at(LEASE_END + LAPSE_GRACE_MS);
  expect(await hub.lapseAttempts()).toMatchObject({
    value: [{ workId: "work-order", targetsFreed: false }],
  });
  expect(state(f).terminals).toEqual(["released:stopped"]);
  const awayAt = LEASE_END + RESULT_AWAY_MS;
  const db = drizzle({ client: f.db });
  const owed = () =>
    db.all<{ work_id: string }>(resultsOwedByHosts).map((row) => row.work_id);
  const deadlines = () =>
    db
      .all<{ at: number | bigint }>(resultAwayDeadlinesAfter(awayAt - 1))
      .map((row) => Number(row.at));
  expect(owed()).toEqual(["work-order"]);
  expect(deadlines()).toEqual([awayAt]);
  expect(hub.dashboardDeadline(awayAt - 1)).toBe(awayAt);
  expect(hub.inboxCandidateWorkIds(["1001"], awayAt)).toEqual([]);

  f.db.run(
    "UPDATE effect SET status='confirmed-applied' WHERE reservation='write'",
  );
  expect(owed()).toEqual([]);
  expect(deadlines()).toEqual([]);
});

test("a work's try is given back after its first lapse only", async () => {
  using f = recoveryFixture();
  const { at, hub: opening } = opened(f);
  using hub = await opening;
  // A grant that outlasts both leases.
  const claim = await offerToRunner(hub, runner, 1_000_000);
  expect(
    await hub.claimWork({ ...claim, expiresAtMs: LEASE_END }),
  ).toMatchObject({ ok: true });
  at(LEASE_END + LAPSE_GRACE_MS);
  expect(await hub.lapseAttempts()).toMatchObject({
    value: [{ givenBack: true }],
  });
  const second = LEASE_END + LAPSE_GRACE_MS;
  const [stored] = f.db
    .query<{ payload: string }, []>(
      "SELECT payload FROM offer WHERE offer_id='offer'",
    )
    .all();
  const { inputs } = JSON.parse(stored?.payload ?? "{}");
  expect(
    await hub.recordWorkOffer({
      ...runner,
      workId: "work-order",
      offerId: "offer-2",
      target: "target",
      evidenceRevision: 1,
      evaluation: 2,
      remaining: 1,
      expiresAtMs: second + 500,
      targets: [branch, assignment],
      inputs,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await hub.claimWork({
      ...claim,
      id: "wire-2",
      idempotencyKey: "claim-2",
      offerId: "offer-2",
      leaseId: "lease-2",
      evaluationGeneration: 2,
      nowMs: second,
      expiresAtMs: second + 1_000,
    }),
  ).toMatchObject({ ok: true });
  at(second + 1_000 + LAPSE_GRACE_MS);
  expect(await hub.lapseAttempts()).toMatchObject({
    value: [{ attempt: 2, givenBack: false }],
  });
  expect(state(f)).toMatchObject({
    terminals: ["released:lease-lapsed", "released:lease-lapsed"],
    remaining: [0],
  });
});
