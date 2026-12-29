// Scope: a person's hold on a merged pull request appears as one Inbox card
// only when the pull request is merged, the hold is in force, and it stops the
// follow-up (not begun or finished and waiting). Runs on SQLite and PostgreSQL.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { expect, spyOn, test } from "bun:test";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import {
  succeed,
  type ViewerAccess,
} from "../../packages/hub/src/core/viewer/ports.ts";
import { createWorkRequests } from "../../packages/hub/src/core/viewer/work-requests.ts";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import { createRecoveredViewerWorkStore } from "../../packages/hub/src/adapters/viewer/recovered-work-store.ts";
import { holdIdOf } from "../../packages/hub/src/storage/work-id.ts";
import {
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { completeWorkRead } from "../../packages/hub/src/storage/work-read-rows.ts";
import type { ParkedDecision } from "../../packages/protocol/src/contract/entry.ts";
import {
  accepted,
  assignment,
  branch,
  grant,
  onPostgres,
  ownerEnrollment,
} from "./hub-storage-fixture.ts";
import {
  approvedBy,
  issueRead,
  pull,
  pullRead,
  readCommit,
  sha,
} from "./hub-storage-read-fixture.ts";
import {
  type Fixture,
  offerToRunner,
  open,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

const MINUTE = 60_000;
const ISSUE = "issue:forge:repository:12";
const PULL = "pull:forge:repository:7";
const REPO = "owner/repository";
const OTHER_REPO = "owner/other";
const CURSOR_KEY = new Uint8Array(32).fill(7);
const REPOSITORIES = [
  { repositoryId: "repository", repoId: REPO },
  { repositoryId: "other", repoId: OTHER_REPO },
] as const;

const issueTarget = {
  partition: trackerPartition("forge"),
  target: '["repository","12"]',
};

const accessFor = (over: Partial<ViewerAccess> = {}): ViewerAccess => ({
  instanceId: "sample",
  principalId: "human:alice",
  principalKind: "human",
  audience: "browser",
  grantRevision: 1,
  grantExpiresAtMs: Number.MAX_SAFE_INTEGER,
  scopeDigest: "scope-alice",
  repositories: [REPO],
  capabilities: ["work.read", "work.operate"],
  fleetScope: "all",
  teamIds: [],
  visibleHostIds: [runner.hostId],
  ...over,
});

const facts = (state: "open" | "merged" | "closed"): PullReadinessFacts => ({
  headBranch: { name: "change", repositoryId: "repository" },
  points: [],
  policy: {
    revision: null,
    requiredChecks: ["gates"],
    reviewerApp: null,
    reviewerPattern: null,
    reviewWitness: null,
    holdLabels: [],
  },
  checks: [],
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  threadsComplete: true,
  reviewedHead: false,
  earlierLine: {},
  ...(state === "merged" ? { mergeSha: sha("c") } : {}),
});

const sampleQuestion: ParkedDecision = {
  schema: "parked-decision/v1",
  class: "scope",
  call: {
    id: "followup-q1",
    question: "Close the issue now?",
    why: "A remaining task was found.",
    recommended: "a",
    options: [
      { id: "a", name: "Close", summary: "Close the issue.", pay: [] },
      { id: "b", name: "Keep open", summary: "Leave open.", pay: [] },
    ],
  },
  steps: ["Close or keep the issue open."],
  alreadyDone: "Merged pull request #7.",
};

type ClaimRef = { leaseId: string; attempt: number; evidenceRevision: number };

async function createWorld(f: Fixture, options: { managed?: boolean } = {}) {
  const { managed = true } = options;
  let nowMs = 1_000_000;
  const now = () => nowMs;
  const expiresAtMs = nowMs + 10_000 * MINUTE;
  ownerEnrollment(
    f.db,
    { ...grant, subject: runner.hostId, expiresAtMs },
    REPO,
  );
  const configured = {
    ...f,
    config: { ...f.config, repositories: [...REPOSITORIES] },
  };
  const hub = await open(configured, { now });
  await offerToRunner(hub, runner, expiresAtMs);
  expect(await hub.addPartition(issueTarget.partition)).toMatchObject({
    ok: true,
  });
  const iRead = issueRead(
    {
      sourceInstanceId: "forge",
      namespace: "repository",
      itemId: "12",
      issueKey: "12",
      observedAtMs: nowMs,
      state: "open",
      issueLabels: [],
    },
    "repository",
  );
  expect(
    await hub.recordTrustedRead(
      readCommit(hub.captureSourceTarget(issueTarget), [iRead]),
    ),
  ).toEqual(accepted);
  const input = hub.nextSourceInvalidation(issueTarget.partition);
  assert(input);
  expect(await hub.applySourceInvalidation(input)).toEqual(accepted);
  expect(await hub.confirmSourceInvalidation(input, nowMs)).toEqual(accepted);
  expect(
    await hub.recordWorkOffer({
      ...runner,
      workId: ISSUE,
      offerId: "offer-issue-12",
      target: JSON.stringify([issueTarget.partition, issueTarget.target]),
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 1,
      expiresAtMs: nowMs + 1,
      targets: [
        { ...branch, ref: "refs/heads/issue-12" },
        { ...assignment, itemId: "issue-12" },
      ],
      inputs: [input],
    }),
  ).toEqual(accepted);

  const readPull = async (
    state: "open" | "merged" | "closed",
    prNumber = 7,
    title = "Export report",
  ) => {
    nowMs += MINUTE;
    const target =
      prNumber === 7
        ? pull
        : {
            partition: repoPartition("forge", "repository"),
            target: JSON.stringify(["pull", prNumber]),
          };
    const read = pullRead({
      prNumber,
      title,
      observedAtMs: nowMs,
      state,
      isDraft: false,
      pullLabels: [],
      approvalEvidence: approvedBy([]),
    });
    expect(
      await hub.recordTrustedRead(
        readCommit(hub.captureSourceTarget(target), [read], {
          pullReadiness: facts(state),
        }),
      ),
    ).toEqual(accepted);
  };

  await readPull("open");
  if (managed) {
    expect(
      await hub.takeOverPull({
        forgeId: "forge",
        repositoryId: "repository",
        number: 7,
        repo: REPO,
        baseBranch: "main",
        defaultBranch: "main",
        actor: "owner",
        issue: "12",
      }),
    ).toMatchObject({ ok: true });
  }

  const projection = createRecoveredWorkProjection({
    storage: hub,
    repositories: REPOSITORIES,
    now,
  });
  const workStore = createRecoveredViewerWorkStore({
    storage: hub,
    verifyAccess: () => succeed(undefined),
    repositoryOf: projection.repositoryOf,
  });
  const requests = createWorkRequests(workStore);
  const feed = createRecoveredFeed({
    storage: hub,
    repositories: REPOSITORIES,
    cursorKey: CURSOR_KEY,
    recoveryEpoch: 0,
    now,
  });

  let seq = 0;
  let offers = 0;
  const controller = new AbortController();

  const currentRevision = (workId: string) => {
    const shown = projection["work.show"](
      { workId },
      { access: accessFor(), signal: controller.signal },
    );
    assert(shown.ok, `work.show failed for ${workId}`);
    return shown.value.row.evidenceRevision;
  };

  return {
    hub,
    now,
    advance(ms: number) {
      nowMs += ms;
    },
    readPull,
    async offerFollowup() {
      offers += 1;
      return await hub.offerFollowup({
        ...runner,
        workId: PULL,
        offerId: `followup-offer-${offers}`,
        lifetimeMs: 5 * MINUTE,
      });
    },
    async claimFollowup() {
      const offered = await hub.offerFollowup({
        ...runner,
        workId: PULL,
        offerId: `followup-offer-${++offers}`,
        lifetimeMs: 5 * MINUTE,
      });
      assert(offered.ok, `offerFollowup failed: ${JSON.stringify(offered)}`);
      const order = f.db
        .query<{ evidence: number; evaluation: number }, [string]>(
          "SELECT evidence_rev AS evidence,evaluation FROM work_order WHERE work_id=?",
        )
        .get(PULL);
      assert(order, "expected work_order for PULL");
      const leaseId = `followup-lease-${offers}`;
      const claimed = await hub.claimWork({
        ...runner,
        workId: PULL,
        offerId: `followup-offer-${offers}`,
        expectedEvidenceRevision: Number(order.evidence),
        evaluationGeneration: Number(order.evaluation),
        authorityGeneration: 1,
        id: `claim-${offers}`,
        idempotencyKey: `claim-${offers}`,
        leaseId,
        nowMs,
        expiresAtMs: nowMs + 10 * MINUTE,
      });
      assert(claimed.ok, `claimWork failed: ${JSON.stringify(claimed)}`);
      return {
        leaseId,
        attempt: claimed.value.attempt,
        evidenceRevision: Number(order.evidence),
      };
    },
    async recordProposal(claim: ClaimRef, approvalId?: string) {
      const res = await hub.recordWorkResult({
        id: `proposal-${++seq}`,
        idempotencyKey: `proposal-${seq}`,
        hostId: runner.hostId,
        authorityGeneration: 1,
        nowMs,
        result: {
          idempotencyKey: `proposal-${seq}`,
          workId: PULL,
          attempt: claim.attempt,
          leaseId: claim.leaseId,
          resultKind: "proposal",
          outcome: "proposed",
          evidenceRevision: claim.evidenceRevision,
          completedAtMs: nowMs,
          ...(approvalId ? { approvalId } : {}),
        },
      });
      expect(res).toMatchObject({ ok: true });
    },
    async recordTerminal(
      claim: ClaimRef,
      outcome: "completed" | "refused" | "asked",
    ) {
      const base = {
        idempotencyKey: `terminal-${++seq}`,
        workId: PULL,
        attempt: claim.attempt,
        leaseId: claim.leaseId,
        evidenceRevision: claim.evidenceRevision,
        completedAtMs: nowMs,
      };
      const result =
        outcome === "asked"
          ? {
              ...base,
              resultKind: "terminal" as const,
              outcome: "asked" as const,
              question: sampleQuestion,
            }
          : {
              ...base,
              resultKind: "terminal" as const,
              outcome,
              ...(outcome === "refused"
                ? { summary: "The approved branch is missing." }
                : {}),
            };
      const res = await hub.recordWorkResult({
        id: `terminal-${seq}`,
        idempotencyKey: `terminal-${seq}`,
        hostId: runner.hostId,
        authorityGeneration: 1,
        nowMs,
        verifiedHosts: [runner.hostId],
        result,
      });
      expect(res).toMatchObject({ ok: true });
    },
    async viewerHold({
      workId = PULL,
      holdUntilAtMs,
      access = accessFor(),
      reason = "Hold until reviewed",
    }: {
      workId?: string;
      holdUntilAtMs?: number;
      access?: ViewerAccess;
      reason?: string;
    } = {}) {
      const id = `vhold-${++seq}`;
      const before = new Set(
        (hub.workItem(workId, ["repository"])?.holds ?? []).map(
          ({ holdId }) => holdId,
        ),
      );
      const reply = await requests.record(
        access,
        {
          kind: "work.hold",
          v: 1,
          id,
          payload: {
            workId,
            expectedEvidenceRevision: currentRevision(workId),
            idempotencyKey: id,
            reason,
            ...(holdUntilAtMs === undefined ? {} : { holdUntilAtMs }),
          },
        },
        controller.signal,
      );
      if (!reply.ok) return { ok: false, code: reply.code };
      const added = (hub.workItem(workId, ["repository"])?.holds ?? []).find(
        ({ holdId }) => !before.has(holdId),
      );
      return added ? { ok: true, holdId: added.holdId } : { ok: true };
    },
    async adminHold(
      requestId: string,
      workId = PULL,
      action: "hold" | "stop" = "hold",
    ) {
      expect(
        await hub.recordWorkControl({
          action,
          requestId,
          actor: "admin",
          revision: 1,
          target: workId,
        }),
      ).toMatchObject({ ok: true });
      return holdIdOf(requestId, "admin");
    },
    async viewerStop(workId = PULL) {
      const id = `vstop-${++seq}`;
      const reply = await requests.record(
        accessFor(),
        {
          kind: "work.stop",
          v: 1,
          id,
          payload: {
            workId,
            scope: "drive",
            idempotencyKey: id,
            reason: "Stop drive",
          },
        },
        controller.signal,
      );
      expect(reply).toMatchObject({ ok: true });
    },
    async viewerRelease(
      holdId: string,
      {
        workId = PULL,
        access = accessFor(),
      }: { workId?: string; access?: ViewerAccess } = {},
    ) {
      const id = `vrel-${++seq}`;
      const reply = await requests.record(
        access,
        {
          kind: "work.release",
          v: 1,
          id,
          payload: {
            workId,
            expectedEvidenceRevision: currentRevision(workId),
            idempotencyKey: id,
            holdId,
            reason: "Ready to proceed",
          },
        },
        controller.signal,
      );
      return reply.ok ? { ok: true } : { ok: false, code: reply.code };
    },
    snapshot(access = accessFor()) {
      const snap = feed.snapshot({ views: ["work", "merge", "inbox"] }, access);
      assert(snap?.ok, `snapshot failed: ${JSON.stringify(snap)}`);
      return {
        inbox: snap.value.inbox,
        rows: snap.value.rows,
        cursor: snap.value.cursor,
      };
    },
    changes(cursor: string, access = accessFor()) {
      const batch = feed.changes({ cursor }, access);
      assert(batch.ok, `changes failed: ${JSON.stringify(batch)}`);
      return {
        ...(batch.value.inboxUpdates === undefined
          ? {}
          : { inboxUpdates: batch.value.inboxUpdates }),
        ...(batch.value.inboxRemovals === undefined
          ? {}
          : { inboxRemovals: batch.value.inboxRemovals }),
        cursor: batch.value.cursor,
      };
    },
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}

const holdCards = (
  items: readonly { inboxId: string; workId: string; summary: string }[],
  workId = PULL,
) =>
  items.filter(
    (item) => item.workId === workId && item.inboxId.startsWith("hold:"),
  );

test("decision table: open, closed, unmanaged merged, none, Hub holds, and done never produce a person-hold card", async () => {
  // Open PR with viewer hold (in force, released, expired) and administrator hold
  {
    using f = recoveryFixture();
    using w = await createWorld(f);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    const vh = await w.viewerHold({ holdUntilAtMs: w.now() + 5 * MINUTE });
    expect(vh.ok).toBe(true);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    w.advance(5 * MINUTE);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    const vh2 = await w.viewerHold();
    assert(vh2.holdId);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    expect((await w.viewerRelease(vh2.holdId)).ok).toBe(true);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    await w.adminHold("admin-open-1");
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
  }

  // Closed (unmerged) PR with viewer hold (in force, released, expired) and administrator hold
  {
    using f = recoveryFixture();
    using w = await createWorld(f);
    await w.readPull("closed");
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    const vh = await w.viewerHold({ holdUntilAtMs: w.now() + 5 * MINUTE });
    expect(vh.ok).toBe(true);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    w.advance(5 * MINUTE);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    await w.adminHold("admin-closed-1");
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
  }

  // Never-offered open or closed PR with admin hold: release still matches main (no work_order created)
  for (const state of ["open", "closed"] as const) {
    using f = recoveryFixture();
    using w = await createWorld(f);
    if (state === "closed") await w.readPull("closed");
    const adminId = await w.adminHold(`admin-unoffered-${state}`);
    expect((await w.viewerRelease(adminId)).ok).toBe(false);
  }

  // Unmanaged merged PR with administrator hold (viewer cannot hold unmanaged PR): no follow-up exists
  {
    using f = recoveryFixture();
    using w = await createWorld(f, { managed: false });
    await w.readPull("merged");
    expect((await w.viewerHold()).ok).toBe(false);
    await w.adminHold("admin-unmanaged-1");
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
  }

  // Merged managed PR with Hub refusal hold: only existing refused: card, no hold: card
  {
    using f = recoveryFixture();
    using w = await createWorld(f);
    await w.readPull("merged");
    const claim = await w.claimFollowup();
    await w.recordTerminal(claim, "refused");
    const items = w.snapshot().inbox;
    expect(items.filter((i) => i.inboxId.startsWith("refused:"))).toHaveLength(
      1,
    );
    expect(holdCards(items)).toEqual([]);
    const refusalId = items.find((i) =>
      i.inboxId.startsWith("refused:"),
    )?.inboxId;
    assert(refusalId);
    expect((await w.viewerRelease(refusalId)).ok).toBe(true);
    expect(w.snapshot().inbox.filter((i) => i.workId === PULL)).toEqual([]);
  }

  // Merged managed PR with Hub question hold: only existing question: card, no hold: card
  {
    using f = recoveryFixture();
    using w = await createWorld(f);
    await w.readPull("merged");
    const claim = await w.claimFollowup();
    await w.recordTerminal(claim, "asked");
    const items = w.snapshot().inbox;
    expect(items.filter((i) => i.category === "needs-decision")).toHaveLength(
      1,
    );
    expect(holdCards(items)).toEqual([]);
    // Adding a viewer or admin hold while waiting on a question does not add a Follow-up held card
    expect((await w.viewerHold()).ok).toBe(true);
    await w.adminHold("admin-question-1");
    const afterHold = w.snapshot().inbox;
    expect(
      afterHold.filter((i) => i.category === "needs-decision"),
    ).toHaveLength(1);
    expect(holdCards(afterHold)).toEqual([]);
  }

  // Merged managed PR with follow-up done: neither viewer nor administrator hold produces a card
  {
    using f = recoveryFixture();
    using w = await createWorld(f);
    await w.readPull("merged");
    const claim = await w.claimFollowup();
    await w.recordTerminal(claim, "completed");
    expect((await w.viewerHold()).ok).toBe(true);
    await w.adminHold("admin-done-1");
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
  }

  // Merged managed PR with a stop alone, or hold aimed only at the linked issue: no hold: card
  {
    using f = recoveryFixture();
    using w = await createWorld(f);
    await w.readPull("merged");
    await w.viewerStop();
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    expect((await w.viewerHold({ workId: ISSUE })).ok).toBe(true);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
  }
}, 30_000);

test("merged PR with follow-up not begun: viewer hold (before or after merge) and admin hold show one card; release lets follow-up start", async () => {
  for (const placer of [
    "viewer-before-merge",
    "viewer-after-merge",
    "administrator",
  ] as const) {
    using f = recoveryFixture();
    using w = await createWorld(f);
    let holdId: string;
    if (placer === "viewer-before-merge") {
      const placed = await w.viewerHold();
      assert(placed.ok && placed.holdId);
      holdId = placed.holdId;
      expect(holdCards(w.snapshot().inbox)).toEqual([]);
      await w.readPull("merged");
    } else if (placer === "viewer-after-merge") {
      await w.readPull("merged");
      const placed = await w.viewerHold();
      assert(placed.ok && placed.holdId);
      holdId = placed.holdId;
    } else {
      await w.readPull("merged");
      holdId = await w.adminHold("admin-merged-1");
    }

    // Work groups and default Work list stay unchanged (no held merged PR added)
    const groups = completeWorkRead(
      w.hub.dashboardGroups(["repository"], ["repository"], {
        principalId: "human:alice",
        identities: [],
        everyone: true,
        repositoryNames: new Map([["repository", REPO]]),
      }),
    );
    expect(groups.groupOf(PULL)).toBe("outside");
    const listed = w.hub.openWorkItems(["repository"], 50);
    expect(listed.items.some((item) => item.workId === PULL)).toBe(false);

    // Follow-up is blocked while held
    expect(w.hub.followupsToOffer("forge", "repository")).toEqual([]);

    // One Inbox card appears for the hold
    const before = w.snapshot();
    const cards = holdCards(before.inbox);
    expect(cards).toEqual([
      expect.objectContaining({
        inboxId: holdId,
        occurrenceId: holdId,
        workId: PULL,
        repoId: REPO,
        category: "budget-exhausted",
        summary: "Follow-up held: PR #7 · Export report",
      }),
    ]);

    // Release by its holdId removes the card and lets the follow-up proceed
    expect(await w.viewerRelease(holdId)).toEqual({ ok: true });
    const delta = w.changes(before.cursor);
    expect(delta.inboxRemovals).toContain(holdId);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    expect(w.hub.followupsToOffer("forge", "repository")).toEqual([PULL]);
    expect(await w.offerFollowup()).toMatchObject({ ok: true });
  }
});

test("merged PR follow-up running vs finished-and-waiting: no card while running, card once proposal is recorded, release unblocks publication", async () => {
  using f = recoveryFixture();
  using w = await createWorld(f);
  await w.readPull("merged");
  const claim = await w.claimFollowup();

  // Hold while follow-up is running (no proposal yet): agent keeps running -> no card
  const placed = await w.viewerHold();
  assert(placed.ok && placed.holdId);
  expect(holdCards(w.snapshot().inbox)).toEqual([]);

  // Agent finishes and records proposal -> finished and waiting -> card appears!
  await w.recordProposal(claim);
  const heldSnap = w.snapshot();
  expect(holdCards(heldSnap.inbox)).toEqual([
    expect.objectContaining({
      inboxId: placed.holdId,
      occurrenceId: placed.holdId,
      workId: PULL,
      repoId: REPO,
      category: "budget-exhausted",
      summary: "Follow-up result held: PR #7 · Export report",
    }),
  ]);

  // While held, lease renewal reports stopReason: "hold" and keeps lease alive
  const heldRenewal = await w.hub.renewLeases({
    ...runner,
    authorityGeneration: 1,
    nowMs: w.now(),
    leases: [{ leaseId: claim.leaseId, workId: PULL, attempt: claim.attempt }],
  });
  expect(heldRenewal).toMatchObject({
    ok: true,
    value: [{ status: "work-stopped", stopReason: "hold" }],
  });

  // While held, a stop also placed on the drive ends the attempt rather than waiting to publish -> no card
  // (Verify in a separate subcase below so we can release cleanly here.)

  // Release by holdId takes the card away and unblocks the host to publish
  expect((await w.viewerRelease(placed.holdId)).ok).toBe(true);
  const delta = w.changes(heldSnap.cursor);
  expect(delta.inboxRemovals).toContain(placed.holdId);
  expect(holdCards(w.snapshot().inbox)).toEqual([]);

  const unheldRenewal = await w.hub.renewLeases({
    ...runner,
    authorityGeneration: 1,
    nowMs: w.now(),
    leases: [{ leaseId: claim.leaseId, workId: PULL, attempt: claim.attempt }],
  });
  expect(unheldRenewal).toMatchObject({
    ok: true,
    value: [{ status: "renewed" }],
  });
});

test("finished-and-waiting follow-up with administrator hold also shows card, and with a stop shows none", async () => {
  using f = recoveryFixture();
  using w = await createWorld(f);
  await w.readPull("merged");
  const claim = await w.claimFollowup();
  await w.recordProposal(claim);
  const adminId = await w.adminHold("admin-finished-1");
  expect(holdCards(w.snapshot().inbox)).toEqual([
    expect.objectContaining({
      inboxId: adminId,
      summary: "Follow-up result held: PR #7 · Export report",
    }),
  ]);
  // If a stop is placed on the open attempt, stop ends the attempt -> no publish-on-release card
  await w.viewerStop();
  expect(holdCards(w.snapshot().inbox)).toEqual([]);
});

test("an expired hold takes the card away without a click, and a second hold keeps a card until both end", async () => {
  // Expiration without a click (via both viewer.changes and viewer.snapshot)
  {
    using f = recoveryFixture();
    using w = await createWorld(f);
    await w.readPull("merged");
    const deadline = w.now() + 5 * MINUTE;
    const placed = await w.viewerHold({ holdUntilAtMs: deadline });
    assert(placed.ok && placed.holdId);
    const before = w.snapshot();
    expect(holdCards(before.inbox)).toHaveLength(1);

    // Advance past holdUntilAtMs without any click or DB write
    w.advance(5 * MINUTE);
    const delta = w.changes(before.cursor);
    expect(delta.inboxRemovals).toContain(placed.holdId);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    expect(w.hub.followupsToOffer("forge", "repository")).toEqual([PULL]);
  }

  // Two holds (viewer + viewer, and viewer + admin): second hold keeps a card
  {
    using f = recoveryFixture();
    using w = await createWorld(f);
    await w.readPull("merged");
    const first = await w.viewerHold({ reason: "First hold" });
    w.advance(1_000);
    const second = await w.viewerHold({ reason: "Second hold" });
    assert(first.ok && first.holdId && second.ok && second.holdId);

    // Only ONE Inbox card appears (for the first hold)
    const snap1 = w.snapshot();
    expect(holdCards(snap1.inbox).map((c) => c.inboxId)).toEqual([
      first.holdId,
    ]);

    // Release the first hold: card stays for the second hold, follow-up still held
    expect((await w.viewerRelease(first.holdId)).ok).toBe(true);
    const delta1 = w.changes(snap1.cursor);
    expect(delta1.inboxRemovals).toContain(first.holdId);
    expect(delta1.inboxUpdates?.map((c) => c.inboxId)).toContain(second.holdId);
    const snap2 = w.snapshot();
    expect(holdCards(snap2.inbox).map((c) => c.inboxId)).toEqual([
      second.holdId,
    ]);
    expect(w.hub.followupsToOffer("forge", "repository")).toEqual([]);

    // Release the second hold: card disappears and follow-up proceeds
    expect((await w.viewerRelease(second.holdId)).ok).toBe(true);
    expect(holdCards(w.snapshot().inbox)).toEqual([]);
    expect(w.hub.followupsToOffer("forge", "repository")).toEqual([PULL]);
  }
});

test("rights: unauthorized viewer sees no card or count change; read-only and service viewers cannot release", async () => {
  using f = recoveryFixture();
  using w = await createWorld(f);
  await w.readPull("merged");
  const placed = await w.viewerHold();
  assert(placed.ok && placed.holdId);

  // Viewer without work.read on owner/repository sees nothing and no count change
  const outsider = accessFor({
    principalId: "human:bob",
    scopeDigest: "scope-bob",
    repositories: [OTHER_REPO],
    capabilities: ["work.read", "work.operate"],
  });
  const outsiderSnap = w.snapshot(outsider);
  expect(outsiderSnap.inbox).toEqual([]);
  expect(outsiderSnap.rows).toEqual([]);
  expect(await w.viewerRelease(placed.holdId, { access: outsider })).toEqual({
    ok: false,
    code: "not-found",
  });

  // Read-only viewer on owner/repository sees the card, cannot release
  const reader = accessFor({
    principalId: "human:carol",
    scopeDigest: "scope-carol",
    capabilities: ["work.read"],
  });
  expect(holdCards(w.snapshot(reader).inbox)).toHaveLength(1);
  expect(await w.viewerRelease(placed.holdId, { access: reader })).toEqual({
    ok: false,
    code: "outside-scope",
  });

  // Service principal with work.operate sees the card, cannot release
  const service = accessFor({
    principalId: "service:bot",
    principalKind: "service",
    scopeDigest: "scope-bot",
    capabilities: ["work.read", "work.operate"],
  });
  expect(holdCards(w.snapshot(service).inbox)).toHaveLength(1);
  expect(await w.viewerRelease(placed.holdId, { access: service })).toEqual({
    ok: false,
    code: "outside-scope",
  });

  // Authorized human sees and releases it
  expect(holdCards(w.snapshot().inbox)).toHaveLength(1);
  expect((await w.viewerRelease(placed.holdId)).ok).toBe(true);
  expect(holdCards(w.snapshot().inbox)).toEqual([]);
});

test.skipIf(onPostgres)(
  "200 merged pull requests without a hold add no per-item statement reads to Inbox",
  async () => {
    let statementCount = 0;
    let counting = false;
    const wrapped = new WeakSet<object>();
    type Statement = ReturnType<Database["prepare"]>;
    const count = (stmt: Statement) => {
      if (wrapped.has(stmt)) return stmt;
      wrapped.add(stmt);
      for (const method of ["all", "values", "get", "iterate"] as const) {
        const orig = stmt[method];
        stmt[method] = ((...args: never[]) => {
          if (counting) statementCount += 1;
          return orig.apply(stmt, args);
        }) as never;
      }
      return stmt;
    };
    const { prepare, query } = Database.prototype;
    const s1 = spyOn(Database.prototype, "prepare").mockImplementation(
      function (this: Database, ...args: Parameters<typeof prepare>) {
        return count(prepare.apply(this, args));
      } as typeof prepare,
    );
    const s2 = spyOn(Database.prototype, "query").mockImplementation(function (
      this: Database,
      ...args: Parameters<typeof query>
    ) {
      return count(query.apply(this, args) as Statement);
    } as typeof query);
    try {
      using f = recoveryFixture();
      using w = await createWorld(f, { managed: false });
      const nowMs = w.now();
      const partition = repoPartition("forge", "repository");
      // Make PR #7 merged too so 0 open pulls remain, then seed 200 merged PRs without holds.
      await w.readPull("merged");
      f.db.exec("BEGIN");
      for (let n = 100; n < 300; n += 1) {
        const item = JSON.stringify(["pull", n]);
        f.db.run(
          `INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
            family_revision,evidence_rev,title,presence,head_sha,base_sha,closed_ms)
            VALUES (?,?,?,?,?,?,?,1,?,?,?,?,?)`,
          [
            partition,
            item,
            "pull",
            "merged",
            "repository",
            n,
            "{}",
            `Merged PR #${n}`,
            "{}",
            sha("a"),
            sha("b"),
            nowMs - 10_000,
          ],
        );
        f.db.run(
          `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
            VALUES (?,?,?,1,?,?,?)`,
          [
            partition,
            "pull-settlement",
            item,
            item,
            nowMs - 10_000,
            JSON.stringify({
              version: 1,
              outcome: "merged",
              mergeSha: sha("c"),
            }),
          ],
        );
      }
      f.db.exec("COMMIT");

      statementCount = 0;
      counting = true;
      const inbox = createInboxItems({
        storage: w.hub,
        repositories: REPOSITORIES,
      }).items(accessFor(), ["repository"], w.now());
      counting = false;
      expect(inbox.items).toEqual([]);
      // Must be constant (O(1)) and strictly positive (verifying counting worked).
      expect(statementCount).toBeGreaterThan(0);
      expect(statementCount).toBeLessThan(20);
      const plainCount = statementCount;

      statementCount = 0;
      counting = true;
      const activeInbox = createInboxItems({
        storage: w.hub,
        repositories: REPOSITORIES,
      }).items(accessFor(), ["repository"], w.now(), true);
      counting = false;
      expect(activeInbox.items).toEqual([]);
      expect(statementCount).toBeGreaterThan(0);
      expect(statementCount).toBeLessThan(40);
      console.log(
        `INBOX_STATEMENTS_200_MERGED plain=${plainCount} active=${statementCount}`,
      );
    } finally {
      counting = false;
      s1.mockRestore();
      s2.mockRestore();
    }
  },
);
