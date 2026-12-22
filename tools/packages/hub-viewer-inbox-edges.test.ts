// Scope: Edge cases for Hub viewer Inbox: host visibility on escalated effects,
// explicit truncation reporting above 200 items, kept multi-page snapshot Inbox
// consistency after cache eviction, repo-scoped candidate SQL, and work held
// after a refused result.
import { strict as assert } from "node:assert";
import { createPrivateKey } from "node:crypto";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { publicationRefusals } from "../../packages/protocol/src/publication-preview.ts";
import { EnrollmentFailure } from "../../packages/protocol/src/enrollment-failure.ts";
import { createHubClient } from "../../packages/protocol/src/hub-client.ts";
import {
  isEffectEscalateReply,
  isWorkResultReply,
  type ViewerBatchReply,
  type ViewerSnapshotReply,
  type WorkResultRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import { assignment, branch } from "../design/hub-storage-fixture.ts";
import { openLedger, PATCH, push } from "./hub-effects-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  request as defaultJoinRequest,
  scope,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  configuredPublisher,
  firstControl,
  keep as keepMergePull,
  newWish,
} from "./hub-merge-fixture.ts";
import { asAlice, ask, frame, signIn, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  ISSUE,
  keepPull,
  MINUTE,
  openWork,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";

type Snapshot = ViewerSnapshotReply["payload"];
type Batch = ViewerBatchReply["payload"];

const HEAD_A = "a".repeat(40);
const BASE_B = "b".repeat(40);

const OPEN_POLICY = {
  revision: null,
  requiredChecks: [],
  reviewerApp: null,
  reviewerPattern: null,
  reviewWitness: null,
  holdLabels: [],
};

const BASE_READINESS: PullReadinessFacts = {
  headBranch: { name: "feat/clean-export", repositoryId: WIDGETS.repositoryId },
  points: [],
  policy: OPEN_POLICY,
  checks: [],
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  threadsComplete: true,
  reviewedHead: false,
};

function readyPull(prNumber: number, title = `Ready PR #${prNumber}`) {
  return {
    facts: {
      prNumber,
      headSha: HEAD_A,
      baseSha: BASE_B,
      mergeableState: "clean" as const,
      state: "open" as const,
      isDraft: false,
      pullLabels: [] as string[],
      unresolvedThreadCount: 0,
      title,
      approvalEvidence: {
        baseRef: "main",
        forgeDecision: "none" as const,
        coverage: "complete" as const,
        events: [],
      },
    },
    readiness: BASE_READINESS,
  };
}

async function snapshot(
  hub: TestHub,
  payload: object = {},
  headers: Record<string, string> = asAlice,
) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    headers,
    frame("viewer.snapshot", { views: ["work", "merge", "inbox"], ...payload }),
  );
  expect(reply.status).toBe(200);
  return reply.payload as unknown as Snapshot;
}

async function changes(
  hub: TestHub,
  cursor: string,
  headers: Record<string, string> = asAlice,
) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/changes",
    headers,
    frame("viewer.changes", { cursor }),
  );
  expect(reply.status).toBe(200);
  return reply.payload as unknown as Batch;
}

async function enrollHost(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
) {
  const host = openHost(scratch, hub);
  const { hostId } = await host.join({
    ...defaultJoinRequest,
    scope: {
      ...scope,
      repositories: [WIDGETS.repoId],
    },
  });
  await host.status();
  const enrollment = host.state.read();
  assert(enrollment);
  const hubClient = createHubClient(hub.pin, scratch.clock);
  const signer = () => ({
    ...enrollment,
    key: createPrivateKey(enrollment.privateKey),
  });
  return {
    host,
    hostId,
    boot: enrollment.incarnation,
    hubClient,
    signer,
  };
}

/** Offer the issue to the host and claim it. The names tell two apart. */
async function claimIssue(
  hub: TestHub,
  nowMs: number,
  { hostId, boot }: { readonly hostId: string; readonly boot: string },
  name: string,
  leaseId: string,
) {
  const ref = sourceItemOf(ISSUE);
  assert(ref);
  const inv = hub.hub.nextSourceInvalidation(ref.partition);
  const inputs = inv ? [inv] : [];
  if (inv) {
    await hub.hub.applySourceInvalidation(inv);
    await hub.hub.confirmSourceInvalidation(inv, nowMs);
  }
  const offer = await hub.hub.recordWorkOffer({
    hostId,
    boot,
    grantRevision: 1,
    workId: ISSUE,
    offerId: `o-${name}`,
    target: ISSUE,
    evidenceRevision: 1,
    evaluation: 1,
    remaining: 1,
    expiresAtMs: nowMs + 5 * MINUTE,
    targets: [
      {
        ...branch,
        repositoryId: WIDGETS.repositoryId,
        ref: `refs/heads/topic-${name}`,
      },
      { ...assignment, itemId: ISSUE },
    ],
    inputs,
  });
  expect(offer).toMatchObject({ ok: true });
  const claimed = await hub.hub.claimWork({
    hostId,
    boot,
    grantRevision: 1,
    nowMs,
    workId: ISSUE,
    expectedEvidenceRevision: 1,
    evaluationGeneration: 1,
    authorityGeneration: 1,
    id: `claim-${name}`,
    offerId: `o-${name}`,
    leaseId,
    expiresAtMs: nowMs + 10 * MINUTE,
  });
  expect(claimed).toMatchObject({ ok: true });
  assert(claimed.ok && claimed.changed);
  return claimed.value;
}

test("escalated effects stay hidden from viewers without host visibility", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { hostId, boot, hubClient, signer } = await enrollHost(hub, scratch);
  const nowMs = scratch.clock.now();

  const leaseId = "9".repeat(32);
  const { attempt } = await claimIssue(
    hub,
    nowMs,
    { hostId, boot },
    "host-vis",
    leaseId,
  );

  await hubClient.signed(
    "/v1/work/result",
    {
      kind: "work.result",
      v: 1,
      id: "res-host-vis",
      payload: {
        idempotencyKey: "prop-host-vis",
        workId: ISSUE,
        attempt,
        leaseId,
        resultKind: "proposal",
        outcome: "proposed",
        evidenceRevision: 1,
        completedAtMs: nowMs,
        patchDigest: PATCH,
      } satisfies WorkResultRequest["payload"],
    } as { id: string },
    signer(),
    isWorkResultReply,
  );

  using ledger = openLedger(
    join(scratch.directory, "host"),
    "hub",
    scratch.clock.now,
    {
      wrap: (writer) => ({
        ...writer,
        async consume(payload) {
          const admitted = await writer.consume(payload);
          await hubClient.signed(
            "/v1/effect/escalate",
            {
              kind: "effect.escalate",
              v: 1,
              id: crypto.randomUUID(),
              payload: {
                idempotencyKey: "esc-host-vis",
                reservationId: payload.reservationId,
                invocationId: payload.invocationId,
                reason: "ambiguous-network-timeout",
                observedStateSummary: "No reply from destination",
                escalatedAtMs: scratch.clock.now(),
              },
            } as { id: string },
            signer(),
            isEffectEscalateReply,
          );
          return admitted;
        },
      }),
    },
  );
  await ledger.perform(
    {
      workId: ISSUE,
      attempt: attempt,
      leaseId: "9".repeat(32),
      grantRevision: 1,
      evidenceRevision: 1,
    },
    {
      effectKind: push.effectKind,
      target: { ...push.target, repo: WIDGETS.repoId, branch: "topic-vis" },
    },
    () => {
      throw new EnrollmentFailure("hub-unreachable", "No destination reply");
    },
  );

  // Alice with fleet.read + fleetScope: "all" sees the escalated effect.
  await hub.admin.allowViewer({
    ...terms,
    capabilities: [...terms.capabilities, "fleet.read"],
    fleetScope: "all",
  });
  const aliceSnap = await snapshot(hub, { views: ["inbox"] });
  expect(aliceSnap.inbox).toHaveLength(1);
  expect(aliceSnap.inbox[0]?.category).toBe("escalated-effect");

  // Alice with repo access but no visible hosts (fleetScope: "none") must not see it.
  await hub.admin.allowViewer({
    ...terms,
    fleetScope: "none",
    repositories: [WIDGETS.repoId],
    capabilities: ["work.read"],
  });
  const withoutHosts = await snapshot(hub, { views: ["inbox"] });
  expect(withoutHosts.inbox).toEqual([]);
});

test("Inbox reports inbox:truncated in degradedSources when more than 200 items wait", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const nowMs = scratch.clock.now();

  // Seed 202 merge-ready PRs in WIDGETS.
  for (let n = 1; n <= 202; n += 1) {
    await keepPull(
      hub,
      nowMs,
      { coverage: "complete", events: [] },
      readyPull(n),
    );
  }

  // Even a viewer without health.read sees inbox:truncated in health.degradedSources.
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read"],
  });
  const truncated = await snapshot(hub, { views: ["inbox"] });
  expect(truncated.inbox).toHaveLength(200);
  expect(truncated.health.degradedSources).toContain("inbox:truncated");

  // Closing 3 PRs drops the visible count to 199 and clears inbox:truncated via healthDelta.
  scratch.advance(1000);
  for (const n of [200, 201, 202]) {
    await keepPull(
      hub,
      scratch.clock.now(),
      { coverage: "complete", events: [] },
      {
        facts: {
          ...readyPull(n).facts,
          state: "closed",
        },
        readiness: BASE_READINESS,
      },
    );
  }
  const settled = await changes(hub, truncated.cursor);
  expect(settled.healthDelta?.degradedSources).not.toContain("inbox:truncated");
  const after = await snapshot(hub, { views: ["inbox"] });
  expect(after.inbox).toHaveLength(199);
  expect(after.health.degradedSources).not.toContain("inbox:truncated");
});

test("kept multi-page snapshot preserves its original Inbox cursor even after cache eviction", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const nowMs = scratch.clock.now();

  for (const n of [1, 2, 3]) {
    await keepPull(
      hub,
      nowMs,
      { coverage: "complete", events: [] },
      readyPull(n),
    );
  }
  const cursorKey = new Uint8Array(32).fill(7);
  const access = {
    instanceId: "hub-test",
    principalId: "alice",
    principalKind: "human" as const,
    grantRevision: 1,
    grantExpiresAtMs: nowMs + 60 * MINUTE,
    scopeDigest: "0".repeat(64),
    audience: "browser" as const,
    fleetScope: "all" as const,
    repositories: [WIDGETS.repoId],
    teamIds: [],
    visibleHostIds: [],
    capabilities: ["work.read" as const],
  };
  const makeFeed = () =>
    createRecoveredFeed({
      storage: hub.hub,
      repositories: [WIDGETS, SECRETS],
      cursorKey,
      recoveryEpoch: 0,
      now: scratch.clock.now,
    });

  // Page 1 persists the snapshot in SQLite and fills feedA's in-memory cache.
  const feedA = makeFeed();
  const kept = await feedA.keep({ views: ["work", "inbox"], limit: 2 }, access);
  expect(kept.ok).toBe(true);
  assert(kept.ok);
  const page1 = feedA.snapshot(
    { views: ["work", "inbox"], limit: 2 },
    access,
    kept.value,
  );
  assert(page1);
  expect(page1.ok).toBe(true);
  assert(page1.ok);
  expect(page1.value.inbox).toHaveLength(3);
  assert(page1.value.page.nextCursor);

  // Mutate live DB state AFTER page 1, then serve page 2 from a fresh feed
  // instance with an empty in-memory Inbox cache (identical to cache eviction).
  scratch.advance(1000);
  await keepPull(
    hub,
    scratch.clock.now(),
    { coverage: "complete", events: [] },
    readyPull(4),
  );
  const feedB = makeFeed();
  const page2 = feedB.snapshot(
    {
      views: ["work", "inbox"],
      limit: 2,
      pageCursor: page1.value.page.nextCursor,
    },
    access,
  );
  assert(page2);
  expect(page2.ok).toBe(true);
  assert(page2.ok);
  expect(page2.value.inbox).toEqual([]);
  // Page 2 must keep the exact snapshot cursor (and NOT mix PR #4 into the snapshot cursor).
  expect(page2.value.cursor).toBe(page1.value.cursor);

  // Following changes from page 2's cursor on feedB must emit PR #4 (or reset),
  // never silently treat PR #4 as already seen.
  const batch = feedB.changes({ cursor: page2.value.cursor }, access);
  expect(batch.ok).toBe(true);
  assert(batch.ok);
  expect(batch.value.inboxUpdates).toEqual([
    expect.objectContaining({
      workId: `pull:${FORGE}:${WIDGETS.repositoryId}:4`,
    }),
  ]);
});

test("inboxCandidateWorkIds restricts candidates to the requested repositories", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const nowMs = scratch.clock.now();

  // Put a taken-over merged PR in SECRETS, and an open PR in WIDGETS.
  await keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: [] },
    {
      repository: SECRETS,
      facts: { ...readyPull(50).facts, prNumber: 50 },
      readiness: {
        ...BASE_READINESS,
        headBranch: { name: "feat/secret", repositoryId: SECRETS.repositoryId },
        earlierLine: {},
      },
    },
  );
  expect(
    await hub.hub.takeOverPull({
      forgeId: FORGE,
      repositoryId: SECRETS.repositoryId,
      number: 50,
      repo: SECRETS.repoId,
      baseBranch: "main",
      defaultBranch: "main",
      actor: "alice",
    }),
  ).toMatchObject({ ok: true });
  await keepPull(
    hub,
    nowMs + 1000,
    { coverage: "complete", events: [] },
    {
      repository: SECRETS,
      facts: {
        ...readyPull(50).facts,
        prNumber: 50,
        state: "merged",
      },
      readiness: {
        ...BASE_READINESS,
        mergeSha: "d".repeat(40),
        headBranch: { name: "feat/secret", repositoryId: SECRETS.repositoryId },
        earlierLine: {},
      },
    },
  );
  await keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: [] },
    readyPull(7),
  );

  const candidates = hub.hub.inboxCandidateWorkIds(
    [WIDGETS.repositoryId],
    nowMs + 1000,
  );
  expect(candidates).toEqual([`pull:${FORGE}:${WIDGETS.repositoryId}:7`]);
});

test("standing when-ready merge wish keeps a ready PR out of Inbox until the wish ends", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  // Record a real when-ready wish while PR #7 is still a draft.
  await keepMergePull(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    draft: true,
  });
  await newWish(hub, headers, "draft-auto", "when-ready");

  // Same head becomes ready; Merge keeps the standing wish as waiting.
  scratch.advance(1);
  await keepMergePull(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
  });
  expect((await firstControl(hub, headers)).wish).toMatchObject({
    mode: "when-ready",
    stage: "waiting",
  });

  // Inbox must NOT ask the owner to merge while the Hub carries out the wish.
  const whileWaiting = await snapshot(hub, { views: ["inbox"] });
  expect(whileWaiting.inbox).toEqual([]);

  // Once the standing wish expires (7-day limit), the still-ready PR enters Inbox.
  scratch.advance(7 * 24 * 60 * MINUTE + 1);
  await keepMergePull(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
  });
  const afterExpired = await changes(hub, whileWaiting.cursor);
  expect(afterExpired.inboxUpdates).toEqual([
    expect.objectContaining({
      workId: `pull:${FORGE}:${WIDGETS.repositoryId}:7`,
      category: "merge-ready",
    }),
  ]);
});

test("human-blocked merges appear in Inbox while automatic checks and repairs do not", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const nowMs = scratch.clock.now();

  // PR #8: human reviewer requested changes, no active repair round -> waits for a person.
  const humanChangeRequest = [
    {
      action: "changes-requested" as const,
      reviewerId: "42",
      reviewerKind: "human" as const,
      actorId: "42",
      actorKind: "human" as const,
      reviewId: "42",
      eventId: "42",
      occurredAtMs: nowMs - 1000,
      revision: 1,
      reviewedHeadSha: HEAD_A,
    },
  ];
  await keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: humanChangeRequest },
    {
      facts: {
        ...readyPull(8, "Fix parser edge case").facts,
        approvalEvidence: {
          baseRef: "main",
          forgeDecision: "changes-requested",
          coverage: "complete",
          events: humanChangeRequest,
        },
      },
      readiness: BASE_READINESS,
    },
  );

  // PR #9: pending required CI check -> automatic, must NOT appear in Inbox.
  await keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: [] },
    {
      facts: readyPull(9, "Wait for CI").facts,
      readiness: {
        ...BASE_READINESS,
        policy: { ...OPEN_POLICY, requiredChecks: ["gates"] },
        checks: [
          {
            id: "chk-9",
            kind: "CheckRun",
            name: "gates",
            app: null,
            required: true,
            status: "pending",
            startedAtMs: nowMs - 500,
            reviewSkipped: false,
          },
        ],
      },
    },
  );

  // PR #10: clean checks/threads, waiting only for human approval -> waits for a person.
  scratch.advance(1000);
  await keepPull(
    hub,
    scratch.clock.now(),
    { coverage: "complete", events: [] },
    {
      facts: {
        ...readyPull(10, "Add cache metrics").facts,
        approvalEvidence: {
          baseRef: "main",
          forgeDecision: "review-required",
          coverage: "complete",
          events: [],
        },
      },
      readiness: BASE_READINESS,
    },
  );

  const snap = await snapshot(hub, { views: ["inbox"] });
  expect(
    snap.inbox.map((item) => [item.workId, item.category, item.summary]),
  ).toEqual([
    [
      `pull:${FORGE}:${WIDGETS.repositoryId}:8`,
      "review-ready",
      "Changes requested: PR #8 · Fix parser edge case",
    ],
    [
      `pull:${FORGE}:${WIDGETS.repositoryId}:10`,
      "review-ready",
      "Approval needed: PR #10 · Add cache metrics",
    ],
  ]);

  // Approving the head supersedes the change request: pull-review leaves and merge-ready enters.
  scratch.advance(1000);
  const approvedEvents = [
    ...humanChangeRequest,
    {
      action: "approved" as const,
      reviewerId: "42",
      reviewerKind: "human" as const,
      actorId: "42",
      actorKind: "human" as const,
      reviewId: "43",
      eventId: "43",
      occurredAtMs: scratch.clock.now(),
      revision: 1,
      reviewedHeadSha: HEAD_A,
    },
  ];
  await keepPull(
    hub,
    scratch.clock.now(),
    { coverage: "complete", events: approvedEvents },
    {
      facts: {
        ...readyPull(8, "Fix parser edge case").facts,
        approvalEvidence: {
          baseRef: "main",
          forgeDecision: "approved",
          coverage: "complete",
          events: approvedEvents,
        },
      },
      readiness: BASE_READINESS,
    },
  );
  const delta = await changes(hub, snap.cursor);
  expect(delta.inboxRemovals).toContain(snap.inbox[0]?.inboxId);
  expect(delta.inboxUpdates).toEqual([
    expect.objectContaining({
      workId: `pull:${FORGE}:${WIDGETS.repositoryId}:8`,
      category: "merge-ready",
    }),
  ]);
});

test("work the Hub holds after a refused result appears until a person releases it, and a person's own hold does not", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const enrolled = await enrollHost(hub, scratch);
  const { hubClient, signer } = enrolled;
  const before = await snapshot(hub, { views: ["inbox"] });
  expect(before.inbox).toEqual([]);

  const leaseId = "2".repeat(32);
  const nowMs = scratch.clock.now();
  const { attempt } = await claimIssue(
    hub,
    nowMs,
    enrolled,
    "refused",
    leaseId,
  );
  await hubClient.signed(
    "/v1/work/result",
    {
      kind: "work.result",
      v: 1,
      id: "res-refused",
      payload: {
        idempotencyKey: "end-1",
        workId: ISSUE,
        attempt,
        leaseId,
        resultKind: "terminal",
        outcome: "refused",
        evidenceRevision: 1,
        completedAtMs: nowMs,
        summary: publicationRefusals["branch-moved"],
      } satisfies WorkResultRequest["payload"],
    } as { id: string },
    signer(),
    isWorkResultReply,
  );
  const added = await changes(hub, before.cursor);
  expect(added.inboxUpdates).toEqual([
    expect.objectContaining({
      inboxId: expect.stringMatching(/^refused:/),
      workId: ISSUE,
      category: "budget-exhausted",
      summary: expect.stringMatching(/^Publishing stopped: .*Fix the widget/),
    }),
  ]);
  const heldId = added.inboxUpdates?.[0]?.inboxId;
  assert(heldId);

  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read", "work.operate"],
  });
  const { write } = await signIn(hub);
  const act = (kind: "work.release" | "work.hold", key: string) =>
    ask(
      hub,
      "auth",
      kind === "work.release"
        ? "/feed/requests/release"
        : "/feed/requests/hold",
      write,
      frame(kind, {
        workId: ISSUE,
        idempotencyKey: key,
        expectedEvidenceRevision: 1,
        reason: "Checked",
      }),
    );
  // Releasing would lift the person's hold too, so the card steps back.
  expect((await act("work.hold", "hold-1")).status).toBe(200);
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);
  expect((await act("work.release", "release-1")).status).toBe(200);
  expect(
    (await snapshot(hub, { views: ["inbox"] })).inbox.map(
      ({ inboxId }) => inboxId,
    ),
  ).not.toContain(heldId);
});
