import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { readRepositoryMergeability } from "../../packages/hub/src/intake/github-base-mergeability.ts";
import { createSourceRefresher } from "../../packages/hub/src/intake/index.ts";
import { unread } from "../../packages/hub/src/intake/read.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import type { ViewerSnapshotReply } from "../../packages/protocol/src/contract/entry.ts";
import { ask, frame } from "./hub-viewer-requests.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { keepPull, openWork } from "./hub-work-fixture.ts";
import {
  browserPost,
  wish,
  configuredPublisher,
  publisherPoll,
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

async function snapshot(
  hub: Awaited<ReturnType<typeof openWork>>,
  headers: Record<string, string>,
) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    headers,
    frame("viewer.snapshot", { views: ["work"] }),
  );
  expect(reply.status).toBe(200);
  return reply.payload as unknown as ViewerSnapshotReply["payload"];
}

async function snapshotPull(
  hub: Awaited<ReturnType<typeof openWork>>,
  headers: Record<string, string>,
  number: number,
) {
  return (await snapshot(hub, headers)).rows.find(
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

test("a full read keeps the wait for readiness, and a successful one restores it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const ref = { partition, target: '["pull",7]' };
  await recordPush(hub, earlierTip, scratch.clock.now());
  const startedAt = scratch.clock.now();
  const lightweight = () =>
    hub.hub
      .captureMergeability(partition, "", { now: scratch.clock.now() })
      .find(({ number }) => number === 7);
  const succeedLightweight = async (at: number) => {
    const pull = lightweight();
    if (!pull) throw new Error("Missing pull");
    expect(
      await hub.hub.recordMergeability(
        partition,
        [
          {
            ...pull,
            answer: {
              number: 7,
              base: "b".repeat(40),
              head: "a".repeat(40),
              ref: "main",
              state: "clean",
            },
          },
        ],
        at,
      ),
    ).toMatchObject({ ok: true, changed: true });
  };
  await succeedLightweight(startedAt);
  expect(await snapshotPull(hub, headers, 7)).toMatchObject({
    mergeReadiness: "checking",
  });
  for (const wait of [0, 60_000, 180_000, 360_000]) {
    scratch.advance(wait);
    expect(
      await hub.hub.recordCoverageGap({
        ...ref,
        reason: "quota-wait",
        holdUntilAtMs: scratch.clock.now() + 300_000,
        observedAtMs: scratch.clock.now(),
        sent: true,
      }),
    ).toMatchObject({ ok: true, changed: true });
    if (wait === 180_000) await succeedLightweight(scratch.clock.now());
  }
  expect(await snapshotPull(hub, headers, 7)).toMatchObject({
    mergeReadiness: "blocked",
    checking: false,
    reason: expect.stringMatching(/^The forge gave no answer\. Last asked /),
  });
  // The hub refuses a merge throughout the unconfirmed period.
  expect(await signed(publisherPoll)).toMatchObject({ status: 200 });
  expect((await firstControl(hub, headers)).button).not.toBe("merge");
  // A successful full read restores normal readiness.
  scratch.advance(1_000);
  await keep(hub, scratch.clock.now(), { paths: ["widget.ts"] });
  expect(await snapshotPull(hub, headers, 7)).toMatchObject({
    mergeReadiness: "ready",
  });
  expect(await signed(publisherPoll)).toMatchObject({ status: 200 });
  expect((await firstControl(hub, headers)).button).toBe("merge");
});

test("the wait for a full readiness read lasts across restart and closes with the pull", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  const ref = { partition, target: '["pull",7]' };
  await recordPush(hub, earlierTip, scratch.clock.now());
  const initial = scratch.clock.now();
  scratch.advance(1);
  expect(
    await hub.hub.recordCoverageGap({
      ...ref,
      reason: "budget-exhausted",
      holdUntilAtMs: scratch.clock.now() + 300_000,
      observedAtMs: scratch.clock.now(),
      sent: false,
    }),
  ).toMatchObject({ ok: true, changed: true });
  scratch.advance(600_000);
  await hub.restart();
  const lost = new Date(initial).toISOString().slice(0, 16).replace("T", " ");
  const next = new Date(initial + 300_001)
    .toISOString()
    .slice(0, 16)
    .replace("T", " ");
  expect(await snapshotPull(hub, headers, 7)).toMatchObject({
    mergeReadiness: "blocked",
    checking: false,
    reason: `The forge gave no answer. Last asked ${lost} UTC. Jig has not read the pull request since ${lost} UTC. The next try is due after ${next} UTC.`,
  });
  // A later read that was actually sent is the one the page names.
  scratch.advance(60_000);
  expect(
    await hub.hub.recordCoverageGap({
      ...ref,
      reason: "budget-exhausted",
      holdUntilAtMs: scratch.clock.now() + 300_000,
      observedAtMs: scratch.clock.now(),
      sent: true,
    }),
  ).toMatchObject({ ok: true, changed: true });
  expect((await snapshotPull(hub, headers, 7))?.reason).toMatch(
    /^The forge gave no answer\. Last asked /,
  );
  const at = scratch.clock.now();
  // A refusal before sending does not move the last request actually sent.
  scratch.advance(60_000);
  expect(
    await hub.hub.recordCoverageGap({
      ...ref,
      reason: "budget-exhausted",
      holdUntilAtMs: scratch.clock.now() + 300_000,
      observedAtMs: scratch.clock.now(),
      sent: false,
    }),
  ).toMatchObject({ ok: true, changed: true });
  expect((await snapshotPull(hub, headers, 7))?.reason).toContain(
    `Last asked ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC.`,
  );
  const previous = lightweightPull(hub, scratch.clock.now());
  if (!previous) throw new Error("Missing pull");
  expect(
    await hub.hub.recordMergeability(
      partition,
      [{ ...previous, answer: { number: 7, ended: "merged" } }],
      scratch.clock.now() + 1,
    ),
  ).toMatchObject({ ok: true, changed: true });
  expect(await snapshotPull(hub, headers, 7)).toBeUndefined();
});

test("a background budget refusal records an unsent full readiness attempt", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  const ref = { partition, target: '["pull",7]' };
  await recordPush(hub, earlierTip, scratch.clock.now());
  const initial = scratch.clock.now();
  scratch.advance(1);
  const refresher = createSourceRefresher({
    storage: hub.hub,
    readers: [],
    nowMs: scratch.clock.now,
  });
  const at = scratch.clock.now();
  expect(
    await refresher.refreshBatch([ref], async () => [
      unread("budget-exhausted", at + 300_000, undefined, false),
    ]),
  ).toEqual([
    { kind: "unread", reason: "budget-exhausted", holdUntilAtMs: at + 300_000 },
  ]);
  scratch.advance(600_000);
  const lost = new Date(initial).toISOString().slice(0, 16).replace("T", " ");
  const next = new Date(initial + 300_001)
    .toISOString()
    .slice(0, 16)
    .replace("T", " ");
  expect(await snapshotPull(hub, headers, 7)).toMatchObject({
    mergeReadiness: "blocked",
    checking: false,
    reason: `The forge gave no answer. Last asked ${lost} UTC. Jig has not read the pull request since ${lost} UTC. The next try is due after ${next} UTC.`,
  });
});

test("a Work cursor sees readiness become unanswered at its deadline without writes", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  await recordPush(hub, earlierTip, scratch.clock.now());
  const started = scratch.clock.now();
  expect(
    await hub.hub.recordCoverageGap({
      partition,
      target: '["pull",7]',
      reason: "server-fault",
      holdUntilAtMs: null,
      observedAtMs: started,
    }),
  ).toMatchObject({ ok: true, changed: true });
  const before = await snapshot(hub, headers);
  expect(before.rows).toContainEqual(
    expect.objectContaining({
      workId: "pull:github.com:1001:7",
      mergeReadiness: "checking",
    }),
  );
  assert(before.cursor);
  const nextDeadline = hub.hub.dashboardDeadline(started);
  scratch.advance(600_000);
  expect(
    await ask(
      hub,
      "feed",
      "/feed/changes",
      headers,
      frame("viewer.changes", { cursor: before.cursor }),
    ),
  ).toMatchObject({
    status: 200,
    payload: {
      updates: expect.arrayContaining([
        expect.objectContaining({
          workId: "pull:github.com:1001:7",
          mergeReadiness: "blocked",
          reason: expect.stringMatching(/^The forge gave no answer/),
        }),
      ]),
    },
  });
  expect(nextDeadline).toBe(started + 600_000);
});

test.each(["ordinary", "partial", "missing checks"] as const)(
  "%s pull evidence preserves the wait and a stale Merge press is refused",
  async (kind) => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const { headers, signed } = await configuredPublisher(scratch, hub);
    const prior = await firstControl(hub, headers);
    expect(prior.button).toBe("merge");
    scratch.advance(1);
    await recordPush(hub, earlierTip, scratch.clock.now());
    expect(
      await hub.hub.recordCoverageGap({
        partition,
        target: '["pull",7]',
        reason: "server-fault",
        holdUntilAtMs: null,
        observedAtMs: scratch.clock.now(),
      }),
    ).toMatchObject({ ok: true, changed: true });

    scratch.advance(300_000);
    if (kind === "ordinary") await keepPull(hub, scratch.clock.now());
    else
      await keep(hub, scratch.clock.now(), {
        coverage: kind === "partial" ? "partial" : "complete",
        missingChecks: kind === "missing checks",
        paths: ["widget.ts"],
      });
    expect((await firstControl(hub, headers)).button).not.toBe("merge");
    expect(
      await browserPost(hub, headers, "wish", wish(prior.evidenceRevision)),
    ).toMatchObject({ status: 409, payload: { code: "stale-revision" } });

    scratch.advance(300_000);
    expect(await snapshotPull(hub, headers, 7)).toMatchObject({
      mergeReadiness: "blocked",
      checking: false,
      reason: expect.stringMatching(/^The forge gave no answer/),
    });
    expect((await firstControl(hub, headers)).button).not.toBe("merge");

    scratch.advance(1);
    await keep(hub, scratch.clock.now(), { paths: ["widget.ts"] });
    expect(await snapshotPull(hub, headers, 7)).toMatchObject({
      mergeReadiness: "ready",
    });
    expect(await signed(publisherPoll)).toMatchObject({ status: 200 });
    expect((await firstControl(hub, headers)).button).toBe("merge");
  },
);

test("a background refusal cannot start a readiness wait after a concurrent full answer", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  const ref = { partition, target: '["pull",7]' };
  await recordPush(hub, earlierTip, scratch.clock.now());
  scratch.advance(1);
  const record = hub.hub.recordReadinessAttempt;
  // The stand-in write below decides alone, so the full answer lands first.
  const { recordReadsTogether: _together, ...alone } = hub.hub;
  const refresher = createSourceRefresher({
    storage: {
      ...alone,
      async recordReadinessAttempt(attempt) {
        await keep(hub, scratch.clock.now(), { paths: ["widget.ts"] });
        return record(attempt);
      },
    },
    readers: [],
    nowMs: scratch.clock.now,
  });
  await refresher.refreshBatch([ref], async () => [
    unread("budget-exhausted", null, undefined, false),
  ]);
  scratch.advance(600_000);
  expect((await snapshotPull(hub, headers, 7))?.reason).not.toMatch(
    /^The forge gave no answer/,
  );
});

test("a sent attempt can settle after a newer unsent refusal", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  await recordPush(hub, earlierTip, scratch.clock.now());
  const captured = hub.hub.captureSourceTarget({
    partition,
    target: '["pull",7]',
  });
  scratch.advance(60_000);
  const earlier = scratch.clock.now();
  scratch.advance(60_000);
  const atMs = scratch.clock.now();
  const failure = { ...captured, atMs, sent: false };
  expect(await hub.hub.recordReadinessAttempt(failure)).toMatchObject({
    ok: true,
    changed: true,
  });
  expect(
    await hub.hub.recordReadinessAttempt({
      ...failure,
      atMs: earlier,
      sent: true,
    }),
  ).toMatchObject({
    ok: true,
    changed: true,
  });
  scratch.advance(600_000);
  const asked = new Date(earlier).toISOString().slice(0, 16).replace("T", " ");
  expect((await snapshotPull(hub, headers, 7))?.reason).toStartWith(
    `The forge gave no answer. Last asked ${asked} UTC. `,
  );
  const newer = { ...failure, atMs: scratch.clock.now(), sent: true };
  expect(await hub.hub.recordReadinessAttempt(newer)).toMatchObject({
    ok: true,
    changed: true,
  });
  expect(
    await hub.hub.recordReadinessAttempt({ ...newer, atMs: earlier }),
  ).toMatchObject({ ok: true, changed: false });
});

test("an unsent mergeability poll after a base move keeps the previous request time", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await configuredPublisher(scratch, hub);
  const record = async (sent: boolean) => {
    const capture = lightweightPull(hub, scratch.clock.now());
    assert(capture);
    expect(
      await hub.hub.recordMergeability(
        partition,
        [{ ...capture, answer: null }],
        scratch.clock.now(),
        sent,
      ),
    ).toMatchObject({ ok: true, changed: true });
  };
  await recordPush(hub, earlierTip, scratch.clock.now());
  const sentAt = scratch.clock.now();
  await record(true);
  scratch.advance(60_000);
  await recordPush(hub, currentTip, scratch.clock.now());
  scratch.advance(540_000);
  await record(false);
  const now = scratch.clock.now();
  const dueAfterAsk = (again: number) =>
    hub.hub
      .captureMergeability(partition, "", {
        now,
        views: new Map([[7, { at: now, again }]]),
      })
      .find(({ number }) => number === 7)?.due;
  expect(dueAfterAsk(sentAt - 1)).toBe(false);
  expect(dueAfterAsk(sentAt + 1)).toBe(true);
});

function lightweightPull(
  hub: Awaited<ReturnType<typeof openWork>>,
  now: number,
) {
  return hub.hub
    .captureMergeability(partition, "", { now })
    .find(({ number }) => number === 7);
}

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
