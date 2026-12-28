// The way of one attempt's work to a second host: only once the first host's
// lease has run out by the whole drain, and never while a write of the first
// attempt may still act.
import { expect, test } from "bun:test";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import type { SourcePosition } from "../../packages/hub/src/storage/index.ts";
import { accepted, assignment, branch, grant } from "./hub-storage-fixture.ts";
import {
  chainLink,
  consumeLink,
  type Fixture,
  offerToRunner,
  open,
  otherEffect,
  recoveryFixture,
  reserveClaimed,
  runner,
} from "./hub-storage-recovery-fixture.ts";

/** When the first host's lease ends, and how long the work then stays its own:
 * written out here, so that a shorter drain fails. */
const LEASE_END = 900;
const DRAIN_MS = 60_000;
const LIFETIME_MS = 1_000_000;
const WORK = "work-order";
const second = { ...runner, hostId: "2".repeat(32) };
const write = { reservation: "c".repeat(32), invocation: "d".repeat(32) };

/** A Hub whose first host holds the work, and a second host that wants it. */
async function world(f: Fixture) {
  let nowMs = 220;
  const hub = await open(f, { now: () => nowMs });
  const claim = {
    ...(await offerToRunner(hub, runner, LIFETIME_MS)),
    expiresAtMs: LEASE_END,
  };
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
  const launch = await reserveClaimed(hub, claim);
  expect(await hub.consumeEffect(launch)).toMatchObject(accepted);
  const subject = second.hostId;
  expect(
    await hub.recordDirectoryGrant({
      ...grant,
      subject,
      expiresAtMs: LIFETIME_MS,
    }),
  ).toEqual(accepted);
  expect(
    await hub.applyDirectoryGrant({
      subject,
      revision: grant.revision,
      destination: "work",
    }),
  ).toEqual(accepted);
  const [stored] = f.db
    .query<{ payload: string }, []>("SELECT payload FROM offer")
    .all();
  const { inputs } = JSON.parse(stored?.payload ?? "{}") as {
    inputs: SourcePosition[];
  };
  let offers = 0;
  return {
    hub,
    launch,
    at(ms: number) {
      nowMs = ms;
    },
    /** Offer the work to the second host, as the Hub decides it. */
    offer() {
      offers += 1;
      return hub.offerWork({
        ...second,
        workId: WORK,
        offerId: `offer-${offers + 1}`,
        target: "target",
        evidenceRevision: 1,
        inputs,
        targets: [assignment],
        repo: "sample/widgets",
        actionKind: "pickup",
        lifetimeMs: 1_000,
        publishTo: {
          sourceInstanceId: branch.sourceInstanceId,
          repositoryId: branch.repositoryId,
        },
        offered: {
          targetKind: "pickup",
          itemId: "item",
          baseBranch: "main",
          baseSha: "b".repeat(40),
        },
      });
    },
    /** Whether the second host can claim the work, offered to it directly. */
    async claim() {
      offers += 1;
      const offerId = `offer-${offers + 1}`;
      const evaluation = offers + 1;
      expect(
        await hub.recordWorkOffer({
          ...second,
          workId: WORK,
          offerId,
          target: "target",
          evidenceRevision: 1,
          evaluation,
          remaining: 1,
          expiresAtMs: nowMs + 1_000,
          targets: [branch, assignment],
          inputs,
        }),
      ).toEqual(accepted);
      return await hub.claimWork({
        ...second,
        workId: WORK,
        expectedEvidenceRevision: 1,
        evaluationGeneration: evaluation,
        authorityGeneration: 1,
        id: `claim-${offers}`,
        idempotencyKey: `claim-${offers}`,
        offerId,
        leaseId: "lease-2",
        nowMs,
        expiresAtMs: nowMs + 1_000,
      });
    },
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}

const alreadyClaimed = { ok: false, code: "already-claimed" };

test("a second host gets the work of an expired lease only after the drain", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  for (const ms of [LEASE_END, LEASE_END + DRAIN_MS - 1]) {
    w.at(ms);
    expect(await w.hub.lapseAttempts()).toMatchObject({ value: [] });
    expect(await w.offer()).toMatchObject(alreadyClaimed);
  }
  w.at(LEASE_END + DRAIN_MS);
  expect(await w.hub.lapseAttempts()).toMatchObject({
    value: [{ workId: WORK, attempt: 1, hostId: runner.hostId }],
  });
  expect(await w.offer()).toMatchObject(accepted);
  expect(await w.claim()).toMatchObject({ ok: true, value: { attempt: 2 } });
});

test("a write without a known end keeps the work from a second host past the drain", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  const { hub, launch } = w;
  const { workId, attempt } = launch;
  const effect = { ...otherEffect, workId, attempt } as const;
  expect(
    await hub.reserveEffect({
      ...launch,
      ...effect,
      id: "reserve-write",
      idempotencyKey: "reserve-write",
      reservationId: write.reservation,
      effectDigest: effectDigest(effect),
      exclusiveTargets: [assignment],
      evidenceDeadlineAtMs: 890,
    }),
  ).toMatchObject(accepted);
  const link = chainLink(
    2,
    consumeLink(launch).entryDigest,
    "consume-pending",
    write.reservation,
    write.invocation,
  );
  const writing = {
    ...launch,
    id: "consume-write",
    reservationId: write.reservation,
    invocationId: write.invocation,
    journalTipSeq: 2,
    journalTipDigest: link.entryDigest,
    anchorExtension: [link],
  };
  expect(await hub.consumeEffect(writing)).toMatchObject(accepted);

  w.at(LEASE_END + DRAIN_MS);
  expect(await hub.lapseAttempts()).toMatchObject({
    value: [{ workId: WORK, attempt: 1, targetsFreed: false }],
  });
  for (const ms of [LEASE_END + DRAIN_MS, LEASE_END + 10 * DRAIN_MS]) {
    w.at(ms);
    expect(await w.offer()).toMatchObject(alreadyClaimed);
  }

  // The first host comes back and says how its write ended.
  expect(
    await hub.settleEffect(
      { ...writing, id: "settle", idempotencyKey: "settle" },
      {
        resolution: "definite-refusal",
        refusalProof: {
          kind: "forge-http-rejected",
          refusedAtMs: 203,
          reason: "refused",
        },
      },
    ),
  ).toMatchObject({ ...accepted, state: "definite-refusal" });
  expect(await w.offer()).toMatchObject(accepted);
  expect(await w.claim()).toMatchObject({ ok: true, value: { attempt: 2 } });
});
