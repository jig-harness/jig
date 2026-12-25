// Scope: which write still has to carry a closed pull request over to the work
// partition, on each engine that stores a Hub.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  type RecoveredHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const FORGE = "github.com";
const REPOSITORY = "1001";
const ISSUE = `issue:${FORGE}:${REPOSITORY}:12`;
const ISSUE_READ = {
  partition: trackerPartition(FORGE),
  target: JSON.stringify([REPOSITORY, "12"]),
};
const PULL = {
  partition: repoPartition(FORGE, REPOSITORY),
  target: '["pull",7]',
};

async function read(
  hub: RecoveredHubStorage,
  state: "open" | "closed" | "merged",
  atMs: number,
  isLinked = true,
) {
  const stored = await hub.recordTrustedRead({
    captured: hub.captureSourceTarget(PULL),
    sourceUpdatedAtMs: atMs,
    coverage: "complete",
    reads: [
      {
        kind: "forge",
        repositoryId: REPOSITORY,
        observation: {
          sourceInstanceId: FORGE,
          repo: "sample/widgets",
          prNumber: 7,
          state,
          observedAtMs: atMs,
          headSha: "a".repeat(40),
          baseSha: "b".repeat(40),
          mergeableState: "clean",
          unresolvedThreadCount: 0,
        },
      },
    ],
    links: [
      {
        producer: FORGE,
        scope: REPOSITORY,
        factFamily: "closing-references",
        relation: "closes",
        peers: isLinked
          ? [{ partition: ISSUE_READ.partition, item: ISSUE_READ.target }]
          : [],
      },
    ],
  });
  expect(stored).toMatchObject({ ok: true });
}

async function readIssue(hub: RecoveredHubStorage, atMs: number) {
  const { partition } = ISSUE_READ;
  expect(await hub.addPartition(partition)).toMatchObject({ ok: true });
  const stored = await hub.recordTrustedRead({
    captured: hub.captureSourceTarget(ISSUE_READ),
    sourceUpdatedAtMs: atMs,
    coverage: "complete",
    reads: [
      {
        kind: "tracker",
        verifiedRepositoryId: REPOSITORY,
        observation: {
          sourceInstanceId: FORGE,
          namespace: REPOSITORY,
          itemId: "12",
          state: "open",
          title: "Sample issue",
          observedAtMs: atMs,
        },
      },
    ],
  });
  expect(stored).toMatchObject({ ok: true });
}

/** Make the two writes that carry the oldest change of the pull request over. */
async function carry(hub: RecoveredHubStorage) {
  const next = hub.nextSourceInvalidation(PULL.partition);
  assert(next);
  expect(await hub.applySourceInvalidation(next)).toMatchObject({ ok: true });
  expect(await hub.confirmSourceInvalidation(next, 300)).toMatchObject({
    ok: true,
  });
}

async function opened(f: ReturnType<typeof recoveryFixture>) {
  const hub = await open(f, { now: () => 300 });
  expect(await hub.addPartition(PULL.partition)).toMatchObject({ ok: true });
  return hub;
}

const step = (watermark: number) => ({
  position: { ...PULL, watermark },
  atMs: 300,
});

test("a closed pull request has a step left until both writes are made", async () => {
  using f = recoveryFixture();
  using hub = await opened(f);
  const next = () => hub.closedPullStep(ISSUE, "dispatch");
  await read(hub, "open", 210);
  expect(next()).toBeUndefined();
  // Both reads wait, so the older one goes first.
  await read(hub, "closed", 220);
  expect(next()).toEqual(step(1));
  await carry(hub);
  expect(next()).toEqual(step(2));
  expect(hub.linkedPullsInTheWay(ISSUE)).toMatchObject([{ current: false }]);
  const { position } = next() ?? {};
  assert(position);
  expect(await hub.applySourceInvalidation(position)).toMatchObject({
    ok: true,
  });
  expect(next()).toEqual(step(2));
  expect(await hub.confirmSourceInvalidation(position, 300)).toMatchObject({
    ok: true,
  });
  expect(next()).toBeUndefined();
  expect(hub.linkedPullsInTheWay(ISSUE)).toEqual([]);

  // Merged, or changed since it was read: carrying it over would not free it.
  await read(hub, "closed", 230);
  expect(next()).toEqual(step(3));
  expect(
    await hub.recordWebhookDelivery({
      ...PULL,
      authenticatedIdentity: "reopened",
      bodyDigest: `sha256:${"f".repeat(64)}`,
      receivedAtMs: 240,
    }),
  ).toMatchObject({ ok: true });
  expect(next()).toBeUndefined();
  await read(hub, "merged", 250);
  expect(next()).toBeUndefined();
});

test("only a retry, or a dispatch after one, waits for the pull request of an earlier attempt", async () => {
  using f = recoveryFixture();
  using hub = await opened(f);
  await readIssue(hub, 205);
  await read(hub, "closed", 210, false);
  expect(hub.closedPullStep(ISSUE, "retry")).toBeUndefined();
  f.db
    .query(
      `INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
        VALUES ('work',?,'target',1,1,0,'{}')`,
    )
    .run(ISSUE);
  f.db
    .query(
      `INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
        VALUES ('work',?,1,'runner','boot',1,'lease',200,'completed',100)`,
    )
    .run(ISSUE);
  // The Hub opened this pull request itself. Nothing says that it closes the
  // issue.
  f.db
    .query(
      `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
        VALUES ('work','opened',?,1,?,'forge.write',?,'digest',200,'confirmed-applied',?,150)`,
    )
    .run(
      ISSUE,
      "c".repeat(32),
      JSON.stringify({ action: "pr-open" }),
      JSON.stringify({ appliedProof: { forgeRecordId: "7" } }),
    );
  expect(hub.closedPullStep(ISSUE, "retry")).toEqual(step(1));
  expect(hub.closedPullStep(ISSUE, "dispatch")).toBeUndefined();
});
