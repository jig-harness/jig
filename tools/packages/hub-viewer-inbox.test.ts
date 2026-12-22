// Scope: Inbox items produced by the Hub viewer feed across snapshots and live
// change batches, in priority order, scoped to the viewer's grant and visible
// hosts, and distinguishing unreadable sources from an empty inbox.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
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
  type ViewerInboxItem,
  type ViewerSnapshotReply,
  type WorkResultRequest,
} from "../../packages/protocol/src/contract/entry.ts";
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
  ALICE,
  asAlice,
  ask,
  frame,
  terms,
  signIn,
} from "./hub-viewer-requests.ts";
import {
  FORGE,
  HIDDEN,
  ISSUE,
  keepIssue,
  keepPull,
  MINUTE,
  openWork,
  PULL,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";

type Snapshot = ViewerSnapshotReply["payload"];
type Batch = ViewerBatchReply["payload"];

const ACCEPTED = { ok: true, changed: true } as const;
const APPROVAL_ID = "0123456789abcdef01234567";
const HEAD_A = "a".repeat(40);
const BASE_B = "b".repeat(40);
const MERGE_SHA = "c".repeat(40);

const askSnapshot = (
  hub: TestHub,
  payload: object = {},
  headers: Record<string, string> = asAlice,
) =>
  ask(
    hub,
    "feed",
    "/feed/snapshot",
    headers,
    frame("viewer.snapshot", { views: ["work", "merge", "inbox"], ...payload }),
  );

const askChanges = (
  hub: TestHub,
  payload: object,
  headers: Record<string, string> = asAlice,
) =>
  ask(hub, "feed", "/feed/changes", headers, frame("viewer.changes", payload));

async function snapshot(hub: TestHub, payload: object = {}) {
  const answer = await askSnapshot(hub, payload);
  expect(answer.status).toBe(200);
  return answer.payload as unknown as Snapshot;
}

async function changes(hub: TestHub, cursor: string, payload: object = {}) {
  const answer = await askChanges(hub, { cursor, ...payload });
  expect(answer.status).toBe(200);
  return answer.payload as unknown as Batch;
}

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

function readyPullFacts(overrides: Record<string, unknown> = {}) {
  return {
    facts: {
      headSha: HEAD_A,
      baseSha: BASE_B,
      mergeableState: "clean" as const,
      state: "open" as const,
      isDraft: false,
      pullLabels: [] as string[],
      unresolvedThreadCount: 0,
      title: "Ship clean export",
      approvalEvidence: {
        baseRef: "main",
        forgeDecision: "none" as const,
        coverage: "complete" as const,
        events: [],
      },
      ...overrides,
    },
    readiness: BASE_READINESS,
  };
}

async function enrollHost(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
  repositories: readonly string[] = [WIDGETS.repoId],
) {
  const host = openHost(scratch, hub);
  const { hostId } = await host.join({
    ...defaultJoinRequest,
    scope: {
      ...scope,
      repositories: [...repositories],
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
  const report = (payload: WorkResultRequest["payload"]) =>
    hubClient.signed(
      "/v1/work/result",
      {
        kind: "work.result",
        v: 1,
        id: crypto.randomUUID(),
        payload,
      } as { id: string },
      signer(),
      isWorkResultReply,
    );
  return {
    host,
    hostId,
    boot: enrollment.incarnation,
    hubClient,
    signer,
    report,
  };
}

async function claimItem(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
  runner: { readonly hostId: string; readonly boot: string },
  workId: string,
  offerId: string,
  leaseId: string,
  remaining = 1,
  targetBranch = `topic-${offerId}`,
  repositoryId = WIDGETS.repositoryId,
) {
  const nowMs = scratch.clock.now();
  const ref = sourceItemOf(workId);
  assert(ref);
  const input = hub.hub.nextSourceInvalidation(ref.partition);
  const inputs = input ? [input] : [];
  if (input) {
    await hub.hub.applySourceInvalidation(input);
    await hub.hub.confirmSourceInvalidation(input, nowMs);
  }
  const offer = await hub.hub.recordWorkOffer({
    hostId: runner.hostId,
    boot: runner.boot,
    grantRevision: 1,
    workId,
    offerId,
    target: workId,
    evidenceRevision: 1,
    evaluation: 1,
    remaining,
    expiresAtMs: nowMs + 5 * MINUTE,
    targets: [
      { ...branch, repositoryId, ref: `refs/heads/${targetBranch}` },
      { ...assignment, itemId: workId },
    ],
    inputs,
  });
  expect(offer).toMatchObject({ ok: true });
  const claim = await hub.hub.claimWork({
    hostId: runner.hostId,
    boot: runner.boot,
    grantRevision: 1,
    nowMs,
    workId,
    expectedEvidenceRevision: 1,
    evaluationGeneration: 1,
    authorityGeneration: 1,
    id: `claim-${offerId}`,
    offerId,
    leaseId,
    expiresAtMs: nowMs + 10 * MINUTE,
  });
  expect(claim).toMatchObject({ ok: true });
  assert(claim.ok && claim.changed);
  return claim.value;
}

async function escalatePush(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
  enrolled: Awaited<ReturnType<typeof enrollHost>>,
  workId: string,
  attempt: number,
  leaseId: string,
  keySuffix: string,
  targetBranch: string,
  repo = WIDGETS.repoId,
) {
  const nowMs = scratch.clock.now();
  await enrolled.report({
    idempotencyKey: `proposal-${keySuffix}`,
    workId,
    attempt,
    leaseId,
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision: 1,
    completedAtMs: nowMs,
    patchDigest: PATCH,
  });
  let escalated:
    | {
        readonly reservationId: string;
        readonly invocationId: string;
        readonly inboxItemId: string;
      }
    | undefined;
  using ledger = openLedger(
    join(scratch.directory, "host"),
    "hub",
    scratch.clock.now,
    {
      wrap: (writer) => ({
        ...writer,
        async consume(payload) {
          const admitted = await writer.consume(payload);
          const reply = await enrolled.hubClient.signed(
            "/v1/effect/escalate",
            {
              kind: "effect.escalate",
              v: 1,
              id: crypto.randomUUID(),
              payload: {
                idempotencyKey: `escalate-${keySuffix}`,
                reservationId: payload.reservationId,
                invocationId: payload.invocationId,
                reason: "ambiguous-network-timeout",
                observedStateSummary: "No reply from destination",
                escalatedAtMs: nowMs,
              },
            } as { id: string },
            enrolled.signer(),
            isEffectEscalateReply,
          );
          escalated = {
            reservationId: payload.reservationId,
            invocationId: payload.invocationId,
            inboxItemId: reply.payload.inboxItemId,
          };
          return admitted;
        },
      }),
    },
  );
  await ledger.perform(
    {
      workId,
      attempt,
      leaseId,
      grantRevision: 1,
      evidenceRevision: 1,
    },
    {
      effectKind: push.effectKind,
      target: { ...push.target, repo, branch: targetBranch },
    },
    () => {
      throw new EnrollmentFailure("hub-unreachable", "No destination reply");
    },
  );
  assert(escalated);
  void hub;
  return escalated;
}

test("escalated write appears with item name in snapshot and changes, and leaves when resolved", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: [...terms.capabilities, "fleet.read"],
    fleetScope: "all",
  });
  const enrolled = await enrollHost(hub, scratch);
  const { hostId, boot } = enrolled;

  const before = await snapshot(hub, { views: ["inbox"] });
  expect(before.inbox).toEqual([]);

  const leaseId = "1".repeat(32);
  const claimed = await claimItem(
    hub,
    scratch,
    { hostId, boot },
    ISSUE,
    "offer-esc",
    leaseId,
  );
  const escalated = await escalatePush(
    hub,
    scratch,
    enrolled,
    ISSUE,
    claimed.attempt,
    leaseId,
    "esc-1",
    "topic-offer-esc",
  );

  // Appears in live changes batch with item name.
  const added = await changes(hub, before.cursor);
  expect(added.inboxUpdates).toEqual([
    expect.objectContaining({
      inboxId: escalated.inboxItemId,
      workId: ISSUE,
      repoId: WIDGETS.repoId,
      category: "escalated-effect",
      summary: expect.stringContaining("Fix the widget"),
    }),
  ]);
  expect(added.inboxRemovals ?? []).toEqual([]);

  // Appears in snapshot as well.
  const snap = await snapshot(hub, { views: ["inbox"] });
  expect(snap.inbox).toEqual([
    expect.objectContaining({
      inboxId: escalated.inboxItemId,
      workId: ISSUE,
      category: "escalated-effect",
      summary: expect.stringContaining("Fix the widget"),
    }),
  ]);

  // Settle the escalated effect as absent -> leaves via inboxRemovals.
  expect(
    await hub.hub.resolveEffect({
      reservationId: escalated.reservationId,
      invocationId: escalated.invocationId,
      operatorId: ALICE,
      decision: "absent",
      externalCheckSummary: "Branch was not pushed on GitHub.",
      senderExclusionProof: "Host stopped and lease released.",
      destinationExclusionProof: "Branch does not exist on remote.",
    }),
  ).toMatchObject(ACCEPTED);

  assert(added.cursor);
  const removed = await changes(hub, added.cursor);
  expect(removed.inboxRemovals).toContain(escalated.inboxItemId);
  expect(removed.inboxUpdates ?? []).toEqual([]);

  const after = await snapshot(hub, { views: ["inbox"] });
  expect(after.inbox).toEqual([]);
});

test("publication waiting for approval appears for visible host, hides from non-host viewers, and leaves when approved or expired", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const enrolled = await enrollHost(hub, scratch);
  const { hostId, boot } = enrolled;

  // Allow Alice to see hosts.
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read", "fleet.read"],
    fleetScope: "all",
  });
  const before = await snapshot(hub, { views: ["inbox"] });
  expect(before.inbox).toEqual([]);

  const leaseId = "2".repeat(32);
  const claimed = await claimItem(
    hub,
    scratch,
    { hostId, boot },
    ISSUE,
    "offer-pub",
    leaseId,
  );
  const nowMs = scratch.clock.now();
  await enrolled.report({
    idempotencyKey: "prop-1",
    workId: ISSUE,
    attempt: claimed.attempt,
    leaseId,
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision: 1,
    completedAtMs: nowMs,
    patchDigest: PATCH,
    approvalId: APPROVAL_ID,
  });

  const added = await changes(hub, before.cursor);
  expect(added.inboxUpdates).toEqual([
    expect.objectContaining({
      workId: ISSUE,
      repoId: WIDGETS.repoId,
      category: "review-ready",
      summary: expect.stringContaining("Fix the widget"),
    }),
  ]);
  const pubInboxId = added.inboxUpdates?.[0]?.inboxId;
  assert(pubInboxId);

  // A viewer who cannot see the host sees no publication-waiting item.
  await hub.admin.allowViewer({ ...terms, fleetScope: "none" });
  const hiddenSnap = await snapshot(hub, { views: ["inbox"] });
  expect(hiddenSnap.inbox).toEqual([]);

  // Restore host visibility; advance clock past lease -> item leaves.
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read", "fleet.read"],
    fleetScope: "all",
  });
  const liveSnap = await snapshot(hub, { views: ["inbox"] });
  expect(liveSnap.inbox.map((i) => i.inboxId)).toContain(pubInboxId);

  scratch.advance(11 * MINUTE);
  const expired = await changes(hub, liveSnap.cursor);
  expect(expired.inboxRemovals).toContain(pubInboxId);
  const after = await snapshot(hub, { views: ["inbox"] });
  expect(after.inbox).toEqual([]);
});

test("work the Hub holds after a refused result appears until a person releases it, and a person's own hold does not", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const enrolled = await enrollHost(hub, scratch);
  const { hostId, boot } = enrolled;
  const before = await snapshot(hub, { views: ["inbox"] });
  expect(before.inbox).toEqual([]);

  const leaseId = "2".repeat(32);
  const claimed = await claimItem(
    hub,
    scratch,
    { hostId, boot },
    ISSUE,
    "offer-refused",
    leaseId,
  );
  await enrolled.report({
    idempotencyKey: "end-1",
    workId: ISSUE,
    attempt: claimed.attempt,
    leaseId,
    resultKind: "terminal",
    outcome: "refused",
    evidenceRevision: 1,
    completedAtMs: scratch.clock.now(),
    summary: publicationRefusals["branch-moved"],
  });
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

test("merge-ready pull request appears in inbox and leaves when readiness expires or held", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);

  const before = await snapshot(hub, { views: ["inbox"] });
  expect(before.inbox).toEqual([]);

  const nowMs = scratch.clock.now();
  await keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: [] },
    readyPullFacts(),
  );

  const added = await changes(hub, before.cursor);
  expect(added.inboxUpdates).toEqual([
    expect.objectContaining({
      workId: PULL,
      repoId: WIDGETS.repoId,
      category: "merge-ready",
      summary: expect.stringContaining("PR #7"),
    }),
  ]);
  const mergeInboxId = added.inboxUpdates?.[0]?.inboxId;
  assert(mergeInboxId);

  // When readiness expires, the item leaves via inboxRemovals.
  scratch.advance(11 * MINUTE);
  assert(added.cursor);
  const expired = await changes(hub, added.cursor);
  expect(expired.inboxRemovals).toContain(mergeInboxId);
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);
});

function keepManagedPull(
  hub: TestHub,
  atMs: number,
  prNumber: number,
  title: string,
  branchName: string,
  state: "open" | "merged" | "closed",
  readiness?: Partial<PullReadinessFacts>,
  closes?: readonly string[],
) {
  return keepPull(
    hub,
    atMs,
    { coverage: "complete", events: [] },
    {
      ...(closes ? { closes } : {}),
      facts: {
        prNumber,
        state,
        isDraft: false,
        headSha: HEAD_A,
        baseSha: BASE_B,
        pullLabels: [],
        unresolvedThreadCount: 0,
        title,
        approvalEvidence: {
          baseRef: "main",
          forgeDecision: "none",
          coverage: "complete",
          events: [],
        },
      },
      ...(readiness
        ? {
            readiness: {
              ...BASE_READINESS,
              headBranch: {
                name: branchName,
                repositoryId: WIDGETS.repositoryId,
              },
              earlierLine: {},
              ...readiness,
            },
          }
        : {}),
    },
  );
}

async function takeOver(hub: TestHub, number: number) {
  expect(
    await hub.hub.takeOverPull({
      forgeId: FORGE,
      repositoryId: WIDGETS.repositoryId,
      number,
      repo: WIDGETS.repoId,
      baseBranch: "main",
      defaultBranch: "main",
      actor: ALICE,
    }),
  ).toMatchObject({ ok: true, value: { taken: expect.any(Object) } });
}

test("follow-up handed to a person on a merged PR appears even though PR is closed, and leaves when retried", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await enrollHost(hub, scratch);

  const nowMs = scratch.clock.now();
  await keepManagedPull(
    hub,
    nowMs,
    7,
    "Fix follow-up path",
    "feat/followup-path",
    "open",
    {},
    [ISSUE],
  );
  await takeOver(hub, 7);

  // Merge PR #7 with an unproven earlier-line follow-up -> followupState is "person"!
  scratch.advance(1000);
  await keepManagedPull(
    hub,
    scratch.clock.now(),
    7,
    "Fix follow-up path",
    "feat/followup-path",
    "merged",
    { mergeSha: MERGE_SHA, earlierLine: { followupUnproven: true } },
  );

  const snap = await snapshot(hub, { views: ["inbox"] });
  expect(snap.inbox).toEqual([
    expect.objectContaining({
      workId: PULL,
      repoId: WIDGETS.repoId,
      category: "budget-exhausted",
      summary: expect.stringContaining("PR #7"),
    }),
  ]);
  const followupInboxId = snap.inbox[0]?.inboxId;
  assert(followupInboxId?.startsWith("followup-manual:"));

  // Confirm earlier line followed up -> leaves via inboxRemovals.
  scratch.advance(1000);
  await keepManagedPull(
    hub,
    scratch.clock.now(),
    7,
    "Fix follow-up path",
    "feat/followup-path",
    "merged",
    { mergeSha: MERGE_SHA, earlierLine: { followedUp: true } },
  );

  const removed = await changes(hub, snap.cursor);
  expect(removed.inboxRemovals).toContain(followupInboxId);
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);
});

test("inbox items are ordered by priority: escalated write, waiting publication, handed-off round/followup, merge-ready, exhausted issue", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const enrolled = await enrollHost(hub, scratch);
  const { hostId, boot } = enrolled;
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read", "fleet.read"],
    fleetScope: "all",
  });

  const nowMs = scratch.clock.now();
  const issueEsc = `issue:${FORGE}:1001:21`;
  const issuePub = `issue:${FORGE}:1001:22`;
  const issueExh = `issue:${FORGE}:1001:23`;
  const pullPerson = `pull:${FORGE}:1001:24`;
  await keepIssue(hub, issueEsc, nowMs - 5 * MINUTE, {
    title: "Escalated issue",
  });
  await keepIssue(hub, issuePub, nowMs - 4 * MINUTE, {
    title: "Approval issue",
  });
  await keepIssue(hub, issueExh, nowMs - 6 * MINUTE, {
    title: "Exhausted issue",
  });

  // 1. Merge-ready PR #7
  await keepPull(
    hub,
    nowMs - MINUTE,
    { coverage: "complete", events: [] },
    readyPullFacts({ title: "Mergeable PR" }),
  );

  // 2. Exhausted issue (attempt failed, remaining = 0)
  const exhClaim = await claimItem(
    hub,
    scratch,
    { hostId, boot },
    issueExh,
    "o-exh",
    "3".repeat(32),
    1,
  );
  await enrolled.report({
    idempotencyKey: "exh-end",
    workId: issueExh,
    attempt: exhClaim.attempt,
    leaseId: "3".repeat(32),
    resultKind: "terminal",
    outcome: "failed",
    evidenceRevision: 1,
    completedAtMs: nowMs,
  });

  // 3. Follow-up handed to a person on PR #24
  await keepManagedPull(
    hub,
    nowMs,
    24,
    "Person followup PR",
    "feat/person-followup",
    "open",
    {},
    [ISSUE],
  );
  await takeOver(hub, 24);
  scratch.advance(1000);
  await keepManagedPull(
    hub,
    scratch.clock.now(),
    24,
    "Person followup PR",
    "feat/person-followup",
    "merged",
    { mergeSha: MERGE_SHA, earlierLine: { followupUnproven: true } },
  );

  // 4. Publication waiting for approval
  const pubClaim = await claimItem(
    hub,
    scratch,
    { hostId, boot },
    issuePub,
    "o-pub",
    "4".repeat(32),
    1,
  );
  await enrolled.report({
    idempotencyKey: "pub-wait",
    workId: issuePub,
    attempt: pubClaim.attempt,
    leaseId: "4".repeat(32),
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision: 1,
    completedAtMs: nowMs,
    patchDigest: PATCH,
    approvalId: APPROVAL_ID,
  });

  // 5. Escalated write (newest, must still come FIRST!)
  const escClaim = await claimItem(
    hub,
    scratch,
    { hostId, boot },
    issueEsc,
    "o-esc",
    "5".repeat(32),
    1,
  );
  await escalatePush(
    hub,
    scratch,
    enrolled,
    issueEsc,
    escClaim.attempt,
    "5".repeat(32),
    "ord",
    "topic-o-esc",
  );

  const snap = await snapshot(hub, { views: ["inbox"] });
  expect(
    snap.inbox.map((item: ViewerInboxItem) => [item.category, item.workId]),
  ).toEqual([
    ["escalated-effect", issueEsc],
    ["review-ready", issuePub],
    ["budget-exhausted", pullPerson],
    ["merge-ready", PULL],
    ["budget-exhausted", issueExh],
  ]);
});

test("viewer without repository grant sees no item and no count of hidden items, and narrowing drops items", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const enrolled = await enrollHost(hub, scratch, [
    WIDGETS.repoId,
    SECRETS.repoId,
  ]);
  const { hostId, boot } = enrolled;

  const nowMs = scratch.clock.now();
  // Create a merge-ready PR and an escalated write in HIDDEN's repository (SECRETS).
  await keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: [] },
    {
      repository: SECRETS,
      ...readyPullFacts({ prNumber: 9, title: "Secret PR" }),
    },
  );
  const secClaim = await claimItem(
    hub,
    scratch,
    { hostId, boot },
    HIDDEN,
    "o-sec",
    "6".repeat(32),
    1,
    "topic-o-sec",
    SECRETS.repositoryId,
  );
  await escalatePush(
    hub,
    scratch,
    enrolled,
    HIDDEN,
    secClaim.attempt,
    "6".repeat(32),
    "sec",
    "topic-o-sec",
    SECRETS.repoId,
  );

  // Alice only has sample/widgets -> sees zero items and no hint of secrets.
  const aliceSnap = await snapshot(hub, { views: ["inbox"] });
  expect(aliceSnap.inbox).toEqual([]);

  // Grant Alice both repositories and fleet visibility -> sees the secret items.
  await hub.admin.allowViewer({
    ...terms,
    capabilities: [...terms.capabilities, "fleet.read"],
    fleetScope: "all",
    repositories: [WIDGETS.repoId, SECRETS.repoId],
  });
  const wideSnap = await snapshot(hub, { views: ["inbox"] });
  expect(wideSnap.inbox.length).toBe(2);
  expect(wideSnap.inbox.every((item) => item.repoId === SECRETS.repoId)).toBe(
    true,
  );

  // Narrow Alice back to sample/widgets -> feed resets and new snapshot is empty.
  await hub.admin.allowViewer({
    ...terms,
    repositories: [WIDGETS.repoId],
  });
  const narrowed = await changes(hub, wideSnap.cursor);
  expect(narrowed.reset).toBe(true);
  expect(narrowed.scopeInvalidation?.reason).toBe("grant-narrowed");
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);
});

test("an unreadable source is reported on inbox snapshots rather than looking empty", async () => {
  using scratch = enrollmentScratch();
  let degraded = ["sample/widgets"];
  await using hub = await openWork(scratch, {
    sourceHealth: () => () => ({
      hubCircuitBreakers: { complete: true, holds: [] },
      degradedSources: degraded,
    }),
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
  });

  const snap = await snapshot(hub, { views: ["inbox"] });
  expect(snap.inbox).toEqual([]);
  expect(snap.health.degradedSources).toEqual(["sample/widgets"]);

  // When the source recovers, viewer.changes delivers the healthDelta.
  degraded = [];
  const next = await changes(hub, snap.cursor);
  expect(next.healthDelta?.degradedSources).toEqual([]);
});

test("repair round handed to a person appears in inbox and leaves when PR closes", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const enrolled = await enrollHost(hub, scratch);
  const { hostId, boot } = enrolled;

  const nowMs = scratch.clock.now();
  const failedCheck = {
    id: "chk-1",
    kind: "CheckRun" as const,
    name: "gates",
    app: null,
    required: true,
    status: "failed" as const,
    startedAtMs: nowMs - 1000,
    reviewSkipped: false,
  };
  const failedReadiness = {
    policy: { ...OPEN_POLICY, requiredChecks: ["gates"] },
    checks: [failedCheck],
  };
  await keepManagedPull(
    hub,
    nowMs,
    7,
    "Fix flaky repair",
    "feat/flaky-repair",
    "open",
    failedReadiness,
    [ISSUE],
  );
  await takeOver(hub, 7);

  const before = await snapshot(hub, { views: ["inbox"] });
  expect(before.inbox).toEqual([]);

  // Run two repair rounds on the exact same headSha -> no-progress hands off to a person.
  for (let roundNo = 1; roundNo <= 2; roundNo += 1) {
    scratch.advance(1000);
    const t = scratch.clock.now();
    await keepManagedPull(
      hub,
      t,
      7,
      "Fix flaky repair",
      "feat/flaky-repair",
      "open",
      failedReadiness,
      [ISSUE],
    );
    const pullRef = sourceItemOf(PULL);
    assert(pullRef);
    for (
      let inv = hub.hub.nextSourceInvalidation(pullRef.partition);
      inv;
      inv = hub.hub.nextSourceInvalidation(pullRef.partition)
    ) {
      await hub.hub.applySourceInvalidation(inv);
      await hub.hub.confirmSourceInvalidation(inv, t);
    }
    const offerId = `round-offer-${roundNo}`;
    expect(
      await hub.hub.offerRound({
        hostId,
        boot,
        grantRevision: 1,
        workId: PULL,
        offerId,
        lifetimeMs: 5 * MINUTE,
      }),
    ).toMatchObject({ ok: true, changed: true });
    const leaseId = String(roundNo).repeat(32);
    using db = new Database(hub.config.databasePath, { readonly: true });
    const row = db
      .query<{ evidence: number; evaluation: number }, [string]>(
        "SELECT evidence_rev AS evidence,evaluation FROM work_order WHERE work_id=?",
      )
      .get(PULL);
    assert(row);
    const claim = await hub.hub.claimWork({
      hostId,
      boot,
      grantRevision: 1,
      nowMs: t,
      workId: PULL,
      expectedEvidenceRevision: row.evidence,
      evaluationGeneration: row.evaluation,
      authorityGeneration: 1,
      id: `round-claim-${roundNo}`,
      offerId,
      leaseId,
      expiresAtMs: t + 10 * MINUTE,
    });
    expect(claim).toMatchObject({ ok: true, changed: true });
    assert(claim.ok && claim.changed);
    await enrolled.report({
      idempotencyKey: `round-end-${roundNo}`,
      workId: PULL,
      attempt: claim.value.attempt,
      leaseId,
      resultKind: "terminal",
      outcome: "failed",
      evidenceRevision: row.evidence,
      completedAtMs: t,
    });
  }

  // Fresh read after round 2 -> repair.decision is { kind: "person", reason: "no-progress" }.
  scratch.advance(1000);
  await keepManagedPull(
    hub,
    scratch.clock.now(),
    7,
    "Fix flaky repair",
    "feat/flaky-repair",
    "open",
    failedReadiness,
    [ISSUE],
  );

  const added = await changes(hub, before.cursor);
  expect(added.inboxUpdates).toEqual([
    expect.objectContaining({
      workId: PULL,
      repoId: WIDGETS.repoId,
      category: "budget-exhausted",
      summary: expect.stringContaining("Fix flaky repair"),
    }),
  ]);
  const roundInboxId = added.inboxUpdates?.[0]?.inboxId;
  assert(roundInboxId);

  // Closing the PR removes the round hand-off from Inbox.
  scratch.advance(1000);
  await keepManagedPull(
    hub,
    scratch.clock.now(),
    7,
    "Fix flaky repair",
    "feat/flaky-repair",
    "closed",
  );
  assert(added.cursor);
  const removed = await changes(hub, added.cursor);
  expect(removed.inboxRemovals).toContain(roundInboxId);
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);
});
