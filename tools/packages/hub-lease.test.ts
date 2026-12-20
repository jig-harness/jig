// The claim, renewal and release of work over the signed host listener, with
// a Hub's real storage. The offers are written to storage by the test.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import type { OfferedTarget } from "../../packages/hub/src/work/leases.ts";
import {
  assignment,
  branch,
  observation,
  trusted,
} from "../design/hub-storage-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  type Scratch,
  signedBy,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";

const MINUTE = 60_000;
const hex = (digit: string) => digit.repeat(32);
const OFFER = hex("a");
const target: OfferedTarget = {
  targetKind: "pickup",
  itemId: "12",
  baseSha: "b".repeat(40),
};

type Host = ReturnType<typeof openHost>;

async function offer(
  hub: TestHub,
  scratch: Scratch,
  host: Host,
  edit: { offerId?: string; workId?: string; evaluation?: number } = {},
) {
  const { hub: storage } = hub;
  const partition = trackerPartition(observation.sourceInstanceId);
  await storage.addPartition(partition);
  await storage.addPartition(repoPartition("forge", "repository"));
  await storage.recordSourceObservation({
    ...trusted,
    kind: "tracker",
    observation,
  });
  const waiting = storage.nextSourceInvalidation(partition);
  if (waiting) {
    assert((await storage.applySourceInvalidation(waiting)).ok);
    assert((await storage.confirmSourceInvalidation(waiting, 110)).ok);
    position = waiting;
  }
  const { hostId, incarnation, grantRevision } = host.state.current();
  const recorded = await storage.recordWorkOffer({
    hostId,
    boot: incarnation,
    grantRevision,
    workId: "work",
    offerId: OFFER,
    target: "item:12",
    evidenceRevision: 1,
    evaluation: 1,
    remaining: 3,
    expiresAtMs: scratch.clock.now() + MINUTE,
    targets: [branch, assignment],
    inputs: [position],
    ...edit,
  });
  assert(recorded.ok, JSON.stringify(recorded));
}
let position: Parameters<TestHub["hub"]["confirmSourceInvalidation"]>[0];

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
  return { hub, host, claim, renew, release };
}

const leaseOf = (reply: { payload: object }) =>
  (reply.payload as { leaseId: string }).leaseId;

test("one offer has one winner, and a lost reply gets the first answer again", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using hub = w.hub;
  await offer(hub, scratch, w.host);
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

test("another host can neither claim an offer nor renew or release its lease", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using hub = w.hub;
  const other = openHost(scratch, hub, "other");
  await other.join();
  await offer(hub, scratch, w.host);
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
  await using hub = w.hub;
  await offer(hub, scratch, w.host);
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
  expect(await w.renew(leaseId)).toMatchObject({
    payload: { results: [{ status: "renewed" }] },
  });
  scratch.advance(5 * MINUTE);
  expect(await w.renew(leaseId)).toMatchObject({
    payload: { results: [{ leaseId, status: "lease-expired" }] },
  });
});

for (const action of ["hold", "stop"] as const)
  test(`a renewal of work with a recorded ${action} answers work-stopped`, async () => {
    using scratch = enrollmentScratch();
    const w = await world(scratch);
    await using hub = w.hub;
    await offer(hub, scratch, w.host);
    const leaseId = leaseOf(await w.claim());
    await hub.hub.recordWorkControl({
      requestId: "control",
      target: "work",
      action,
      actor: "operator",
      revision: 1,
    });
    expect(await w.renew(leaseId)).toMatchObject({
      payload: {
        results: [{ leaseId, status: "work-stopped", stopReason: action }],
      },
    });
  });

test("a release frees the work for a new offer and repeats its answer", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using hub = w.hub;
  await offer(hub, scratch, w.host);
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
  await offer(hub, scratch, w.host, { offerId: hex("c"), evaluation: 2 });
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
  await using hub = w.hub;
  await offer(hub, scratch, w.host);
  const leaseId = leaseOf(await w.claim());
  await w.host.restart();
  expect(await w.renew(leaseId)).toMatchObject({
    payload: { results: [{ leaseId, status: "incarnation-fenced" }] },
  });
  expect(await w.release(leaseId)).toMatchObject({ status: 200 });
});

test("leases and their ends survive a restart of the Hub", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using hub = w.hub;
  await offer(hub, scratch, w.host);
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
