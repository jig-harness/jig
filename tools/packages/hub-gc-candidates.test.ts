import { expect, test } from "bun:test";
import { attemptBranch } from "@jig/protocol/attempt-branch";
import { isGcCandidatesReply } from "@jig/protocol/contract";
import { openHost, request, signedBy } from "./hub-enrollment-fixture.ts";
import {
  claim,
  deliver,
  LEASE,
  openOffers,
  PARTITION,
  REPO,
  SCOPE,
  stop,
  TARGET,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { issueAnswer } from "./hub-read-fixture.ts";

test("the signed cleanup advisory names only ended work of the claimant in scope", async () => {
  await using world = await openOffers();
  const { hub, host, feed, scratch, reads } = world;
  await world.join();
  await feed.poll(null);
  await world.dispatch();
  expect(await claim(world, await feed.poll(null), LEASE)).toMatchObject({
    ok: true,
  });
  const neighbor = openHost(scratch, hub, "neighbor");
  await neighbor.join({ ...request, scope: SCOPE });

  function ask(path: string, from: typeof host, kind: string, payload: object) {
    const enrollment = from.state.current();
    return signedBy(
      enrollment,
      hub.pin,
      scratch.clock,
      path,
      { kind, v: 1, id: crypto.randomUUID(), payload },
      { "x-jig-recovery-epoch": String(enrollment.recoveryEpoch) },
    )();
  }
  async function candidates(from = host, sinceAtMs = 0) {
    const { status, ...reply } = await ask(
      "/v1/gc/candidates",
      from,
      "gc.candidates",
      { repo: REPO, maxItems: 1, sinceAtMs },
    );
    expect(status).toBe(200);
    if (!isGcCandidatesReply(reply))
      throw new Error("The Hub did not send a cleanup advisory");
    return reply.payload.candidates;
  }

  expect(await candidates()).toEqual([]);
  scratch.advance(1_000);
  const releasedAtMs = scratch.clock.now();
  expect(
    await ask("/v1/lease/release", host, "lease.release", {
      idempotencyKey: "release",
      workId: WORK_ID,
      attempt: 1,
      leaseId: LEASE,
      reason: "completed",
    }),
  ).toMatchObject({ status: 200 });
  expect(await candidates()).toEqual([]);

  await deliver(world);
  reads.answer("JigIssue", () =>
    issueAnswer({
      state: "CLOSED",
      updatedAt: "2026-12-16T13:10:00Z",
    }),
  );
  expect(
    await reads.refresher.refresh(
      { partition: PARTITION, target: TARGET },
      AbortSignal.timeout(5_000),
    ),
  ).toMatchObject({ kind: "refreshed" });
  expect(await candidates(host, releasedAtMs)).toEqual([
    {
      workId: WORK_ID,
      branch: attemptBranch(WORK_ID, 1),
      safeToPruneAfterAtMs: releasedAtMs,
    },
  ]);
  expect(await candidates(host, releasedAtMs + 1)).toEqual([]);
  expect(await candidates(neighbor)).toEqual([]);
  expect(
    await ask("/v1/gc/candidates", host, "gc.candidates", {
      repo: "example-owner/other",
      maxItems: 1,
    }),
  ).toMatchObject({ status: 403, payload: { code: "outside-scope" } });

  expect(await stop(world, WORK_ID, "hold")).toMatchObject({ ok: true });
  expect(await candidates()).toEqual([]);
});
