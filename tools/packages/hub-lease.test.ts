// The claim, renewal and release of work over the signed host listener, with
// a Hub's real storage. The offers are written to storage by the test.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { isUrgent } from "../../packages/hub/src/adapters/writer-turn.ts";
import type { OfferedTarget } from "../../packages/hub/src/work/leases.ts";
import { claim, openOffers, REPO, SCOPE } from "./hub-offers-fixture.ts";
import { reserveLaunch } from "./hub-enrollment-effects.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
  type Scratch,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { hex, MINUTE, OFFER, workOffers } from "./hub-offer-fixture.ts";

const target: OfferedTarget = {
  targetKind: "pickup",
  itemId: "12",
  baseSha: "b".repeat(40),
};

async function world(scratch: Scratch) {
  const hub = await openHub(scratch, "hub", { offeredTarget: () => target });
  const host = openHost(scratch, hub);
  await host.join();
  const ask = (path: string, kind: string, payload: object, from = host) =>
    signedBy(from.state.current(), hub.pin, scratch.clock, path, {
      kind,
      v: 1,
      id: crypto.randomUUID(),
      payload,
    })();
  const claim = (edit: object = {}, from = host) =>
    ask(
      "/v1/work/claim",
      "work.claim",
      {
        idempotencyKey: "claim-1",
        offerId: OFFER,
        workId: "work",
        expectedEvidenceRevision: 1,
        evaluationGeneration: 1,
        grantRevision: 1,
        ...edit,
      },
      from,
    );
  const held = (leaseId: string) => ({ leaseId, workId: "work", attempt: 1 });
  const renew = (leaseId: string, from = host) =>
    ask("/v1/lease/renew", "lease.renew", { leases: [held(leaseId)] }, from);
  const release = (leaseId: string, edit: object = {}, from = host) =>
    ask(
      "/v1/lease/release",
      "lease.release",
      {
        idempotencyKey: "release-1",
        ...held(leaseId),
        reason: "refused-before-launch",
        ...edit,
      },
      from,
    );
  const offer = await workOffers(hub, scratch);
  return { hub, host, ask, offer, claim, renew, release };
}

const leaseOf = (reply: { payload: object }) =>
  (reply.payload as { leaseId: string }).leaseId;

test("replaying a lost claim after its lease expires frees the issue", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.offer(w.host);
  expect(await w.claim()).toMatchObject({ status: 200 });
  scratch.advance(5 * MINUTE);
  expect(await w.claim()).toMatchObject({
    status: 409,
    payload: { code: "lease-expired" },
  });
  expect(await w.claim()).toMatchObject({
    status: 409,
    payload: { code: "attempt-closed" },
  });
  await w.offer(w.host, { offerId: hex("c"), evaluation: 2 });
  expect(
    await w.claim({
      idempotencyKey: "claim-2",
      offerId: hex("c"),
      evaluationGeneration: 2,
    }),
  ).toMatchObject({ status: 200, payload: { attempt: 2 } });
});

test("a renewal takes the writer before waiting deliveries, a claim in its turn", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using hub = w.hub;
  await w.offer(w.host);
  const urgent: boolean[] = [];
  const { recordNonce } = hub.hub;
  hub.hub.recordNonce = (nonce) => {
    urgent.push(isUrgent());
    return recordNonce(nonce);
  };
  const claimed = await w.claim();
  expect(claimed).toMatchObject({ status: 200 });
  expect(await w.renew(leaseOf(claimed))).toMatchObject({ status: 200 });
  expect(urgent).toEqual([false, true]);
});

test("replaying an expired claim preserves an attempt that reserved a launch", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using hub = w.hub;
  const { hostId, incarnation: boot, grantRevision } = w.host.state.current();
  const { reservationId, workId, leaseId } = await reserveLaunch(
    hub.hub,
    { hostId, boot, grantRevision },
    scratch.clock.now(),
    hex("d"),
  );
  scratch.advance(MINUTE);
  expect(
    await w.ask("/v1/work/claim", "work.claim", {
      idempotencyKey: `claim-${workId}`,
      offerId: workId,
      workId,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      grantRevision,
    }),
  ).toMatchObject({ status: 409, payload: { code: "lease-expired" } });
  expect(
    await hub.hub.renewLeases({
      hostId,
      boot,
      grantRevision,
      authorityGeneration: 1,
      nowMs: scratch.clock.now(),
      leases: [{ leaseId, workId, attempt: 1 }],
    }),
  ).toMatchObject({ ok: true, value: [{ status: "lease-expired" }] });
  expect(hub.hub.effectStatus(reservationId)?.state).toBe("reserved");
});

test("one offer has one winner, and a lost reply gets the first answer again", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.offer(w.host);
  const replies = await Promise.all([
    w.claim({ idempotencyKey: "one" }),
    w.claim({ idempotencyKey: "two" }),
  ]);
  expect(replies.map(({ status }) => status).sort()).toEqual([200, 409]);
  const winner = replies.findIndex(({ status }) => status === 200);
  const [won, lost] = winner === 0 ? replies : replies.toReversed();
  assert(won && lost);
  expect(lost.payload).toMatchObject({ code: "offer-expired" });
  expect(won.payload).toMatchObject({ attempt: 1, target });
  scratch.advance(MINUTE);
  const again = await w.claim({ idempotencyKey: winner === 0 ? "one" : "two" });
  const { serverTimeMs: _then, ...first } = won.payload as Record<
    string,
    unknown
  >;
  const { serverTimeMs: _now, ...second } = again.payload as Record<
    string,
    unknown
  >;
  expect(second).toEqual({ ...first, replayed: true });
  expect(
    await w.claim({
      idempotencyKey: winner === 0 ? "one" : "two",
      evaluationGeneration: 2,
    }),
  ).toMatchObject({ status: 409, payload: { code: "key-reused" } });
});

test("a clock set back between two signatures never makes a lease look longer than the Hub's", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.offer(w.host);
  // Two minutes ahead when the host asks and first signs, right from then on.
  let reads = 0;
  const host = hostHub(w.host.state, {
    now: () => scratch.clock.now() + (++reads <= 2 ? 2 * MINUTE : 0),
    sleep: scratch.clock.sleep,
  });
  const claim = {
    idempotencyKey: "claim-1",
    offerId: OFFER,
    workId: "work",
    expectedEvidenceRevision: 1,
    evaluationGeneration: 1,
    grantRevision: 1,
  };
  const endsAtMs = scratch.clock.now() + 5 * MINUTE;
  const grant = await host.claim(claim);
  expect(grant.endsAtMs).toBe(endsAtMs);
  reads = 0;
  expect(await host.renew(grant)).toMatchObject({
    status: "renewed",
    endsAtMs,
  });
});

test("another host can neither claim an offer nor renew or release its lease", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using hub = w.hub;
  const other = openHost(scratch, hub, "other");
  await other.join();
  await w.offer(w.host);
  expect(await w.claim({}, other)).toMatchObject({
    payload: { code: "offer-expired" },
  });
  const leaseId = leaseOf(await w.claim());
  expect(await w.renew(leaseId, other)).toMatchObject({
    payload: { results: [{ leaseId, status: "lease-lost" }] },
  });
  expect(await w.release(leaseId, {}, other)).toMatchObject({
    status: 404,
    payload: { code: "not-found" },
  });
  expect(await w.renew(leaseId)).toMatchObject({
    payload: { results: [{ status: "renewed" }] },
  });
});

test("a renewal extends a live lease, and an expired one cannot be renewed", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.offer(w.host);
  const leaseId = leaseOf(await w.claim());
  scratch.advance(4 * MINUTE);
  expect(await w.renew(leaseId)).toMatchObject({
    payload: {
      results: [
        {
          leaseId,
          status: "renewed",
          leaseExpiresAtMs: scratch.clock.now() + 5 * MINUTE,
        },
      ],
    },
  });
  scratch.advance(4 * MINUTE);
  expect(await w.claim()).toMatchObject({
    status: 409,
    payload: { code: "lease-expired" },
  });
  expect(await w.renew(leaseId)).toMatchObject({
    payload: { results: [{ status: "renewed" }] },
  });
  scratch.advance(5 * MINUTE);
  expect(await w.renew(leaseId)).toMatchObject({
    payload: { results: [{ leaseId, status: "lease-expired" }] },
  });
});

const control = (action: "hold" | "stop") => ({
  requestId: `control-${action}`,
  target: "work",
  action,
  actor: "operator",
  revision: 1,
});

test("a stop ends a lease at once, and a hold keeps it for as long as it lasts", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using hub = w.hub;
  await w.offer(w.host);
  const leaseId = leaseOf(await w.claim());
  await hub.hub.recordWorkControl(control("hold"));
  for (let renewals = 0; renewals < 3; renewals += 1) {
    scratch.advance(4 * MINUTE);
    const leaseExpiresAtMs = scratch.clock.now() + 5 * MINUTE;
    expect(await w.renew(leaseId)).toMatchObject({
      payload: {
        results: [
          { status: "work-stopped", stopReason: "hold", leaseExpiresAtMs },
        ],
      },
    });
  }
  await hub.hub.recordWorkControl(control("stop"));
  const stopped = await w.renew(leaseId);
  expect(stopped.payload).toMatchObject({
    results: [{ leaseId, status: "work-stopped", stopReason: "stop" }],
  });
  expect(JSON.stringify(stopped.payload)).not.toContain("leaseExpiresAtMs");
});

test("the lease of a proposal is renewed after an outage of any length", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.offer(w.host);
  const leaseId = leaseOf(await w.claim());
  const propose = (evidenceRevision: number) =>
    w.ask("/v1/work/result", "work.result", {
      idempotencyKey: `proposal-${evidenceRevision}`,
      workId: "work",
      attempt: 1,
      leaseId,
      resultKind: "proposal",
      outcome: "proposed",
      evidenceRevision,
      patchDigest: `sha256:${"a".repeat(64)}`,
      summary: "Added it.",
      completedAtMs: scratch.clock.now(),
    });
  scratch.advance(60 * MINUTE);
  // It proposes on other evidence than the attempt was given.
  expect(await propose(2)).toMatchObject({
    status: 409,
    payload: { code: "stale-revision" },
  });
  expect(await w.renew(leaseId)).toMatchObject({
    payload: { results: [{ status: "lease-expired" }] },
  });
  expect(await propose(1)).toMatchObject({ status: 200 });
  expect(await w.renew(leaseId)).toMatchObject({
    payload: {
      results: [
        {
          status: "renewed",
          leaseExpiresAtMs: scratch.clock.now() + 5 * MINUTE,
        },
      ],
    },
  });
});

test("a release frees the work for a new offer and repeats its answer", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.offer(w.host);
  const leaseId = leaseOf(await w.claim());
  const first = await w.release(leaseId);
  expect(first).toMatchObject({
    status: 200,
    payload: {
      leaseId,
      releasedAtMs: scratch.clock.now(),
      exclusivityStillHeld: false,
    },
  });
  scratch.advance(MINUTE);
  expect((await w.release(leaseId)).payload).toEqual(first.payload);
  expect(await w.renew(leaseId)).toMatchObject({
    payload: { results: [{ status: "attempt-closed" }] },
  });
  expect(await w.claim()).toMatchObject({
    payload: { code: "attempt-closed" },
  });
  await w.offer(w.host, { offerId: hex("c"), evaluation: 2 });
  expect(
    await w.claim({
      idempotencyKey: "claim-2",
      offerId: hex("c"),
      evaluationGeneration: 2,
    }),
  ).toMatchObject({ status: 200, payload: { attempt: 2 } });
});

test("a new incarnation cannot renew its predecessor's lease but can release it", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.offer(w.host);
  const leaseId = leaseOf(await w.claim());
  await w.host.restart();
  expect(await w.renew(leaseId)).toMatchObject({
    payload: {
      results: [
        {
          leaseId,
          status: "incarnation-fenced",
          leaseExpiresAtMs: scratch.clock.now() + 5 * MINUTE,
        },
      ],
    },
  });
  expect(await w.release(leaseId)).toMatchObject({ status: 200 });
});

test("a new incarnation cannot renew its predecessor's lease once it has lapsed", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.offer(w.host);
  const leaseId = leaseOf(await w.claim());
  await w.host.restart();
  scratch.advance(5 * MINUTE + 1_000);
  expect(await w.renew(leaseId)).toMatchObject({
    payload: { results: [{ leaseId, status: "lease-expired" }] },
  });
});

test("leases and their ends survive a restart of the Hub", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using hub = w.hub;
  await w.offer(w.host);
  const leaseId = leaseOf(await w.claim());
  const port = Number(new URL(hub.pin.hubUrl).port);
  await hub.restart(port);
  expect(await w.renew(leaseId)).toMatchObject({
    payload: { results: [{ status: "renewed" }] },
  });
  const released = await w.release(leaseId);
  await hub.restart(port);
  expect((await w.release(leaseId)).payload).toEqual(released.payload);
});

test("owner acquisition checks enrollment eligibility and repository scope", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const contributor = openHost(scratch, hub, "contributor");
  const owner = openHost(scratch, hub, "owner");
  await contributor.join(undefined, { ownerEligible: false });
  await owner.join();
  const lease = (host: typeof owner, repository: string) => {
    const { hostId, incarnation: boot, grantRevision } = host.state.current();
    return hub.hub.acquireOwnerLease({
      hostId,
      boot,
      grantRevision,
      repository,
      leaseId: crypto.randomUUID(),
      nowMs: scratch.clock.now(),
      expiresAtMs: scratch.clock.now() + MINUTE,
    });
  };
  expect(await lease(contributor, "sample/widgets")).toEqual({
    ok: false,
    code: "owner-ineligible",
  });
  expect(await lease(owner, "sample/other")).toEqual({
    ok: false,
    code: "outside-scope",
  });
  expect(await lease(owner, "sample/widgets")).toMatchObject({ ok: true });
});

test("the owner drain does not wait on a known attempt in another repository", async () => {
  await using offers = await openOffers();
  const { hub, host, scratch } = offers;
  const otherRepo = "sample/other";
  await host.join({
    ...request,
    scope: { ...SCOPE, repositories: [REPO, otherRepo] },
  });
  const { hostId, incarnation: boot, grantRevision } = host.state.current();
  const acquire = (repository: string, durationMs: number) =>
    hub.hub.acquireOwnerLease({
      hostId,
      boot,
      grantRevision,
      repository,
      leaseId: crypto.randomUUID(),
      nowMs: scratch.clock.now(),
      expiresAtMs: scratch.clock.now() + durationMs,
    });
  for (const repo of [REPO, otherRepo])
    expect(await acquire(repo, 500)).toMatchObject({ ok: true });
  await offers.dispatch();
  expect(
    await claim(offers, await offers.feed.poll(null), "open", 2 * MINUTE),
  ).toMatchObject({ ok: true });
  scratch.advance(MINUTE + 500);
  expect(await acquire(otherRepo, MINUTE)).toMatchObject({ ok: true });
  expect(await acquire(REPO, MINUTE)).toEqual({
    ok: false,
    code: "lease-unavailable",
  });
});
