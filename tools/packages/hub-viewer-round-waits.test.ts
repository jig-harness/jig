// Scope: repair wait deadlines as seen in Work, Inbox and round admission.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { unaskedWork } from "../../packages/app/src/unasked-work.ts";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import {
  type CoverageGapReason,
  sourceItemOf,
} from "../../packages/hub/src/storage/index.ts";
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
  storeWork,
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
    /** The Hub reads the pull request about once a minute while it waits. */
    const readFor = async (minutes: number) => {
      for (let minute = 0; minute < minutes; minute++) {
        scratch.advance(MINUTE);
        await read(HEAD_A);
      }
    };
    await read(HEAD_A);
    await takeOver(hub, 7);
    expect(available()).toEqual([]);

    await readFor(58);
    scratch.advance(MINUTE);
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
    await readFor(60);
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

/** Attempts as the version before wrote them. */
const asVersionBefore = (hub: TestHub) =>
  storeWork(hub, (db) =>
    db.run(
      "UPDATE event_record SET body=json_remove(body,'$.next','$.unreadSince') WHERE family='readiness-attempt'",
    ),
  );

/** A pull request that Jig looks after, and the reads of it that fail. */
async function openPull(
  scratch: ReturnType<typeof enrollmentScratch>,
  waiting: Partial<PullReadinessFacts> = {},
) {
  const hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const { facts, readiness } = readyPullFacts({ unresolvedThreadCount: 1 });
  const read = (more: Partial<PullReadinessFacts> = waiting) =>
    keepPull(hub, scratch.clock.now(), undefined, {
      facts,
      readiness: {
        ...readiness,
        earlierLine: {},
        points: [{ id: "thread-1", revision: 1 }],
        ...more,
      },
    });
  await read();
  await takeOver(hub, 7);
  const ref = sourceItemOf(PULL);
  assert(ref);
  const target = { partition: ref.partition, target: ref.item };
  return {
    hub,
    read,
    /** The background poll found the hour's request share spent. */
    async refuse(
      holdUntilAtMs = scratch.clock.now() + 60 * MINUTE,
      sent = false,
    ) {
      const captured = hub.hub.captureSourceTarget(target);
      expect(
        await hub.hub.recordReadinessAttempt({
          ...captured,
          atMs: scratch.clock.now(),
          sent,
          holdUntilAtMs,
        }),
      ).toMatchObject({ ok: true });
      return holdUntilAtMs;
    },
    async fail(reason: CoverageGapReason, holdUntilAtMs: number | null = null) {
      expect(
        await hub.hub.recordCoverageGap({
          ...target,
          reason,
          holdUntilAtMs,
          observedAtMs: scratch.clock.now(),
        }),
      ).toMatchObject({ ok: true, changed: true });
    },
    inbox: async () => (await snapshot(hub, { views: ["inbox"] })).inbox,
    reason: async () =>
      (await snapshot(hub, { views: ["work"] })).rows.find(
        ({ workId }) => workId === PULL,
      )?.reason,
    decision: () =>
      hub.hub.workItem(PULL, [WIDGETS.repositoryId])?.repair?.decision,
  };
}

const PENDING: Partial<PullReadinessFacts> = {
  policy: { ...OPEN_POLICY, requiredChecks: ["gates"] },
};
const UNDECIDED: Partial<PullReadinessFacts> = { mergeable: "UNKNOWN" };
const FINISHED: Partial<PullReadinessFacts> = { policy: OPEN_POLICY };
const minuteOf = (atMs: number) =>
  `${new Date(atMs).toISOString().slice(0, 16).replace("T", " ")} UTC`;

test.each(["quota-wait", "budget-exhausted", "server-fault"] as const)(
  "hours of reads that fail with %s hand no round to a person",
  async (reason) => {
    using scratch = enrollmentScratch();
    const on = await openPull(scratch, PENDING);
    await using hub = on.hub;
    for (let hour = 0; hour < 3; hour++) {
      scratch.advance(MINUTE);
      if (reason === "budget-exhausted") await on.refuse();
      else await on.fail(reason);
      scratch.advance(59 * MINUTE);
      expect(await on.inbox()).toEqual([]);
    }
    await hub.restart();
    expect(await on.inbox()).toEqual([]);
    await hub.restart(0, "restore");
    expect(on.decision()).toEqual({ kind: "wait", reason: "evidence" });
    await on.read(FINISHED);
    expect(on.decision()).toMatchObject({ kind: "round" });
  },
);

test("a Hub that stood still for hours hands no round to a person when it starts", async () => {
  using scratch = enrollmentScratch();
  const on = await openPull(scratch, PENDING);
  await using hub = on.hub;
  scratch.advance(3 * 60 * MINUTE);
  await hub.restart();
  expect(await on.inbox()).toEqual([]);
});

test("the first full read after an outage reports checks that never ended", async () => {
  using scratch = enrollmentScratch();
  const on = await openPull(scratch, PENDING);
  await using _hub = on.hub;
  await on.refuse();
  scratch.advance(3 * 60 * MINUTE);
  expect(await on.inbox()).toEqual([]);
  // The same run is still pending, so it did take longer than the hour.
  await on.read();
  const card = (await on.inbox())[0];
  assert(card);
  expect(card.summary).toContain("checks");
  // The card stays the same one while later reads fail or find no change.
  await on.refuse();
  scratch.advance(3 * 60 * MINUTE);
  expect(await on.inbox()).toEqual([card]);
  await on.read();
  expect(await on.inbox()).toEqual([card]);
});

test("time without a read does not count toward an answer GitHub works out on demand", async () => {
  using scratch = enrollmentScratch();
  const on = await openPull(scratch, UNDECIDED);
  await using _hub = on.hub;
  const readFor = async (minutes: number) => {
    for (let minute = 0; minute < minutes; minute++) {
      scratch.advance(MINUTE);
      await on.read();
    }
  };
  await readFor(20);
  await on.refuse();
  scratch.advance(3 * 60 * MINUTE);
  await on.read();
  expect(await on.inbox()).toEqual([]);
  // Twenty minutes had passed when the reads began to fail.
  await readFor(39);
  expect(await on.inbox()).toEqual([]);
  await readFor(1);
  const card = (await on.inbox())[0];
  assert(card);
  expect(card.summary).toContain("could not read");
  // A gap after the hour does not start another card.
  scratch.advance(3 * 60 * MINUTE);
  await on.read();
  expect(await on.inbox()).toEqual([card]);
});

test("Work says since when a pull request is not read and when the next try is due", async () => {
  using scratch = enrollmentScratch();
  const on = await openPull(scratch, PENDING);
  await using hub = on.hub;
  const since = minuteOf(scratch.clock.now());
  scratch.advance(MINUTE);
  const next = minuteOf(await on.refuse());
  scratch.advance(10 * MINUTE);
  const unread = `Jig has not read the pull request since ${since}. The next try is due after ${next}.`;
  expect(await on.reason()).toContain(unread);
  await hub.restart();
  expect(await on.reason()).toContain(unread);
  // A later hold moves the next try and nothing else.
  scratch.advance(55 * MINUTE);
  const later = minuteOf(await on.refuse());
  expect(await on.reason()).toContain(
    `since ${since}. The next try is due after ${later}.`,
  );
  await on.read();
  expect(await on.reason()).not.toContain("has not read");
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
  // Without another read nothing shows that the evidence is late.
  scratch.advance(59 * MINUTE);
  const later = await changes(hub, stillWaiting.cursor);
  expect(later.inboxUpdates ?? []).toEqual([]);
});

test("checks that take over an hour bother nobody while a finished review asks for a round", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const { facts, readiness } = readyPullFacts({ unresolvedThreadCount: 1 });
  const read = (points: { id: string; revision: number }[]) =>
    keepPull(hub, scratch.clock.now(), undefined, {
      facts,
      readiness: {
        ...readiness,
        earlierLine: {},
        policy: {
          ...OPEN_POLICY,
          requiredChecks: ["gates"],
          reviewerPattern: "^review$",
        },
        checks: [
          {
            id: "13",
            kind: "CheckRun",
            name: "review",
            app: "a-reviewer",
            required: false,
            status: "passed",
            startedAtMs: 1,
            reviewSkipped: false,
          },
        ],
        reviewedHead: true,
        points,
      },
    });
  const readFor = async (
    minutes: number,
    points: Parameters<typeof read>[0],
  ) => {
    for (let minute = 0; minute < minutes; minute++) {
      scratch.advance(MINUTE);
      await read(points);
    }
  };
  const finding = [{ id: "thread-1", revision: 1 }];
  await read(finding);
  await takeOver(hub, 7);
  expect(hub.hub.roundsToOffer(FORGE, WIDGETS.repositoryId)).toEqual([PULL]);
  await readFor(61, finding);
  // The hour with the finding was no wait, also when the next read fails.
  const ref = sourceItemOf(PULL);
  assert(ref);
  expect(
    await hub.hub.recordCoverageGap({
      partition: ref.partition,
      target: ref.item,
      reason: "server-fault",
      holdUntilAtMs: null,
      observedAtMs: scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true, changed: true });
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);

  // Without the finding only the checks are left to wait for.
  await read([]);
  expect(hub.hub.roundsToOffer(FORGE, WIDGETS.repositoryId)).toEqual([]);
  await readFor(59, []);
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);
  await readFor(1, []);
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toHaveLength(1);
});

test("a read that fails just before the hour keeps the round with the Hub", async () => {
  using scratch = enrollmentScratch();
  const on = await openPull(scratch, PENDING);
  await using _hub = on.hub;
  scratch.advance(59 * MINUTE);
  await on.read();
  scratch.advance(MINUTE / 2);
  await on.refuse();
  scratch.advance(MINUTE / 2);
  expect(await on.inbox()).toEqual([]);
  scratch.advance(MINUTE);
  await on.read();
  const card = (await on.inbox())[0];
  assert(card);
  // Failures after the hour leave the card as it is, whatever they follow.
  await on.refuse();
  expect(await on.inbox()).toEqual([card]);
});

test("a card about evidence stays when a later read fails", async () => {
  using scratch = enrollmentScratch();
  const on = await openPull(scratch, UNDECIDED);
  await using _hub = on.hub;
  for (let minute = 0; minute < 59; minute++) {
    scratch.advance(MINUTE);
    await on.read();
  }
  scratch.advance(MINUTE);
  const card = (await on.inbox())[0];
  assert(card);
  scratch.advance(MINUTE / 2);
  await on.refuse();
  expect(await on.inbox()).toEqual([card]);
});

test("a first answer without evidence does not hide how long a check took", async () => {
  using scratch = enrollmentScratch();
  const on = await openPull(scratch, PENDING);
  await using _hub = on.hub;
  await on.refuse();
  scratch.advance(3 * 60 * MINUTE);
  await on.read({ ...PENDING, ...UNDECIDED });
  expect(await on.inbox()).toEqual([]);
  scratch.advance(MINUTE);
  await on.read();
  expect((await on.inbox())[0]?.summary).toContain("checks");
});

test("answers without evidence reach a person after an hour of their own", async () => {
  using scratch = enrollmentScratch();
  const on = await openPull(scratch, PENDING);
  await using _hub = on.hub;
  await on.refuse();
  scratch.advance(3 * 60 * MINUTE);
  for (let minute = 0; minute < 61; minute++) {
    await on.read({ ...PENDING, ...UNDECIDED });
    scratch.advance(MINUTE);
  }
  expect(await on.inbox()).toHaveLength(1);
});

test.each(["budget-exhausted", "server-fault"] as const)(
  "Work still names an outage by %s after a round went to a person",
  async (reason) => {
    using scratch = enrollmentScratch();
    const on = await openPull(scratch, PENDING);
    await using _hub = on.hub;
    scratch.advance(59 * MINUTE);
    await on.read();
    const since = minuteOf(scratch.clock.now());
    scratch.advance(MINUTE);
    const next = scratch.clock.now() + 60 * MINUTE;
    if (reason === "server-fault") await on.fail(reason, next);
    else await on.refuse(next);
    scratch.advance(11 * MINUTE);
    const text = await on.reason();
    expect(text).toStartWith("The checks did not finish in time");
    expect(text).toContain(
      `Jig has not read the pull request since ${since}. The next try is due after ${minuteOf(next)}.`,
    );
  },
);

test("a try that failed under the version before ends the word of an answer without evidence", async () => {
  using scratch = enrollmentScratch();
  const on = await openPull(scratch, UNDECIDED);
  await using hub = on.hub;
  for (let minute = 0; minute < 59; minute++) {
    scratch.advance(MINUTE);
    await on.read();
  }
  scratch.advance(MINUTE / 2);
  // That version kept only a try that left the Hub.
  await on.refuse(undefined, true);
  asVersionBefore(hub);
  scratch.advance(MINUTE / 2);
  expect(await on.inbox()).toEqual([]);
});

test("an outage that began under the version before is named without its next try", async () => {
  using scratch = enrollmentScratch();
  const on = await openPull(scratch, PENDING);
  await using hub = on.hub;
  const since = minuteOf(scratch.clock.now());
  scratch.advance(MINUTE);
  await on.refuse();
  asVersionBefore(hub);
  scratch.advance(11 * MINUTE);
  expect(await on.reason()).toContain(
    `Jig has not read the pull request since ${since}. The next try is due soon.`,
  );
});

test("a page learns that a wait for a red base ended its hour without another read", async () => {
  using scratch = enrollmentScratch();
  const gates = {
    kind: "CheckRun",
    name: "gates",
    app: "github-actions",
    startedAtMs: 1,
    status: "failed",
  } as const;
  const on = await openPull(scratch, {
    checks: [{ ...gates, id: "1", required: true, reviewSkipped: false }],
    baseChecks: [gates],
    points: [],
  });
  await using hub = on.hub;
  // The Hub looks after the pull request since its first read.
  await on.read();
  expect(on.decision()).toEqual({ kind: "wait", reason: "base-red" });
  const endsAtMs = scratch.clock.now() + 60 * MINUTE;
  scratch.advance(59 * MINUTE);
  await on.read();
  scratch.advance(MINUTE - 1);
  const before = await snapshot(hub, { views: ["work", "inbox"] });
  expect(before.inbox).toEqual([]);
  expect(hub.hub.dashboardDeadline(scratch.clock.now())).toBe(endsAtMs);
  scratch.advance(1);
  const added = await changes(hub, before.cursor);
  expect(added.inboxUpdates).toEqual([
    expect.objectContaining({
      workId: PULL,
      createdAtMs: endsAtMs,
      summary: expect.stringContaining("“gates” also fails on"),
    }),
  ]);
  expect(added.updates).toContainEqual(
    expect.objectContaining({
      workId: PULL,
      reason: expect.stringContaining("so a person takes over"),
      blockerKinds: expect.arrayContaining(["human-decision"]),
    }),
  );
});

test("pull requests behind one red base say so in Work, and name a second wait for a person", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const gates = {
    kind: "CheckRun",
    name: "gates",
    app: "github-actions",
    startedAtMs: 1,
    status: "failed",
  } as const;
  const events = [
    {
      action: "changes-requested" as const,
      reviewerId: "42",
      reviewerKind: "human" as const,
      actorId: "42",
      actorKind: "human" as const,
      reviewId: "42",
      eventId: "42",
      occurredAtMs: scratch.clock.now() - 1000,
      revision: 1,
      reviewedHeadSha: HEAD_A,
    },
  ];
  const read = async (prNumber: number) => {
    const { facts, readiness } = readyPullFacts({
      prNumber,
      title: `Change ${prNumber}`,
    });
    const asked = prNumber === 9 ? events : [];
    await keepPull(
      hub,
      scratch.clock.now(),
      { coverage: "complete", events: asked },
      {
        facts: {
          ...facts,
          approvalEvidence: {
            ...facts.approvalEvidence,
            forgeDecision: asked.length ? "changes-requested" : "none",
            events: asked,
          },
        },
        readiness: {
          ...readiness,
          earlierLine: {},
          checks: [{ ...gates, id: "1", required: true, reviewSkipped: false }],
          baseChecks: [gates],
        },
      },
    );
  };
  const pulls = [7, 8, 9];
  for (const prNumber of pulls) {
    await read(prNumber);
    await takeOver(hub, prNumber);
    await read(prNumber);
  }
  for (const minutes of [59, 1]) {
    scratch.advance(minutes * MINUTE - (minutes === 1 ? 1 : 0));
    for (const prNumber of pulls) await read(prNumber);
  }
  scratch.advance(1);
  const shown = async () => {
    const { inbox, rows } = await snapshot(hub, { views: ["work", "inbox"] });
    expect(inbox).toEqual([
      expect.objectContaining({
        workId: PULL,
        summary: expect.stringContaining("3 pull requests wait"),
      }),
    ]);
    return unaskedWork({
      inbox: new Map(inbox.map((item) => [item.inboxId, item])),
      rows: new Map(rows.map((row) => [row.workId, row])),
    } as unknown as Parameters<typeof unaskedWork>[0]);
  };
  const { decisions, behindBase } = await shown();
  expect(behindBase.map(({ prNumber }) => prNumber)).toEqual([8]);
  expect(decisions.map(({ prNumber }) => prNumber)).toEqual([9]);
  // The second wait comes before any sentence that may have to be left out.
  expect(decisions[0]?.reason).toStartWith(
    "The failed check also fails on the base branch and did not pass there in time, so a person takes over. Waiting for requested changes.",
  );

  // Once a read is too old, nobody knows whether a person is asked for more.
  scratch.advance(3 * MINUTE);
  await read(8);
  const stale = await shown();
  expect(stale.behindBase.map(({ prNumber }) => prNumber)).toEqual([8]);
  expect(stale.decisions.map(({ prNumber }) => prNumber)).toEqual([7, 9]);
});
