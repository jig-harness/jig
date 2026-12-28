import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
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
import { pullTarget } from "../../packages/hub/src/intake/targets.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import {
  opened,
  openLedger,
  PATCH,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { issueAnswer, list, pullAnswer } from "./hub-read-fixture.ts";
import { review } from "./hub-rounds-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";

type World = Awaited<ReturnType<typeof openOffers>>;

function advisory({ hub, host, scratch }: World) {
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

  return { ask, candidates };
}

function earlierProposals({ hub }: World, before: number) {
  // Synthetic rows from the same clock tick exercise paging through rejected
  // rows without shortening the production page size.
  using db = new Database(hub.config.databasePath);
  const add = db.transaction(() => {
    for (let attempt = 2; attempt <= 202; attempt++) {
      db.run(
        `INSERT INTO attempt (
          p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,
          proposal,terminal,granted_ms
        ) SELECT p,work_id,?,host_id,boot,generation,?,expires_ms,
          '{}','released:completed',granted_ms FROM attempt WHERE attempt_no=1`,
        [attempt, `fixture-${attempt}`],
      );
      db.run(
        `INSERT INTO attempt_recovery
        SELECT p,work_id,?,offer_id,grant_rev FROM attempt_recovery WHERE attempt_no=1`,
        [attempt],
      );
      db.run(
        `INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
        VALUES ('work','attempt-contact',?,?,?,?,'{}')`,
        [WORK_ID, attempt, WORK_ID, before],
      );
    }
  });
  add();
}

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

  const { ask, candidates } = advisory(world);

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
  earlierProposals(world, releasedAtMs - 1);
  expect(await candidates()).toEqual([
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

  // Unsettled work and a hold label each keep the workspace.
  using db = new Database(hub.config.databasePath);
  db.run(
    "INSERT INTO exclusive_target VALUES ('work','branch','ref',?,1,'r')",
    [WORK_ID],
  );
  expect(await candidates()).toEqual([]);
  db.run("DELETE FROM exclusive_target WHERE resource_id='ref'");
  expect(await candidates()).toHaveLength(1);
  for (const [minute, names, left] of [
    [11, ["jig:hold"], 0],
    [12, [], 1],
  ] as const) {
    await deliver(world);
    reads.answer("JigIssue", () =>
      issueAnswer({
        state: "CLOSED",
        updatedAt: `2026-12-16T13:${minute}:00Z`,
        labels: list(names.map((name) => ({ name }))),
      }),
    );
    expect(
      await reads.refresher.refresh(
        { partition: PARTITION, target: TARGET },
        AbortSignal.timeout(5_000),
      ),
    ).toMatchObject({ kind: "refreshed" });
    expect(await candidates()).toHaveLength(left);
  }

  expect(await stop(world, WORK_ID, "hold")).toMatchObject({ ok: true });
  expect(await candidates()).toEqual([]);
});

test("an already published proposal can be collected once its pull request closes", async () => {
  await using world = await openOffers();
  const { hub, host, feed, scratch, reads } = world;
  await world.join();
  await feed.poll(null);
  await world.dispatch();
  const served = await feed.poll(null);
  expect(await claim(world, served, LEASE)).toMatchObject({ ok: true });
  const event = served.events[0];
  if (event?.kind !== "work.offered") throw new Error("nothing was offered");
  const { grantRevision, evidenceRevision } = event.payload;
  const lease = {
    workId: WORK_ID,
    attempt: 1,
    leaseId: LEASE,
    grantRevision,
    evidenceRevision,
  };
  expect(
    await hub.hub.recordWorkResult({
      hostId: host.state.current().hostId,
      id: "proposal",
      authorityGeneration: 1,
      nowMs: scratch.clock.now(),
      result: {
        ...lease,
        idempotencyKey: "proposal",
        resultKind: "proposal",
        outcome: "proposed",
        patchDigest: PATCH,
        completedAtMs: scratch.clock.now(),
      },
    }),
  ).toMatchObject({ ok: true });
  using ledger = openLedger(
    join(scratch.directory, "host"),
    INSTANCE_ID,
    scratch.clock.now,
  );
  const branch = attemptBranch(WORK_ID, 1);
  expect(
    await ledger.perform(
      lease,
      { ...push, target: { ...push.target, repo: REPO, branch } },
      async () => ({ applied: pushed }),
    ),
  ).toMatchObject({ state: "applied", reported: true });
  expect(
    await ledger.perform(
      lease,
      {
        ...pullRequest,
        target: { ...pullRequest.target, repo: REPO, headBranch: branch },
      },
      async () => ({
        applied: {
          ...opened,
          pullRequest: {
            ...opened.pullRequest,
            repo: REPO,
            headBranch: branch,
          },
        },
      }),
    ),
  ).toMatchObject({ state: "applied", reported: true });
  const { ask, candidates } = advisory(world);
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

  const partition = repoPartition(FORGE, String(REPO_ID));
  if (!hub.hub.partitionHead(partition))
    expect(await hub.hub.addPartition(partition)).toMatchObject({ ok: true });
  const readPull = async (state: "OPEN" | "CLOSED", minute: number) => {
    reads.answer("JigPullReadiness", () =>
      pullAnswer(
        review(
          {},
          { state, number: 7, updatedAt: `2026-12-16T13:${minute}:00Z` },
        ),
      ),
    );
    expect(
      await reads.refresher.refresh(
        { partition, target: pullTarget(7) },
        AbortSignal.timeout(5_000),
      ),
    ).toMatchObject({ kind: "refreshed" });
  };
  await readPull("OPEN", 10);
  expect(await candidates()).toEqual([]);
  await readPull("CLOSED", 11);
  expect(await candidates()).toMatchObject([{ workId: WORK_ID, branch }]);
});
