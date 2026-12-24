// Scope: repair wait deadlines as seen in Work, Inbox and round admission.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  askChanges,
  askSnapshot,
  HEAD_A,
  mine,
  OPEN_POLICY,
  readyPullFacts,
  takeOver,
} from "./hub-viewer-inbox-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  keepPull,
  MINUTE,
  openWork,
  PULL,
  WIDGETS,
} from "./hub-work-fixture.ts";

async function snapshot(hub: TestHub, query: object) {
  const answer = await askSnapshot(hub, query);
  expect(answer.status).toBe(200);
  return answer.payload as unknown as ViewerSnapshotReply["payload"];
}

async function changes(hub: TestHub, cursor: string) {
  const answer = await askChanges(hub, { cursor });
  expect(answer.status).toBe(200);
  return answer.payload as unknown as ViewerBatchReply["payload"];
}

const reviewWitness = {
  mode: "review_object" as const,
  logins: ["reviewer"],
  requireBot: true,
  stickyMarker: "",
  shaMarker: "",
};

test.each(["checks", "reviewer", "review-witness", "evidence"] as const)(
  "a repair wait for %s expires once and clears on progress or a new head",
  async (reason) => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    await hub.admin.allowViewer({ ...terms, ...mine });
    const noticeReason = reason === "review-witness" ? "reviewer" : reason;
    const policy = {
      ...OPEN_POLICY,
      requiredChecks: reason === "checks" ? ["gates"] : [],
      reviewerPattern: reason === "reviewer" ? "^review$" : null,
      reviewWitness: reason === "review-witness" ? reviewWitness : null,
    };
    const read = async (
      headSha: string,
      phase: "waiting" | "finished" | "incomplete" = "waiting",
    ) => {
      const { facts, readiness } = readyPullFacts({
        headSha,
        unresolvedThreadCount: 1,
      });
      await keepPull(hub, scratch.clock.now(), undefined, {
        facts,
        readiness: {
          ...readiness,
          earlierLine: {},
          policy: phase === "finished" ? OPEN_POLICY : policy,
          checks:
            phase !== "finished" &&
            (phase === "incomplete" || reason === "evidence")
              ? null
              : [],
          points:
            phase === "incomplete"
              ? null
              : reason === "review-witness" && phase !== "finished"
                ? []
                : [{ id: "thread-1", revision: 1 }],
        },
      });
    };
    const available = () => hub.hub.roundsToOffer(FORGE, WIDGETS.repositoryId);
    await read(HEAD_A);
    await takeOver(hub, 7);
    expect(available()).toEqual([]);

    scratch.advance(59 * MINUTE);
    await read(HEAD_A, "incomplete");
    scratch.advance(MINUTE - 1);
    await read(HEAD_A);
    const before = await snapshot(hub, { views: ["work", "inbox"] });
    expect(before.inbox).toEqual([]);

    scratch.advance(1);
    const added = await changes(hub, before.cursor);
    expect(added.inboxUpdates).toEqual([
      expect.objectContaining({
        workId: PULL,
        summary: expect.stringContaining(
          reason === "evidence" ? "could not read" : noticeReason,
        ),
      }),
    ]);
    expect(added.updates).toContainEqual(
      expect.objectContaining({
        workId: PULL,
        reason: expect.stringContaining(noticeReason),
        blockerKinds: expect.arrayContaining(["human-decision"]),
      }),
    );
    expect(available()).toEqual([]);
    const inboxId = added.inboxUpdates?.[0]?.inboxId;
    assert(inboxId && added.cursor);

    scratch.advance(MINUTE);
    await read(HEAD_A);
    const unchanged = await changes(hub, added.cursor);
    expect(unchanged.inboxUpdates ?? []).toEqual([]);
    expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([
      expect.objectContaining({ inboxId }),
    ]);

    await read(HEAD_A, "finished");
    const progressed = await changes(hub, unchanged.cursor ?? added.cursor);
    expect(progressed.inboxRemovals).toContain(inboxId);
    expect(available()).toEqual([PULL]);

    await read(HEAD_A);
    scratch.advance(60 * MINUTE);
    await read(HEAD_A);
    const waitingAgain = await snapshot(hub, { views: ["inbox"] });
    expect(waitingAgain.inbox).toEqual([
      expect.objectContaining({
        workId: PULL,
        inboxId: expect.not.stringMatching(inboxId),
      }),
    ]);

    await read("d".repeat(40));
    const moved = await changes(hub, waitingAgain.cursor);
    expect(moved.inboxRemovals).toContain(waitingAgain.inbox[0]?.inboxId);
    expect(available()).toEqual([]);
    expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);
  },
);

test("an unanswered readiness fetch only ages the head it asked about", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const ready = readyPullFacts();
  await keepPull(hub, scratch.clock.now(), undefined, {
    ...ready,
    readiness: { ...ready.readiness, earlierLine: {} },
  });
  await takeOver(hub, 7);
  const ref = sourceItemOf(PULL);
  assert(ref);
  const failRead = () =>
    hub.hub.recordReadinessAttempt({
      ...hub.hub.captureSourceTarget({
        partition: ref.partition,
        target: ref.item,
      }),
      atMs: scratch.clock.now(),
      sent: false,
    });

  scratch.advance(MINUTE);
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { ...ready.facts, headSha: "d".repeat(40) },
  });
  await failRead();
  scratch.advance(59 * MINUTE);
  const before = await snapshot(hub, { views: ["inbox"] });
  expect(before.inbox).toEqual([]);
  await failRead();
  scratch.advance(MINUTE);
  const expired = await changes(hub, before.cursor);
  expect(expired.inboxUpdates).toEqual([
    expect.objectContaining({
      workId: PULL,
      summary: expect.stringContaining("could not read"),
    }),
  ]);
  const inboxId = expired.inboxUpdates?.[0]?.inboxId;
  assert(expired.cursor && inboxId);
  const thirdHead = { ...ready.facts, headSha: "e".repeat(40) };
  await keepPull(hub, scratch.clock.now(), undefined, { facts: thirdHead });
  await failRead();
  const moved = await changes(hub, expired.cursor);
  expect(moved.inboxRemovals).toEqual([inboxId]);
  expect(hub.hub.roundsToOffer(FORGE, WIDGETS.repositoryId)).toEqual([]);
});

test("a missing witness does not age a reviewer wait while a review point is actionable", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const { facts, readiness } = readyPullFacts({ unresolvedThreadCount: 1 });
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts,
    readiness: {
      ...readiness,
      earlierLine: {},
      policy: { ...OPEN_POLICY, reviewWitness },
      points: [{ id: "thread-1", revision: 1 }],
    },
  });
  await takeOver(hub, 7);
  const ref = sourceItemOf(PULL);
  assert(ref);
  expect(hub.hub.roundsToOffer(FORGE, WIDGETS.repositoryId)).toEqual([PULL]);
  scratch.advance(59 * MINUTE);
  expect(
    await hub.hub.recordCoverageGap({
      partition: ref.partition,
      target: ref.item,
      reason: "server-fault",
      holdUntilAtMs: null,
      observedAtMs: scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true, changed: true });
  scratch.advance(MINUTE);
  const stillWaiting = await snapshot(hub, { views: ["inbox"] });
  expect(stillWaiting.inbox).toEqual([]);
  scratch.advance(59 * MINUTE);
  const expired = await changes(hub, stillWaiting.cursor);
  expect(expired.inboxUpdates).toEqual([
    expect.objectContaining({
      workId: PULL,
      summary: expect.stringContaining("could not read"),
    }),
  ]);
});

test("Work keeps the source retry time when a repair wait expires", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const ready = readyPullFacts();
  await keepPull(hub, scratch.clock.now(), undefined, {
    ...ready,
    readiness: { ...ready.readiness, earlierLine: {} },
  });
  await takeOver(hub, 7);
  const ref = sourceItemOf(PULL);
  assert(ref);
  const observedAtMs = scratch.clock.now() + MINUTE;
  scratch.advance(MINUTE);
  const holdUntilAtMs = observedAtMs + 61 * MINUTE;
  expect(
    await hub.hub.recordCoverageGap({
      partition: ref.partition,
      target: ref.item,
      reason: "incomplete-read",
      holdUntilAtMs,
      observedAtMs,
    }),
  ).toMatchObject({ ok: true, changed: true });
  scratch.advance(60 * MINUTE);
  const snap = await snapshot(hub, { views: ["work"] });
  const reason = snap.rows.find(({ workId }) => workId === PULL)?.reason;
  const next = Temporal.Instant.fromEpochMilliseconds(holdUntilAtMs).toString();
  expect(reason).toMatch(/^Jig did not get enough evidence in time/);
  expect(reason).toContain(`Jig tries again after ${next}.`);
});
