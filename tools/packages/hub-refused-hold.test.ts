// Scope: Hub refusal holds (`actor='hub'`, `request_id LIKE 'refused:%'`) store
// the attempt even for unknown refusal summaries, appear in Work and Inbox with
// a plain reason (including legacy empty-body `{}` rows without migration), and
// stay held until a person releases them.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { createPrivateKey } from "node:crypto";
import { expect, test } from "bun:test";
import {
  isWorkResultReply,
  type ViewerInboxItem,
  type ViewerSnapshotReply,
  type WorkResultRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import { createHubClient } from "../../packages/protocol/src/hub-client.ts";
import { publicationRefusals } from "../../packages/protocol/src/publication-preview.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import { assignment, branch } from "../design/hub-storage-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  request as defaultJoinRequest,
  scope,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  asAlice,
  ask,
  bearer,
  browser,
  frame,
  HOUR,
  terms,
} from "./hub-viewer-requests.ts";
import {
  ISSUE,
  keepIssue,
  MINUTE,
  openWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

type Snapshot = ViewerSnapshotReply["payload"];

const askSnapshot = (hub: TestHub, headers: Record<string, string> = asAlice) =>
  ask(
    hub,
    "feed",
    "/feed/snapshot",
    headers,
    frame("viewer.snapshot", { views: ["work", "merge", "inbox"] }),
  );

async function snapshot(
  hub: TestHub,
  headers: Record<string, string> = asAlice,
): Promise<Snapshot> {
  const answer = await askSnapshot(hub, headers);
  expect(answer.status).toBe(200);
  return answer.payload as unknown as Snapshot;
}

async function enrollHost(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
) {
  const host = openHost(scratch, hub);
  const { hostId } = await host.join({
    ...defaultJoinRequest,
    scope: { ...scope, repositories: [WIDGETS.repoId] },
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
  return { hostId, boot: enrollment.incarnation, report };
}

async function claimIssue(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
  runner: { readonly hostId: string; readonly boot: string },
  remaining = 1,
) {
  const nowMs = scratch.clock.now();
  const ref = sourceItemOf(ISSUE);
  assert(ref);
  let lastInput: ReturnType<TestHub["hub"]["nextSourceInvalidation"]>;
  for (;;) {
    const next = hub.hub.nextSourceInvalidation(ref.partition);
    if (!next) break;
    await hub.hub.applySourceInvalidation(next);
    await hub.hub.confirmSourceInvalidation(next, nowMs);
    lastInput = next;
  }
  assert(lastInput);
  const current = hub.hub.workItem(ISSUE, [WIDGETS.repositoryId]);
  assert(current);
  const offerId = `offer-${remaining}-${nowMs}`;
  const leaseId = "1".repeat(32);
  expect(
    await hub.hub.recordWorkOffer({
      hostId: runner.hostId,
      boot: runner.boot,
      grantRevision: 1,
      workId: ISSUE,
      offerId,
      target: ISSUE,
      evidenceRevision: current.item.evidenceRevision,
      evaluation: 1,
      remaining,
      expiresAtMs: nowMs + 5 * MINUTE,
      targets: [
        { ...branch, repositoryId: WIDGETS.repositoryId, ref: "refs/heads/t1" },
        { ...assignment, itemId: ISSUE },
      ],
      inputs: [lastInput],
    }),
  ).toMatchObject({ ok: true });
  const claim = await hub.hub.claimWork({
    hostId: runner.hostId,
    boot: runner.boot,
    grantRevision: 1,
    nowMs,
    workId: ISSUE,
    expectedEvidenceRevision: current.item.evidenceRevision,
    evaluationGeneration: 1,
    authorityGeneration: 1,
    id: `claim-${offerId}`,
    offerId,
    leaseId,
    expiresAtMs: nowMs + 10 * MINUTE,
  });
  expect(claim).toMatchObject({ ok: true });
  return { leaseId, evidenceRevision: current.item.evidenceRevision };
}

function readControlRows(hub: TestHub) {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return db
    .query<
      {
        request_id: string;
        action: string;
        actor: string;
        arguments: string;
        disposition: string | null;
      },
      []
    >(
      "SELECT request_id,action,actor,arguments,disposition FROM control_request WHERE p='work' ORDER BY rowid",
    )
    .all();
}

test("unknown refusal text from an older host still stores attempt, shows in Work and Inbox, and only a person can release", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const runner = await enrollHost(hub, scratch);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    title: "Migrate parser config",
  });
  const { leaseId, evidenceRevision } = await claimIssue(
    hub,
    scratch,
    runner,
    1,
  );

  await runner.report({
    idempotencyKey: "refused-unknown",
    workId: ISSUE,
    attempt: 1,
    leaseId,
    resultKind: "terminal",
    outcome: "refused",
    evidenceRevision,
    summary: "An older host refusal string not in publicationRefusals",
    completedAtMs: scratch.clock.now(),
  });

  // Hub stored the attempt on the refused hold, not empty {}.
  const controls = readControlRows(hub);
  expect(controls).toHaveLength(1);
  expect(controls[0]?.request_id).toStartWith("refused:");
  expect(JSON.parse(controls[0]?.arguments ?? "{}")).toEqual({ attempt: 1 });

  // findViewerRequest must not crash with invalid-database on a refused hold.
  const lookup = hub.hub.findViewerRequest(controls[0]?.request_id ?? "");
  expect(lookup).toEqual({ ok: true, value: undefined });

  // Appears in Work with plain refusal reason and hold blocker.
  const snap = await snapshot(hub);
  const row = snap.rows.find((r) => r.workId === ISSUE);
  expect(row).toMatchObject({
    workId: ISSUE,
    state: "waiting",
    blockerKinds: ["hold"],
  });
  expect(row?.reason).toContain("On hold.");
  expect(row?.reason).toContain("refused to publish");
  expect(row?.reason).toContain("No attempts remain.");

  // Appears in Inbox under budget-exhausted with the hold's own request_id as inboxId/occurrenceId.
  const inboxItem = snap.inbox.find(
    (item): item is ViewerInboxItem =>
      item.workId === ISSUE && item.inboxId.startsWith("refused:"),
  );
  expect(inboxItem).toBeDefined();
  expect(inboxItem?.inboxId).toBe(controls[0]?.request_id);
  expect(inboxItem?.occurrenceId).toBe(controls[0]?.request_id);
  expect(inboxItem?.category).toBe("budget-exhausted");
  expect(inboxItem?.summary).toContain("refused");

  const writeHeaders = await browser(hub, asAlice);
  await hub.admin.allowViewer({
    ...terms,
    viewer: "service:bot",
    capabilities: ["work.read", "work.operate"],
  });
  const serviceToken = await hub.admin.issueToken({
    viewer: "service:bot",
    tokenClass: "service-read",
    label: "bot",
    lifetimeMs: HOUR,
  });
  const asService = bearer(serviceToken.token);

  // Retry while held still answers work-stopped.
  const retryHeld = await ask(
    hub,
    "feed",
    "/feed/requests/retry",
    writeHeaders,
    frame("work.retry", {
      workId: ISSUE,
      expectedEvidenceRevision: row?.evidenceRevision ?? 1,
      idempotencyKey: "retry-while-held",
    }),
  );
  expect(retryHeld.status).toBe(409);
  expect(retryHeld.payload).toMatchObject({ code: "work-stopped" });

  // Service token cannot release: release stays a person's act.
  const serviceRelease = await ask(
    hub,
    "feed",
    "/feed/requests/release",
    asService,
    frame("work.release", {
      workId: ISSUE,
      expectedEvidenceRevision: row?.evidenceRevision ?? 1,
      idempotencyKey: "service-release",
      holdId: inboxItem?.inboxId,
    }),
  );
  expect(serviceRelease.status).toBe(403);

  // Person releases the hold.
  const released = await ask(
    hub,
    "feed",
    "/feed/requests/release",
    writeHeaders,
    frame("work.release", {
      workId: ISSUE,
      expectedEvidenceRevision: row?.evidenceRevision ?? 1,
      idempotencyKey: "human-release",
      holdId: inboxItem?.inboxId,
      reason: "Reviewed and releasing",
    }),
  );
  expect(released.status).toBe(200);

  // After release: hold is lifted, refused: Inbox item is gone, exhausted: item appears,
  // and retry now succeeds.
  const afterRelease = await snapshot(hub);
  expect(
    afterRelease.inbox.some((item) => item.inboxId.startsWith("refused:")),
  ).toBe(false);
  const exhausted = afterRelease.inbox.find(
    (item) => item.workId === ISSUE && item.inboxId.startsWith("exhausted:"),
  );
  expect(exhausted).toBeDefined();

  const retryAfter = await ask(
    hub,
    "feed",
    "/feed/requests/retry",
    writeHeaders,
    frame("work.retry", {
      workId: ISSUE,
      expectedEvidenceRevision:
        afterRelease.rows.find((r) => r.workId === ISSUE)?.evidenceRevision ??
        1,
      idempotencyKey: "retry-after-release",
      expectedInboxId: exhausted?.inboxId,
    }),
  );
  expect(retryAfter.status).toBe(200);
});

test("legacy pre-change Hub refusal hold with empty {} arguments is visible in Work and Inbox and releasable without migration", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const runner = await enrollHost(hub, scratch);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    title: `Pre-existing: stuck refusal ${"long ".repeat(45)}`.trim(),
  });
  const { leaseId, evidenceRevision } = await claimIssue(
    hub,
    scratch,
    runner,
    2,
  );

  // Simulate pre-change Hub state: terminal='refused' and control_request with arguments='{}'
  // and remaining=1 (so inboxCandidateWorkIds cannot rely on remaining=0!).
  await runner.report({
    idempotencyKey: "refused-known",
    workId: ISSUE,
    attempt: 1,
    leaseId,
    resultKind: "terminal",
    outcome: "refused",
    evidenceRevision,
    summary: publicationRefusals["base-changed"],
    completedAtMs: scratch.clock.now(),
  });
  // Overwrite arguments to '{}' exactly as the older Hub wrote it.
  {
    using db = new Database(hub.config.databasePath, { readwrite: true });
    db.run(
      "UPDATE control_request SET arguments='{}' WHERE p='work' AND request_id LIKE 'refused:%'",
    );
  }

  const snap = await snapshot(hub);
  const row = snap.rows.find((r) => r.workId === ISSUE);
  expect(row).toMatchObject({
    workId: ISSUE,
    state: "waiting",
    blockerKinds: ["hold"],
  });
  expect(row?.reason).toContain("On hold.");
  expect(row?.reason).toContain("refused to publish");

  const inboxItem = snap.inbox.find(
    (item) => item.workId === ISSUE && item.inboxId.startsWith("refused:"),
  );
  expect(inboxItem).toBeDefined();
  expect(inboxItem?.category).toBe("budget-exhausted");
  // A long title is cut inside its brackets, so the card can read the summary.
  expect(inboxItem?.summary).toHaveLength(256);
  expect(inboxItem?.summary).toEndWith("…)");

  // Person releases the legacy {} hold without any migration.
  const writeHeaders = await browser(hub, asAlice);
  const released = await ask(
    hub,
    "feed",
    "/feed/requests/release",
    writeHeaders,
    frame("work.release", {
      workId: ISSUE,
      expectedEvidenceRevision: row?.evidenceRevision ?? 1,
      idempotencyKey: "release-legacy",
      holdId: inboxItem?.inboxId,
    }),
  );
  expect(released.status).toBe(200);

  const afterRelease = await snapshot(hub);
  expect(
    afterRelease.inbox.some((item) => item.inboxId.startsWith("refused:")),
  ).toBe(false);
  const releasedRow = afterRelease.rows.find((r) => r.workId === ISSUE);
  expect(releasedRow?.blockerKinds ?? []).not.toContain("hold");
});

test("older host refusal without trailing period maps to publicationRefusals and shows to a viewer without fleet access", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const runner = await enrollHost(hub, scratch);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    title: "Hook type fix",
  });
  const { leaseId, evidenceRevision } = await claimIssue(
    hub,
    scratch,
    runner,
    1,
  );

  // Older host sends the literal text without a trailing period.
  await runner.report({
    idempotencyKey: "refused-older-host",
    workId: ISSUE,
    attempt: 1,
    leaseId,
    resultKind: "terminal",
    outcome: "refused",
    evidenceRevision,
    summary: "The protected files changed after the proposal was prepared",
    completedAtMs: scratch.clock.now(),
  });

  const controls = readControlRows(hub);
  expect(JSON.parse(controls[0]?.arguments ?? "{}")).toEqual({
    attempt: 1,
    refusal: "protected-files-changed",
  });

  // Alice has fleetScope: "none" in openWork, so she cannot see the host, yet
  // she still sees the safe catalog refusal reason in Work and Inbox.
  const snap = await snapshot(hub);
  const row = snap.rows.find((r) => r.workId === ISSUE);
  expect(row).not.toHaveProperty("hostId");
  expect(row?.reason).toContain(publicationRefusals["protected-files-changed"]);
  const inboxItem = snap.inbox.find(
    (item) => item.workId === ISSUE && item.inboxId.startsWith("refused:"),
  );
  expect(inboxItem?.summary).toContain(
    publicationRefusals["protected-files-changed"],
  );
});

test("withdrawn-before-handoff unused admission leaves a re-proposed approval in waiting state", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const runner = await enrollHost(hub, scratch);
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    title: "Re-proposed protected change",
  });
  const { leaseId, evidenceRevision } = await claimIssue(
    hub,
    scratch,
    runner,
    1,
  );
  const newApprovalId = "abcdef0123456789abcdef01";
  const nowMs = scratch.clock.now();
  await runner.report({
    idempotencyKey: `proposal:${newApprovalId}:dashboard`,
    workId: ISSUE,
    attempt: 1,
    leaseId,
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision,
    approvalId: newApprovalId,
    patchDigest: `sha256:${"7".repeat(64)}`,
    completedAtMs: nowMs,
  });
  // Record an unused admission burn (confirmed-absent with unusedAdmission: true)
  // from an earlier push withdrawn before handoff.
  {
    using db = new Database(hub.config.databasePath, { readwrite: true });
    db.run(
      `INSERT INTO effect(p,reservation,invocation,work_id,attempt_no,effect_kind,target_body,digest,expires_ms,consumed_ms,status,evidence)
        VALUES ('work','${"a".repeat(32)}','${"b".repeat(32)}',?,1,'git.push','{"publicationDecisionId":"dec-old"}','d',?,?, 'confirmed-absent','{"unusedAdmission":true}')`,
      [ISSUE, nowMs + MINUTE, nowMs],
    );
  }
  const work = hub.hub.workItem(ISSUE, [WIDGETS.repositoryId]);
  expect(work?.attempt?.publication).toMatchObject({
    state: "waiting",
    approvalId: newApprovalId,
  });
});

test("a release of the refused hold leaves a person's hold beside it, and the other way round", async () => {
  for (const first of ["refused", "person"] as const) {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const runner = await enrollHost(hub, scratch);
    await keepIssue(hub, ISSUE, scratch.clock.now(), { title: "Held twice" });
    const { leaseId, evidenceRevision } = await claimIssue(
      hub,
      scratch,
      runner,
    );
    await runner.report({
      idempotencyKey: "refused-beside-hold",
      workId: ISSUE,
      attempt: 1,
      leaseId,
      resultKind: "terminal",
      outcome: "refused",
      evidenceRevision,
      summary: publicationRefusals["base-changed"],
      completedAtMs: scratch.clock.now(),
    });
    const alice = {
      ...(await browser(hub, asAlice)),
      "x-jig-shown-occurrence": "1",
    };
    const post = (verb: "hold" | "release", extra: object) =>
      ask(
        hub,
        "feed",
        `/feed/requests/${verb}`,
        alice,
        frame(`work.${verb}`, {
          workId: ISSUE,
          expectedEvidenceRevision: evidenceRevision,
          ...extra,
        }),
      );
    expect(
      (await post("hold", { idempotencyKey: "hold", reason: "Wait" })).status,
    ).toBe(200);

    const shown = await snapshot(hub, alice);
    const holds = shown.rows.find((row) => row.workId === ISSUE)?.holds ?? [];
    const refused = shown.inbox.find(({ inboxId }) =>
      inboxId.startsWith("refused:"),
    )?.inboxId;
    const persons = holds.find(({ placedBy }) => placedBy === "viewer")?.holdId;
    assert(refused && persons);
    expect(holds.map(({ holdId }) => holdId).sort()).toEqual(
      [refused, persons].sort(),
    );

    // Without a name the Hub guesses neither.
    expect((await post("release", { idempotencyKey: "any" })).status).toBe(409);
    const [lifted, left] =
      first === "refused" ? [refused, persons] : [persons, refused];
    expect(
      (await post("release", { idempotencyKey: "named", holdId: lifted }))
        .status,
    ).toBe(200);

    const after = await snapshot(hub, alice);
    const row = after.rows.find(({ workId }) => workId === ISSUE);
    expect(row?.holds?.map(({ holdId }) => holdId)).toEqual([left]);
    expect(row?.blockerKinds).toEqual(["hold"]);
    expect(
      after.inbox.some(({ inboxId }) => inboxId.startsWith("refused:")),
    ).toBe(first === "person");
  }
});
