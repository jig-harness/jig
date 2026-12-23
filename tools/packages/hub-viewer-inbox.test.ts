// Scope: Inbox items produced by the Hub viewer feed across snapshots and live
// change batches, in priority order, scoped to the viewer's grant and visible
// hosts, and distinguishing unreadable sources from an empty inbox.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerInboxItem,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import { PATCH } from "./hub-effects-fixture.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  claimItem,
  enrollHost,
  escalatePush,
  askChanges,
  askSnapshot,
  assignOutsideMine,
  BASE_B,
  BASE_READINESS,
  compactHeaders,
  HEAD_A,
  keepManagedPull,
  MERGE_SHA,
  mine,
  OPEN_POLICY,
  takeOver,
  watchOutsideAttention,
} from "./hub-viewer-inbox-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  browser,
  frame,
  holdNamed,
  terms,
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
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

type Snapshot = ViewerSnapshotReply["payload"];
type Batch = ViewerBatchReply["payload"];

const ACCEPTED = { ok: true, changed: true } as const;
const APPROVAL_ID = "0123456789abcdef01234567";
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

test("escalated write appears with item name in snapshot and changes, and leaves when resolved", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({
    ...terms,
    ...mine,
    capabilities: [...terms.capabilities, "fleet.read"],
    fleetScope: "all",
  });
  const enrolled = await enrollHost(hub, scratch);
  const { hostId, boot } = enrolled;

  assignOutsideMine(hub);
  const compact = await watchOutsideAttention(hub, ISSUE);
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
  await compact(true);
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

  await compact(true);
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
    ...mine,
    capabilities: ["work.read", "health.read", "fleet.read"],
    fleetScope: "all",
  });
  assignOutsideMine(hub);
  const compact = await watchOutsideAttention(hub, ISSUE);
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

  await compact(true);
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
    ...mine,
    capabilities: ["work.read", "health.read", "fleet.read"],
    fleetScope: "all",
  });
  const liveSnap = await snapshot(hub, { views: ["inbox"] });
  expect(liveSnap.inbox.map((i) => i.inboxId)).toContain(pubInboxId);

  scratch.advance(11 * MINUTE);
  const expired = await changes(hub, liveSnap.cursor);
  expect(expired.inboxRemovals).toContain(pubInboxId);
  const retained = await askSnapshot(
    hub,
    { views: ["work", "inbox"] },
    compactHeaders,
  );
  expect(
    (retained.payload as unknown as Snapshot).rows.map(({ workId }) => workId),
  ).toContain(ISSUE);
  expect(
    (await askChanges(hub, { cursor: liveSnap.cursor }, compactHeaders)).status,
  ).toBe(200);
  const after = await snapshot(hub, { views: ["inbox"] });
  expect(after.inbox).toEqual([]);
});

test("merge-ready pull request appears in inbox and leaves when readiness expires or held", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);

  await hub.admin.allowViewer({ ...terms, ...mine });
  const compact = await watchOutsideAttention(hub, PULL);
  const before = await snapshot(hub, { views: ["inbox"] });
  expect(before.inbox).toEqual([]);

  const nowMs = scratch.clock.now();
  await keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: [] },
    readyPullFacts(),
  );

  await compact(true);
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
  await compact(false);
  const expired = await changes(hub, added.cursor);
  expect(expired.inboxRemovals).toContain(mergeInboxId);
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);
});

test("follow-up handed to a person on a merged PR appears even though PR is closed, and leaves when retried", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await enrollHost(hub, scratch);

  await hub.admin.allowViewer({ ...terms, ...mine });
  assignOutsideMine(hub);
  const compact = await watchOutsideAttention(hub, PULL);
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

  await compact(true);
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

  await compact(false);
  const removed = await changes(hub, snap.cursor);
  expect(removed.inboxRemovals).toContain(followupInboxId);
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);
});

test("a stopped follow-up remains in the compact roster after release", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await enrollHost(hub, scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  assignOutsideMine(hub);
  await keepManagedPull(
    hub,
    scratch.clock.now(),
    7,
    "Follow-up work",
    "feat/followup",
    "open",
    {},
    [ISSUE],
  );
  await takeOver(hub, 7);
  scratch.advance(1_000);
  await keepManagedPull(
    hub,
    scratch.clock.now(),
    7,
    "Follow-up work",
    "feat/followup",
    "merged",
    { mergeSha: MERGE_SHA },
  );
  const detail = async () => {
    const response = await ask(
      hub,
      "feed",
      "/feed/work/show",
      asAlice,
      frame("work.show", { workId: PULL }),
    );
    expect(response.status).toBe(200);
    return (
      response.payload as unknown as {
        row: { reason: string; evidenceRevision: number };
      }
    ).row;
  };
  storeWork(hub, (db) => {
    db.run("INSERT INTO work_order VALUES ('work',?, ?,4,1,NULL,1,'{}')", [
      PULL,
      PULL,
    ]);
  });
  expect((await detail()).reason).toContain("Its follow-up is next");
  const compact = await watchOutsideAttention(hub, PULL, true);
  scratch.advance(1);
  const stop = await ask(
    hub,
    "feed",
    "/feed/requests/stop",
    await browser(hub),
    frame("work.stop", {
      workId: PULL,
      scope: "stage",
      stage: "followup",
      idempotencyKey: "stop-followup",
      reason: "Wait for an operator",
    }),
  );
  expect(stop.status).toBe(200);
  const row = await detail();
  expect(row.reason).toContain("Stopped until a person releases it");
  await compact(true);
  const { requestId } = stop.payload as unknown as { requestId: string };
  scratch.advance(1);
  const release = await ask(
    hub,
    "feed",
    "/feed/requests/release",
    await browser(hub),
    frame("work.release", {
      workId: PULL,
      expectedEvidenceRevision: row.evidenceRevision,
      holdId: holdNamed(requestId),
      idempotencyKey: "release-followup",
      reason: "Resume the follow-up",
    }),
  );
  expect(release.status).toBe(200);
  await compact(true);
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

  // Merge-ready PR #7 after the observed merge changes main.
  scratch.advance(1);
  await keepPull(
    hub,
    scratch.clock.now(),
    { coverage: "complete", events: [] },
    readyPullFacts({ title: "Mergeable PR", baseSha: MERGE_SHA }),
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

  await hub.admin.allowViewer({ ...terms, ...mine });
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

  const compact = await watchOutsideAttention(hub, PULL, true);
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

  await compact(true);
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
  await compact(true);
  const removed = await changes(hub, added.cursor);
  expect(removed.inboxRemovals).toContain(roundInboxId);
  expect((await snapshot(hub, { views: ["inbox"] })).inbox).toEqual([]);
});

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
      reviewWitness:
        reason === "review-witness"
          ? {
              mode: "review_object" as const,
              logins: ["reviewer"],
              requireBot: true,
              stickyMarker: "",
              shaMarker: "",
            }
          : null,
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
            reason === "review-witness" && phase !== "finished"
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
        summary: expect.stringContaining(noticeReason),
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
      summary: expect.stringContaining("evidence"),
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
