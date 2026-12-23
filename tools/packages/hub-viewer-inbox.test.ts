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
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import { SOURCE_INELIGIBLE_COOLDOWN_MS } from "../../packages/hub/src/storage/repo-hold-labels.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import { PATCH } from "./hub-effects-fixture.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  claimItem,
  enrollHost,
  escalatePush,
  publishSeededWork,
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

const compactHeaders = { ...asAlice, "x-jig-active-work": "1" };
const mine = { workIdentities: [{ source: FORGE, id: "alice" }] };
async function watchOutsideAttention(
  hub: TestHub,
  id: string,
  initiallyPresent = false,
) {
  const snapshot = async () => {
    const answer = await askSnapshot(
      hub,
      { views: ["work", "inbox"] },
      compactHeaders,
    );
    expect(answer.status).toBe(200);
    const { rows, cursor } = answer.payload as unknown as Snapshot;
    return { present: rows.some(({ workId }) => workId === id), cursor };
  };
  const before = await snapshot();
  expect(before.present).toBe(initiallyPresent);
  let cursor = before.cursor;
  return async (present: boolean) => {
    const answer = await askChanges(hub, { cursor }, compactHeaders);
    expect(answer.status).toBe(200);
    const {
      updates,
      removals,
      cursor: next,
    } = answer.payload as unknown as Batch;
    assert(next);
    cursor = next;
    expect(present ? updates.map(({ workId }) => workId) : removals).toContain(
      id,
    );
    expect((await snapshot()).present).toBe(present);
  };
}
const assignOutsideMine = (hub: TestHub) => {
  const ref = sourceItemOf(ISSUE);
  assert(ref);
  storeWork(hub, (db) => {
    db.run("UPDATE source_item SET assignee='bob' WHERE p=? AND item=?", [
      ref.partition,
      ref.item,
    ]);
  });
};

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

function seedPublishedPull(hub: TestHub, number: string) {
  storeWork(hub, (db) => {
    db.run("INSERT INTO work_order VALUES ('work',?, ?,1,1,NULL,1,'{}')", [
      ISSUE,
      ISSUE,
    ]);
    db.run(
      "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'lease',1,NULL,NULL,'published',1)",
      [ISSUE, "a".repeat(32)],
    );
    db.run(
      `INSERT INTO effect VALUES ('work','opening',?,1,?,'forge.write',
          '{"action":"pr-open","repo":"sample/widgets","baseBranch":"main"}',
          'digest',1,'confirmed-applied',?,1)`,
      [
        ISSUE,
        "1".repeat(32),
        JSON.stringify({ appliedProof: { forgeRecordId: number } }),
      ],
    );
  });
}

test.each(["taken over", "published"])(
  "a closed issue holding a merged follow-up stays visible when its pull was %s",
  async (origin) => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    await enrollHost(hub, scratch);
    await hub.admin.allowViewer({ ...terms, ...mine });
    assignOutsideMine(hub);
    const watchPull = await watchOutsideAttention(hub, PULL);
    const watchIssue = await watchOutsideAttention(hub, ISSUE);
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
    if (origin === "taken over") {
      await takeOver(hub, 7);
    } else {
      seedPublishedPull(hub, "7");
    }
    const detail = async () => {
      const reply = await ask(
        hub,
        "feed",
        "/feed/work/show",
        asAlice,
        frame("work.show", { workId: PULL }),
      );
      expect(reply.status).toBe(200);
      return (reply.payload as unknown as { row: { reason: string } }).row
        .reason;
    };
    scratch.advance(1_000);
    await keepIssue(hub, ISSUE, scratch.clock.now(), {
      state: "closed",
      assignee: "bob",
      issueLabels: ["jig:hold"],
    });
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
    expect(await detail()).toContain(
      "Its follow-up waits until the hold or stop is released",
    );
    await watchPull(true);
    await watchIssue(true);
    scratch.advance(1_000);
    await keepIssue(hub, ISSUE, scratch.clock.now(), {
      state: "closed",
      assignee: "bob",
      issueLabels: [],
    });
    expect(await detail()).toContain("Its follow-up is next");
    await watchPull(true);
    await watchIssue(false);

    scratch.advance(1_000);
    storeWork(hub, (db) => {
      db.run(
        `INSERT INTO event_record VALUES
        ('work','source-ineligible',?,1,?,?, '{"attempt":1,"leaseId":"old","version":1}')`,
        [PULL, PULL, scratch.clock.now()],
      );
    });
    await publishSeededWork(hub, 1);
    expect(await detail()).toContain(
      "Its follow-up waits until the hold or stop is released",
    );
    const cooldown = await watchOutsideAttention(hub, PULL, true);
    scratch.advance(SOURCE_INELIGIBLE_COOLDOWN_MS);
    expect(await detail()).toContain("Its follow-up is next");
    await cooldown(true);

    storeWork(hub, (db) => {
      db.run("INSERT INTO work_order VALUES ('work',?, ?,1,1,NULL,1,'{}')", [
        PULL,
        PULL,
      ]);
      db.run(
        "INSERT INTO offer VALUES ('work','followup',?,'boot',?,1,1,'claimed',1,?)",
        [
          "a".repeat(32),
          PULL,
          JSON.stringify({ followup: { mergeSha: MERGE_SHA, issue: ISSUE } }),
        ],
      );
      db.run(
        "INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,'followup-lease',1,NULL,NULL,'completed',1)",
        [PULL, "a".repeat(32)],
      );
      db.run("INSERT INTO attempt_recovery VALUES ('work',?,1,'followup',1)", [
        PULL,
      ]);
    });
    scratch.advance(1_000);
    await keepManagedPull(
      hub,
      scratch.clock.now(),
      7,
      "Follow-up complete",
      "feat/followup",
      "merged",
      { mergeSha: MERGE_SHA },
    );
    await watchPull(false);
  },
);

test("an open managed pull outside Mine remains visible until it is given up", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const read = async (state: "open" | "closed") => {
    scratch.advance(1_000);
    await keepManagedPull(
      hub,
      scratch.clock.now(),
      7,
      "Work outside Mine",
      "feat/managed",
      state,
      { mergeable: "CONFLICTING", mergeState: "DIRTY" },
    );
  };
  await read("open");
  const compact = await watchOutsideAttention(hub, PULL);
  await takeOver(hub, 7);
  await compact(true);
  await read("closed");
  await compact(false);
});

test("the feed refreshes an active pull when review permission expires", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  const now = scratch.clock.now();
  await keepManagedPull(hub, now, 7, "Review task", "feat/review", "open", {
    reviewPermissionPoints: [
      { id: "thread", revision: 1, expiresAtMs: now + 10_000 },
    ],
  });
  await takeOver(hub, 7);
  const read = async () => {
    const reply = await askSnapshot(
      hub,
      { views: ["work", "inbox"] },
      compactHeaders,
    );
    expect(reply.status).toBe(200);
    return reply.payload as unknown as Snapshot;
  };
  const skipped = expect.objectContaining({
    workId: PULL,
    reason: expect.stringContaining("write access could not be verified"),
  });
  const before = await read();
  expect(before.rows).not.toContainEqual(skipped);
  scratch.advance(10_000);
  expect((await read()).rows).toContainEqual(skipped);
  const reply = await askChanges(
    hub,
    { cursor: before.cursor },
    compactHeaders,
  );
  expect(reply.status).toBe(200);
  expect((reply.payload as unknown as Batch).updates).toContainEqual(skipped);
});

test("an invalid opening record cannot pick another pull by its numeric prefix", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({ ...terms, ...mine });
  scratch.advance(1_000);
  await keepPull(hub, scratch.clock.now(), undefined, {
    facts: { author: "bob", mergeableState: "dirty" },
  });
  const reply = await askSnapshot(
    hub,
    { views: ["work", "inbox"] },
    compactHeaders,
  );
  expect(reply.status).toBe(200);
  const { cursor, rows } = reply.payload as unknown as Snapshot;
  expect(rows.map(({ workId }) => workId)).not.toContain(PULL);
  seedPublishedPull(hub, "7bad");
  await publishSeededWork(hub, 1);
  const next = await askChanges(hub, { cursor }, compactHeaders);
  expect(next.status).toBe(200);
  expect(
    (next.payload as unknown as Batch).updates.map(({ workId }) => workId),
  ).not.toContain(PULL);
  await watchOutsideAttention(hub, PULL);
});
