import { expect, test } from "bun:test";
import { readRepositoryMergeability } from "../../packages/hub/src/intake/github-base-mergeability.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { ask, frame } from "./hub-viewer-requests.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { openWork } from "./hub-work-fixture.ts";
import {
  browserPost,
  wish,
  configuredPublisher,
  firstControl,
  keep,
} from "./hub-merge-fixture.ts";

const partition = repoPartition("github.com", "1001");
const currentTip = "d".repeat(40);
const earlierTip = "c".repeat(40);
const recordPush = (
  hub: Awaited<ReturnType<typeof openWork>>,
  sha: string,
  time: number,
) =>
  hub.hub.recordWebhookDelivery({
    partition,
    target: '["base","main"]',
    authenticatedIdentity: `push-${sha}`,
    bodyDigest: `sha256:${sha[0]?.repeat(64)}`,
    receivedAtMs: time,
    baseMove: { ref: "main" },
    baseOnly: true,
  });

async function snapshotPull(
  hub: Awaited<ReturnType<typeof openWork>>,
  headers: Record<string, string>,
  number: number,
) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    headers,
    frame("viewer.snapshot", { views: ["work"] }),
  );
  expect(reply.status).toBe(200);
  return (reply.payload as unknown as { rows: { workId: string }[] }).rows.find(
    ({ workId }) => workId === `pull:github.com:1001:${number}`,
  );
}

test("a late old push cannot prevent a trusted read of the current tip", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["widget.ts"] });
  expect(await recordPush(hub, currentTip, scratch.clock.now())).toMatchObject({
    ok: true,
  });
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    base: currentTip,
    paths: ["widget.ts"],
  });
  expect((await firstControl(hub, headers)).button).toBe("merge");
  scratch.advance(1);
  expect(await recordPush(hub, earlierTip, scratch.clock.now())).toMatchObject({
    ok: true,
  });
  await hub.restart();
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    base: currentTip,
    paths: ["widget.ts"],
  });
  expect((await firstControl(hub, headers)).button).toBe("merge");
});

test("a force push back to a formerly seen tip withdraws readiness after a missed push", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["widget.ts"] });
  expect(await recordPush(hub, earlierTip, scratch.clock.now())).toMatchObject({
    ok: true,
  });
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    base: earlierTip,
    paths: ["widget.ts"],
  });
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    base: currentTip,
    paths: ["widget.ts"],
  });
  expect(await snapshotPull(hub, headers, 7)).toMatchObject({
    mergeReadiness: "ready",
  });
  scratch.advance(1);
  expect(
    await hub.hub.recordWebhookDelivery({
      partition,
      target: '["base","main"]',
      authenticatedIdentity: "force-back-to-c",
      bodyDigest: `sha256:${"e".repeat(64)}`,
      receivedAtMs: scratch.clock.now(),
      baseMove: { ref: "main" },
      baseOnly: true,
    }),
  ).toMatchObject({ ok: true, changed: true });
  expect(await snapshotPull(hub, headers, 7)).toMatchObject({
    mergeReadiness: "checking",
  });
});

test("the hub refuses an old Merge press after a force push back", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["widget.ts"] });
  expect(await recordPush(hub, earlierTip, scratch.clock.now())).toMatchObject({
    ok: true,
  });
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    base: earlierTip,
    paths: ["widget.ts"],
  });
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    base: currentTip,
    paths: ["widget.ts"],
  });
  expect(await snapshotPull(hub, headers, 7)).toMatchObject({
    mergeReadiness: "ready",
  });
  const prior = await firstControl(hub, headers);
  scratch.advance(1);
  expect(
    await hub.hub.recordWebhookDelivery({
      partition,
      target: '["base","main"]',
      authenticatedIdentity: "force-back-to-c",
      bodyDigest: `sha256:${"e".repeat(64)}`,
      receivedAtMs: scratch.clock.now(),
      baseMove: { ref: "main" },
      baseOnly: true,
    }),
  ).toMatchObject({ ok: true, changed: true });
  expect(
    await browserPost(hub, headers, "wish", wish(prior.evidenceRevision)),
  ).toMatchObject({ status: 409, payload: { code: "stale-revision" } });
});

test("failed answers end checking, explain the last attempt and a closure settles the row", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  await recordPush(hub, earlierTip, scratch.clock.now());
  const selection = () => ({ now: scratch.clock.now() });
  const capture = () =>
    hub.hub
      .captureMergeability(partition, "", selection())
      .find(({ number }) => number === 7);
  for (const wait of [0, 60_000, 180_000, 360_000]) {
    scratch.advance(wait);
    const pull = capture();
    expect(pull?.due).toBe(true);
    if (!pull) throw new Error("Missing pull");
    expect(
      await hub.hub.recordMergeability(
        partition,
        [{ ...pull, answer: null }],
        scratch.clock.now(),
      ),
    ).toMatchObject({ ok: true, changed: true });
  }
  expect(await snapshotPull(hub, headers, 7)).toMatchObject({
    mergeReadiness: "blocked",
    checking: false,
    reason: expect.stringMatching(/^The forge gave no answer\. Last asked /),
  });
  const previous = capture();
  expect(previous?.due).toBe(false);
  if (!previous) throw new Error("Missing pull");
  const now = scratch.clock.now();
  const manual = hub.hub.captureMergeability(partition, "", {
    now: now + 1,
    views: new Map([[7, { at: now + 1, again: now + 1 }]]),
  });
  expect(manual[0]?.due).toBe(true);
  expect(
    await hub.hub.recordMergeability(
      partition,
      [
        {
          ...previous,
          answer: { number: 7, ended: "merged" },
        },
      ],
      now + 1,
    ),
  ).toMatchObject({ ok: true, changed: true });
  expect(capture()).toBeUndefined();
  expect(await snapshotPull(hub, headers, 7)).toBeUndefined();
});

test("owner batch publishes only a comparison the same answer ties to the current tip", async () => {
  const repository = { owner: "sample", ownerId: "9" };
  const repositories = new Map([
    ["10", { ...repository, repositoryId: "10", name: "widgets" }],
    ["11", { ...repository, repositoryId: "11", name: "parts" }],
  ]);
  const head = "a".repeat(40);
  const old = {
    state: "OPEN",
    headRefOid: head,
    baseRefName: "main",
    baseRefOid: earlierTip,
    baseRef: { target: { oid: currentTip } },
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    potentialMergeCommit: {
      parents: { nodes: [{ oid: earlierTip }, { oid: head }] },
    },
  };
  let requests = 0;
  const result = await readRepositoryMergeability(
    [
      { repositoryId: "10", numbers: [7, 8] },
      { repositoryId: "11", numbers: [9] },
    ],
    repositories,
    (first, others) => {
      expect(first.name).toBe("widgets");
      expect(others.map(({ name }) => name)).toEqual(["parts"]);
      return {
        startedAtMs: 1,
        authorityGeneration: 1,
        async page({ query }) {
          requests += 1;
          expect(query).toContain("r1: repository");
          expect(query).toContain("potentialMergeCommit");
          return {
            ok: true,
            value: {
              authorityGeneration: 1,
              data: {
                r0: {
                  databaseId: 10,
                  owner: { databaseId: 9 },
                  p0: { ...old, number: 7 },
                  p1: {
                    ...old,
                    number: 8,
                    potentialMergeCommit: {
                      parents: { nodes: [{ oid: currentTip }, { oid: head }] },
                    },
                  },
                },
                r1: {
                  databaseId: 11,
                  owner: { databaseId: 9 },
                  p0: { number: 9, state: "CLOSED" },
                },
              },
            },
          };
        },
      };
    },
  );
  expect(requests).toBe(1);
  expect(result).toMatchObject({
    ok: true,
    value: [
      [
        { number: 7, state: "unknown" },
        { number: 8, state: "clean" },
      ],
      [{ number: 9, ended: "closed" }],
    ],
  });
});
