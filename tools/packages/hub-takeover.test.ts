// Scope: a pull request that no attempt of the Hub opened, once an owner hands
// it over: when that is refused, and that the Hub then looks after it as it
// does after its own, without a second worker on it or on its issue.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { pullReaderOf } from "../../packages/hub/src/viewer/linked-pulls.ts";
import { createRecoveredViewerWorkStore } from "../../packages/hub/src/adapters/viewer/recovered-work-store.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import {
  createWorkRequests,
  type WorkRequest,
} from "../../packages/hub/src/core/viewer/work-requests.ts";
import { followupState } from "../../packages/hub/src/storage/followup.ts";
import {
  describeMergePull,
  type MergeDecisionScope,
  mergePulls,
} from "../../packages/hub/src/storage/merge-pulls.ts";
import { hostChoice } from "../../packages/hub/src/program/host-choice.ts";
import {
  FORGE,
  HEAD,
  LINEAR_PARTITION,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "./hub-intake-fixture.ts";
import {
  BRANCH,
  ISSUE_WORK,
  ledger,
  mayDo,
  MEMBER,
  MERGE,
  merged,
  openTakeover,
  PULL_WORK,
  REPO,
  show,
  type Shown,
  STRANGER,
} from "./hub-takeover-fixture.ts";
import {
  outage,
  issueAnswer,
  list,
  linearAnswer,
  linearIssue,
  PULL,
  pullAnswer,
  REFRESHED,
  success,
} from "./hub-read-fixture.ts";

const refusal = (code: string) => expect.objectContaining({ code });
const FOLLOWUP = "<!-- jig-dispatch-followup -->\nIt is followed up.";
const CLOSES = {
  closingIssuesReferences: list([
    { number: 12, repository: { databaseId: REPO_ID } },
  ]),
};
type On = Awaited<ReturnType<typeof openTakeover>>;

const takeovers = ({ hub }: On) => {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='pull-takeover' ORDER BY revision",
    )
    .all()
    .map(({ body }) => JSON.parse(body) as { issue: string });
};

test("a pull request that nobody handed over is left alone, and its issue waits for it", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  // A webhook or a scan reads it, and its check is red.
  on.reads.answer("JigPull", () => pullAnswer(CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(on.rounds()).toEqual([]);
  expect(on.followups()).toEqual([]);
  // It says it closes the issue, so a second worker would do the work twice.
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  const reread = async (more: Record<string, unknown>) => {
    on.scratch.advance(1_000);
    on.reads.answer("JigPull", () => pullAnswer({ ...CLOSES, ...more }));
    expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  };
  await reread({ isDraft: true });
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  // Once it is closed without a merge, the issue can start again.
  await reread({ state: "CLOSED" });
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
});

test("an offer made before such a pull request opened is not served or claimed while it is open", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
  // The host has the offer in hand when the Hub reads the pull request.
  const { events } = await on.feed.poll(null, { takenOverPulls: true });
  const offered = events.at(-1);
  assert(offered?.kind === "work.offered");
  const { offerId, evidenceRevision, evaluationGeneration } = offered.payload;
  on.reads.answer("JigPull", () => pullAnswer(CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  const nowMs = on.scratch.clock.now();
  expect(
    await on.store().claimWork({
      ...on.host(),
      offerId,
      workId: ISSUE_WORK,
      expectedEvidenceRevision: evidenceRevision,
      evaluationGeneration,
      authorityGeneration: 1,
      id: "claim-in-hand",
      leaseId: "a".repeat(32),
      nowMs,
      expiresAtMs: nowMs + 600_000,
    }),
  ).toMatchObject({ ok: false, code: "stale-evidence" });
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  // The same offer counts again once the pull request is closed unmerged.
  on.scratch.advance(1_000);
  on.reads.answer("JigPull", () => pullAnswer({ ...CLOSES, state: "CLOSED" }));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(await on.claim(ISSUE_WORK)).toMatchObject({ attempt: 1 });
});

test("a person's retry waits for such a pull request too", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
  const lease = await on.claim(ISSUE_WORK);
  assert(typeof lease === "object", String(lease));
  expect(await on.end(lease, "failed")).toMatchObject({ ok: true });
  const retry = async (requestId: string) => {
    let refused: unknown;
    await on.store().decideViewerWork(requestId, (rows) => {
      refused = rows.record({
        requestId,
        key: requestId,
        principalId: "owner",
        principalKind: "human",
        workId: ISSUE_WORK,
        attempt: null,
        action: "retry",
        requestRevision: 1,
        repoId: REPO,
        arguments: { attempt: 1 },
        reason: null,
        payloadDigest: `sha256:${"0".repeat(64)}`,
        outcome: { ok: true },
      });
      return { keep: refused === undefined, value: true };
    });
    return refused;
  };
  on.reads.answer("JigPull", () => pullAnswer(CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(await retry("retry-while-open")).toMatchObject({ code: "pull-open" });
  on.scratch.advance(1_000);
  on.reads.answer("JigPull", () => pullAnswer({ ...CLOSES, state: "CLOSED" }));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(await retry("retry-once-closed")).toBeUndefined();
});

const viewer = (on: On): ViewerAccess => ({
  instanceId: on.store().fence.instanceId,
  principalId: "owner",
  principalKind: "human",
  audience: "cli",
  grantRevision: 1,
  grantExpiresAtMs: on.scratch.clock.now() + 3_600_000,
  scopeDigest: `sha256:${"a".repeat(64)}`,
  repositories: [REPO],
  capabilities: ["work.read", "work.operate"],
  fleetScope: "none",
  teamIds: [],
  visibleHostIds: [],
});

/** How many times the pull request was read since `before` requests. */
const pullReadsSince = (on: On, before: number) =>
  on.reads.requests
    .slice(before)
    .filter(({ operation }) => operation.startsWith("JigPull")).length;

/** A webhook says the pull request changed; the Hub has not read it since. */
async function changed(on: On) {
  on.scratch.advance(1_000);
  const decision = await on.store().recordWebhookDelivery({
    ...PULL,
    authenticatedIdentity: `delivery-${on.scratch.clock.now()}`,
    bodyDigest: `sha256:${"d".repeat(64)}`,
    receivedAtMs: on.scratch.clock.now(),
  });
  expect(decision.ok).toBe(true);
}

test("a refused dispatch names the pull request in the way", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  on.reads.answer("JigPull", () => pullAnswer(CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  const before = on.reads.requests.length;
  await expect(on.dispatch()).rejects.toMatchObject({
    code: "pull-open",
    message: expect.stringContaining(`${REPO}#7 is open`),
  });
  // Its state is up to date, so it is not read again.
  expect(pullReadsSince(on, before)).toBe(0);
});

test("a pull request that changed since its read is read again before a dispatch is refused", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  on.reads.answer("JigPull", () => pullAnswer(CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  // It was closed unmerged, and only the webhook has told the Hub so far.
  await changed(on);
  show(on.reads, { more: { ...CLOSES, state: "CLOSED" } });
  const before = on.reads.requests.length;
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
  expect(pullReadsSince(on, before)).toBe(1);
});

test("a pull request that changed and cannot be read again keeps the issue from starting, by name", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  on.reads.answer("JigPull", () => pullAnswer({ ...CLOSES, state: "CLOSED" }));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  // Closed, but it may have been reopened since.
  await changed(on);
  on.reads.answer("JigPull", () => outage);
  on.reads.answer("JigPullReadiness", () => outage);
  await expect(on.dispatch()).rejects.toMatchObject({
    code: "pull-open",
    message: expect.stringContaining(
      `${REPO}#7 changed and could not be read again`,
    ),
  });
});

test("a person's retry reads a changed pull request again, and names one that is open", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
  const lease = await on.claim(ISSUE_WORK);
  assert(typeof lease === "object", String(lease));
  expect(await on.end(lease, "failed")).toMatchObject({ ok: true });
  const requests = createWorkRequests(
    createRecoveredViewerWorkStore({
      storage: on.store(),
      verifyAccess: () => ({ ok: true, value: undefined }),
      repositoryOf: () => REPO,
      pullReader: pullReaderOf(on.source),
    }),
  );
  const evidence = async () => {
    const seen = await on.store().decideViewerWork("evidence", (rows) => ({
      keep: false,
      value: rows.workState(ISSUE_WORK)?.evidenceRevision,
    }));
    assert(seen.ok && seen.value !== undefined);
    return seen.value;
  };
  const retry = async (idempotencyKey: string) =>
    requests.record(
      viewer(on),
      {
        kind: "work.retry",
        payload: {
          workId: ISSUE_WORK,
          attempt: 1,
          expectedEvidenceRevision: await evidence(),
          idempotencyKey,
        },
      } as WorkRequest,
      AbortSignal.timeout(10_000),
    );
  on.reads.answer("JigPull", () => pullAnswer(CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(await retry("retry-while-open")).toMatchObject({
    ok: false,
    reason: expect.stringContaining(`${REPO}#7 is open`),
  });
  // It was closed unmerged; the retry reads it before it answers.
  await changed(on);
  show(on.reads, { more: { ...CLOSES, state: "CLOSED" } });
  const before = on.reads.requests.length;
  expect(await retry("retry-after-change")).toMatchObject({ ok: true });
  expect(pullReadsSince(on, before)).toBe(1);
});

test("a pull request that closes another issue leaves this one free", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  on.reads.answer("JigPull", () =>
    pullAnswer({
      closingIssuesReferences: list([
        { number: 13, repository: { databaseId: REPO_ID } },
      ]),
    }),
  );
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
});

test("a pull request that was handed over gets rounds, and one follow-up", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  show(on.reads, { check: "FAILURE", more: CLOSES });
  expect(await on.takeOver()).toEqual({
    workId: PULL_WORK,
    issue: ISSUE_WORK,
    branch: BRANCH,
    recorded: true,
  });
  // The read of the takeover is enough for the first round.
  expect(on.rounds()).toEqual([PULL_WORK]);
  expect(await on.offer("offerRound")).toMatchObject({ ok: true });
  const { events } = await on.feed.poll(null, { takenOverPulls: true });
  expect(events.at(-1)).toMatchObject({
    payload: {
      workId: PULL_WORK,
      repo: REPO,
      actionKind: "ci.repair",
      target: {
        targetKind: "pr-branch",
        branch: BRANCH,
        headSha: HEAD,
        baseBranch: "main",
        takenOver: true,
      },
    },
  });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(on.rounds()).toEqual([]);
  expect(await on.end(lease)).toMatchObject({ ok: true });

  // A healthy one waits for a person to merge it.
  await on.read({ more: CLOSES });
  expect(on.rounds()).toEqual([]);
  await on.read({ more: { ...CLOSES, ...merged } });
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
  const followup = await on.feed.poll(null, { takenOverPulls: true });
  expect(followup.events.at(-1)).toMatchObject({
    payload: {
      target: {
        targetKind: "followup",
        mergeSha: MERGE,
        issueWorkId: ISSUE_WORK,
        takenOver: true,
      },
    },
  });
  const last = await on.claim();
  assert(typeof last === "object", String(last));
  // A follow-up that ended without a result is made again, a done one is not.
  expect(await on.end(last, "stopped")).toMatchObject({ ok: true });
  expect(on.followups()).toEqual([PULL_WORK]);
  await on.offer("offerFollowup");
  const again = await on.claim();
  assert(typeof again === "object", String(again));
  expect(await on.complete(again)).toMatchObject({ ok: true });
  expect(on.followups()).toEqual([]);
  // The issue stayed open, so a person may start the rest of it.
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
});

test("what another read finds wrong is refused by name, and nothing is recorded", async () => {
  await using on = await openTakeover();
  const cases: readonly (readonly [string, Shown])[] = [
    ["closed", { more: { state: "CLOSED" } }],
    ["closed", { more: merged }],
    ["fork", { more: { headRepository: { databaseId: 999 } } }],
    ["fork", { more: { headRepository: null } }],
    ["base-branch", { more: { headRefName: "main" } }],
    ["other-base", { more: { baseRefName: "feat/below" } }],
    ["earlier-line-driven", { comments: ["Hello.", ledger(on.at(-60))] }],
    ["earlier-line-driven", { comments: [ledger("soon")] }],
    ["earlier-line-asked", { labels: ["jig:drive"] }],
    ["earlier-line-asked", { labels: ["jig:rearm"] }],
    ["earlier-line-asked", { labels: ["JIG:DRIVE"] }],
    ["earlier-line-asked", { labels: ["Jig:Rearm"] }],
    ["earlier-line-unread", { comments: Array(2_001).fill("Hello.") }],
  ];
  for (const [code, shown] of cases) {
    show(on.reads, shown);
    await expect(on.takeOver()).rejects.toEqual(refusal(code));
    expect(takeovers(on)).toEqual([]);
  }
  expect(on.rounds()).toEqual([]);

  // The marker of a drive counts on whatever page it is.
  show(on.reads, {
    comments: [...Array(250).fill("Hello."), ledger(on.at(-60))],
  });
  await expect(on.takeOver()).rejects.toEqual(refusal("earlier-line-driven"));
  // A drive that stopped, one that went silent and a quotation of one do not.
  show(on.reads, {
    comments: [
      ledger(on.at(-60), { state: "stopped" }),
      ledger(on.at(-541)),
      `> ${ledger(on.at(-60))}`,
    ],
  });
  expect(await on.takeOver()).toMatchObject({ recorded: true });
});

test("the same call again changes nothing, and another issue corrects it", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  const [first, second] = await Promise.all([on.takeOver(), on.takeOver()]);
  expect([first.recorded, second.recorded].sort()).toEqual([false, true]);
  // Without an issue the pull request stands for itself.
  expect(first.issue).toBe(`issue:${FORGE}:${REPO_ID}:7`);
  await expect(on.takeOver({ issue: "99" })).rejects.toEqual(
    refusal("issue-unknown"),
  );
  expect(await on.takeOver({ issue: "12" })).toMatchObject({
    issue: ISSUE_WORK,
    recorded: true,
  });
  // The correction holds without being named again.
  expect(await on.takeOver()).toMatchObject({
    issue: ISSUE_WORK,
    recorded: false,
  });
  expect(takeovers(on)).toHaveLength(2);
});

test("an issue that the Hub has not read yet is the one behind it, and a cut list is none", async () => {
  await using on = await openTakeover();
  const cut = {
    closingIssuesReferences: {
      nodes: [{ number: 12, repository: { databaseId: REPO_ID } }],
      pageInfo: { hasNextPage: true, endCursor: "more" },
    },
  };
  show(on.reads, { more: cut });
  await expect(on.takeOver()).rejects.toEqual(refusal("issues-unread"));
  // Work on an issue that the list leaves out may run, whichever one is named.
  await on.seedIssue();
  await expect(on.takeOver({ issue: "12" })).rejects.toEqual(
    refusal("issues-unread"),
  );
  expect(takeovers(on)).toEqual([]);
  show(on.reads, { more: CLOSES });
  expect(await on.takeOver()).toMatchObject({ issue: ISSUE_WORK });
  // What is recorded already needs no list.
  show(on.reads, { more: cut });
  expect(await on.takeOver({ issue: "12" })).toMatchObject({ recorded: false });
});

test("labels that were not all read keep the Hub from taking over", async () => {
  await using on = await openTakeover();
  show(on.reads, { labels: ["jig:drive"] });
  await expect(on.takeOver()).rejects.toEqual(refusal("earlier-line-asked"));
  on.scratch.advance(1_000);
  show(on.reads, {
    more: {
      labels: {
        nodes: [{ name: "docs" }],
        pageInfo: { hasNextPage: true, endCursor: "more" },
      },
    },
  });
  await expect(on.takeOver()).rejects.toEqual(refusal("stale-evidence"));
  expect(takeovers(on)).toEqual([]);
});

test("comments of another repository that took over the name do not count", async () => {
  await using on = await openTakeover();
  show(on.reads, { comments: Array(101).fill("Hello.") });
  on.reads.answer("JigPullComments", () =>
    success({
      repository: {
        databaseId: REPO_ID + 1,
        pullRequest: { number: 7, comments: list([]) },
      },
    }),
  );
  await expect(on.takeOver()).rejects.toEqual(refusal("source-unread"));
  expect(takeovers(on)).toEqual([]);
});

test("a tracker's key in the title or the branch names the issue behind it", async () => {
  await using on = await openTakeover({
    teamRepositories: new Map([[TEAM, String(REPO_ID)]]),
  });
  await on.seedIssue();
  await on.store().addPartition(LINEAR_PARTITION);
  on.reads.answer("JigLinearIssue", () => linearAnswer(linearIssue()));
  await on.reads.refresher.refresh({
    partition: LINEAR_PARTITION,
    target: `["${TEAM}","issue-42"]`,
  });
  const issue = `issue:${WORKSPACE}:${TEAM}:issue-42`;
  // Two that it could be are for a person to choose from.
  show(on.reads, { more: { ...CLOSES, title: "Do it (ENG-42)" } });
  await expect(on.takeOver()).rejects.toEqual(refusal("several-issues"));
  show(on.reads, {
    check: "FAILURE",
    more: { headRefName: "someone/eng-42-sample" },
  });
  expect(await on.takeOver()).toMatchObject({ issue });
  // Holding the issue holds the repair of the pull request.
  expect(on.rounds()).toEqual([PULL_WORK]);
  await on.store().recordWorkControl({
    requestId: "control-hold",
    target: issue,
    action: "hold",
    actor: "operator",
    revision: 1,
  });
  expect(on.rounds()).toEqual([]);
});

test("the issue behind it is not started again while it is open", async () => {
  await using on = await openTakeover();
  const label = "pickup";
  on.reads.answer("JigIssue", () =>
    issueAnswer({ labels: list([{ name: label }]) }),
  );
  await on.seedIssue();
  const marked = () =>
    on.hub.hub
      .pickupWork({
        partition: `tracker:${FORGE}`,
        repositoryIds: [String(REPO_ID)],
        label,
        workIdOf: () => ISSUE_WORK,
      })
      .issues.map(({ workId }) => workId);
  expect(marked()).toEqual([ISSUE_WORK]);
  // One that a host was offered before cannot be claimed any more.
  await on.dispatch();
  show(on.reads, { more: CLOSES });
  await on.takeOver();
  expect(marked()).toEqual([]);
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  await expect(on.dispatch()).rejects.toEqual(refusal("already-published"));
  // Closed without a merge, it is given up, and the issue is free again.
  await on.read({ more: { ...CLOSES, state: "CLOSED" } });
  expect(marked()).toEqual([ISSUE_WORK]);
  expect(await on.claim(ISSUE_WORK)).toMatchObject({ workId: ISSUE_WORK });
});

test("an issue that it closes is not started when a person names another one", async () => {
  await using on = await openTakeover();
  on.reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({ number: Number(variables.number) }),
  );
  await on.seedIssue();
  await on.seedIssue(`["${REPO_ID}","13"]`);
  const closes = (...numbers: number[]) => ({
    closingIssuesReferences: list(
      numbers.map((number) => ({
        number,
        repository: { databaseId: REPO_ID },
      })),
    ),
  });
  // Whether 13 is wrong or one of two, 12 has its pull request.
  for (const more of [closes(12), closes(12, 13)]) {
    show(on.reads, { more });
    await on.takeOver({ issue: "13" });
    await expect(on.dispatch()).rejects.toEqual(refusal("already-published"));
  }
  await on.read({ more: { ...closes(12), state: "CLOSED" } });
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
});

test("a host that works on an issue it closes keeps the Hub from taking it over for another", async () => {
  await using on = await openTakeover();
  on.reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({ number: Number(variables.number) }),
  );
  await on.seedIssue();
  await on.seedIssue(`["${REPO_ID}","13"]`);
  await on.dispatch();
  expect(await on.claim(ISSUE_WORK)).toMatchObject({ workId: ISSUE_WORK });
  show(on.reads, { more: CLOSES });
  await expect(on.takeOver({ issue: "13" })).rejects.toEqual(
    refusal("already-claimed"),
  );
  expect(takeovers(on)).toEqual([]);
});

test("a host that works on the issue keeps the Hub from taking over", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  await on.dispatch();
  const lease = await on.claim(ISSUE_WORK);
  assert(typeof lease === "object", String(lease));
  show(on.reads, { more: CLOSES });
  await expect(on.takeOver()).rejects.toEqual(refusal("already-claimed"));
  expect(takeovers(on)).toEqual([]);
});

test("a hold of the issue or of the pull request keeps its rounds", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  // A held one can be handed over, and waits.
  show(on.reads, { check: "FAILURE", labels: ["jig:hold"], more: CLOSES });
  await on.takeOver();
  expect(on.rounds()).toEqual([]);
  await on.read({ check: "FAILURE", more: CLOSES });
  expect(on.rounds()).toEqual([PULL_WORK]);
});

test("a held pull request handed over by a person stays held even when its recorded verdict is not current", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  show(on.reads, { check: "FAILURE", labels: ["jig:hold"], more: CLOSES });
  await on.takeOver();
  expect(on.rounds()).toEqual([]);
  expect(await on.offer("offerRound")).toMatchObject({
    ok: false,
    code: "stale-evidence",
  });

  on.scratch.advance(1_000);
  expect(
    await on.store().recordWebhookDelivery({
      partition: PULL.partition,
      target: PULL.target,
      authenticatedIdentity: "webhook-retire-takeover",
      bodyDigest: `sha256:${"d".repeat(64)}`,
      receivedAtMs: on.scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });
  expect(on.rounds()).toEqual([]);
  expect(await on.offer("offerRound")).toMatchObject({
    ok: false,
    code: "stale-evidence",
  });

  await on.read({ check: "FAILURE", more: CLOSES });
  expect(on.rounds()).toEqual([PULL_WORK]);
  expect(await on.offer("offerRound")).toMatchObject({ ok: true });
});

test("the earlier line that comes back stops the next round and pauses a running one", async () => {
  await using on = await openTakeover();
  show(on.reads, { check: "FAILURE" });
  await on.takeOver();
  await on.read({ check: "FAILURE", comments: [ledger(on.at())] });
  expect(on.rounds()).toEqual([]);
  expect(await on.offer("offerRound")).toMatchObject({
    code: "stale-evidence",
  });
  await on.read({ check: "FAILURE" });
  expect(await on.offer("offerRound")).toMatchObject({ ok: true });
  // An offer that nobody took yet falls with it.
  await on.read({ check: "FAILURE", labels: ["jig:drive"] });
  expect(await on.claim()).toBe("not offered");
  await on.read({ check: "FAILURE" });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(await on.renew(lease)).toMatchObject({ status: "renewed" });
  await on.read({ check: "FAILURE", comments: [ledger(on.at())] });
  expect(await on.renew(lease)).toMatchObject({
    status: "work-stopped",
    stopReason: "hold",
  });
  // The driver died, and its window ends by the clock alone.
  for (const left of [241_000, 240_000]) {
    on.scratch.advance(left);
    expect(await on.renew(lease)).toMatchObject({ status: "work-stopped" });
  }
  on.scratch.advance(61_000);
  expect(await on.renew(lease)).toMatchObject({ status: "renewed" });
});

test("a bot that rebases its branch ends the round, and the next read decides anew", async () => {
  await using on = await openTakeover();
  show(on.reads, { check: "FAILURE" });
  await on.takeOver();
  await on.offer("offerRound");
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  await on.read({ check: "FAILURE", head: "9".repeat(40) });
  expect(await on.renew(lease)).toMatchObject({
    status: "work-stopped",
    stopReason: "round-over",
  });
  expect(await on.end(lease, "stopped")).toMatchObject({ ok: true });
  await on.read({ check: "FAILURE", head: "9".repeat(40) });
  expect(on.rounds()).toEqual([PULL_WORK]);
  await on.read({ head: "9".repeat(40) });
  expect(on.rounds()).toEqual([]);
});

test("a follow-up that the earlier line took is not made again", async () => {
  for (const [comments, due] of [
    [[FOLLOWUP], []],
    [[...Array(150).fill("Hello."), FOLLOWUP], []],
    [Array(2_001).fill("Hello."), []],
    [["Say <!-- jig-dispatch-followup -->."], [PULL_WORK]],
  ] as const) {
    await using on = await openTakeover();
    await on.takeOver();
    await on.read({ comments, more: merged });
    expect(on.followups()).toEqual([...due]);
  }
});

test("somebody who cannot write there does not settle a follow-up by a comment", async () => {
  await using on = await openTakeover();
  await on.takeOver();
  const stranger = { body: FOLLOWUP, by: "CONTRIBUTOR" };
  await on.read({ comments: [stranger], more: merged });
  expect(on.followups()).toEqual([]);
  const state = () => {
    using db = new Database(on.hub.config.databasePath, { readonly: true });
    return followupState(drizzle(db), PULL_WORK, on.scratch.clock.now())?.kind;
  };
  expect(state()).toBe("person");
  // One of somebody who can does, and without the stranger's it is owed.
  await on.read({ comments: [stranger, FOLLOWUP], more: merged });
  expect(state()).toBe("done");
  await on.read({ comments: ["Thanks."], more: merged });
  expect(state()).toBe("due");
});

/** The follow-up of the taken-over pull request, as the Hub stores it. */
const followupOf = (on: Awaited<ReturnType<typeof openTakeover>>) => {
  using db = new Database(on.hub.config.databasePath, { readonly: true });
  return followupState(drizzle(db), PULL_WORK, on.scratch.clock.now())?.kind;
};
const permissionsAsked = ({
  reads,
}: Awaited<ReturnType<typeof openTakeover>>) =>
  reads.requests.flatMap(({ operation, variables }) =>
    operation === "JigReviewPermission" ? [variables] : [],
  );

test.each([
  // A private member, as an app without members: read may see one.
  ["CONTRIBUTOR", "write", "done"],
  ["NONE", "maintain", "done"],
  ["NONE", "admin", "done"],
  ["MEMBER", "read", "person"],
  ["OWNER", "none", "person"],
  ["COLLABORATOR", "triage", "person"],
])(
  "a marked comment counts by the permission, not the association (%s, %s)",
  async (by, permission, state) => {
    await using on = await openTakeover();
    await on.takeOver();
    await on.read({
      comments: [{ body: FOLLOWUP, by, author: MEMBER }],
      permission: (login) => mayDo(permission, login, MEMBER.databaseId),
      more: merged,
    });
    expect(followupOf(on)).toBe(state as "done");
    expect(on.followups()).toEqual([]);
    expect(permissionsAsked(on)).toEqual([
      { repositoryId: String(REPO_ID), login: MEMBER.login },
    ]);
  },
);

const refusedAs = (code: "access-missing" | "cancelled" | "quota-wait") =>
  ({ kind: "refused", code }) as unknown as ReturnType<typeof success>;
test.each([
  ["403 or 404", () => refusedAs("access-missing")],
  ["time-out", () => refusedAs("cancelled")],
  ["budget spent", () => refusedAs("quota-wait")],
  ["an unknown permission", () => mayDo("owner", MEMBER.login, 42)],
  ["no user", () => success({ permission: "admin", user: null })],
  ["another account", () => mayDo("admin", MEMBER.login, 99)],
])(
  "a permission that is not read is asked again later (%s)",
  async (_label, permission) => {
    await using on = await openTakeover();
    await on.takeOver();
    const shown = {
      comments: [{ body: FOLLOWUP, by: "MEMBER", author: MEMBER }],
      more: merged,
    };
    on.scratch.advance(1_000);
    show(on.reads, { ...shown, permission });
    expect(await on.reads.refresher.refresh(PULL)).toMatchObject({
      kind: "unread",
    });
    expect(followupOf(on)).toBeUndefined();
    expect(on.followups()).toEqual([]);
    on.scratch.advance(3_600_000);
    const due = on
      .store()
      .pendingSourceRefreshes(PULL.partition, 10, on.scratch.clock.now());
    expect(due).toContainEqual(expect.objectContaining(PULL));
    await on.read(shown);
    expect(followupOf(on)).toBe("done");
  },
);

test("an outage during the permission question proves nothing", async () => {
  await using on = await openTakeover();
  await on.takeOver();
  on.scratch.advance(1_000);
  show(on.reads, {
    comments: [{ body: FOLLOWUP, by: "OWNER", author: MEMBER }],
    more: merged,
  });
  on.reads.answer("JigReviewPermission", () => outage);
  // It holds every read of the source, like an outage of any other request.
  expect(await on.reads.refresher.refresh(PULL)).toMatchObject({
    kind: "unread",
    reason: "unreachable",
  });
  expect(followupOf(on)).toBeUndefined();
  expect(on.followups()).toEqual([]);
});

test("one reading asks once for each author of a marked comment, after the merge", async () => {
  await using on = await openTakeover();
  await on.takeOver();
  const stranger = { body: FOLLOWUP, by: "MEMBER", author: STRANGER };
  const comments = [
    stranger,
    { body: "Hello.", by: "NONE", author: { ...STRANGER, login: "other" } },
    ...Array(120).fill(FOLLOWUP),
    stranger,
    { body: FOLLOWUP, by: "OWNER", author: null },
  ];
  await on.read({ comments });
  expect(permissionsAsked(on)).toEqual([]);
  await on.read({ comments, more: merged });
  expect(permissionsAsked(on).map(({ login }) => login)).toEqual([
    "stranger",
    "member",
  ]);
  expect(followupOf(on)).toBe("done");
});

test("nobody merges it from the dashboard while the earlier line drives it", async () => {
  await using on = await openTakeover();
  await on.takeOver();
  const waits = () => {
    using db = new Database(on.hub.config.databasePath, { readonly: true });
    const queries = drizzle(db);
    const scope = {
      access: { repositories: [REPO], capabilities: ["work.merge"] },
      repositories: [{ repositoryId: String(REPO_ID), repoId: REPO }],
      computer: true,
      nowMs: on.scratch.clock.now(),
      epoch: 1,
    } as unknown as MergeDecisionScope;
    return [...mergePulls(queries, PULL_WORK, scope)].flatMap(
      (target) => describeMergePull(queries, target, scope, true).waitsFor,
    );
  };
  await on.read({});
  expect(waits()).not.toContain("jig-working");
  await on.read({ comments: [ledger(on.at())] });
  expect(waits()).toContain("jig-working");
});

test("only a host that says it carries such work on is offered it", async () => {
  await using on = await openTakeover();
  show(on.reads, { check: "FAILURE" });
  const pick = () =>
    hostChoice(on.store(), on.scratch.clock.now()).pick(
      REPO,
      undefined,
      PULL_WORK,
      true,
    );
  expect(pick()).toMatchObject({ host: on.host() });
  await on.takeOver();
  expect(await on.offer("offerRound")).toMatchObject({ ok: true });
  expect(
    (await on.feed.poll(null, { takenOverPulls: true })).events,
  ).toHaveLength(1);
  // An older host can still take ordinary work while the takeover waits.
  on.reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({ number: variables.number }),
  );
  const later = await on.dispatch({ repo: REPO, number: "13" });
  const older = await on.feed.poll(null);
  expect(older.events).toMatchObject([{ payload: { offerId: later.offerId } }]);
  expect(pick()).toEqual({ why: "hosts-outdated" });
  expect(await on.takeOver()).toMatchObject({
    recorded: false,
    waitsFor: "every host that serves this repository needs an update",
  });
  const resumed = await on.feed.poll(older.cursor, { takenOverPulls: true });
  expect(resumed.events).toMatchObject([{ payload: { workId: PULL_WORK } }]);
  expect(
    (await on.feed.poll(resumed.cursor, { takenOverPulls: true })).events,
  ).toEqual([]);
});

test("repeating a takeover keeps its acknowledgement while repair has no seat", async () => {
  await using on = await openTakeover();
  const first = await on.takeOver();
  expect(first).toMatchObject({ recorded: true });
  const nowMs = on.scratch.clock.now();
  expect(
    await on.store().recordHostStatus(
      { ...on.host(), nowMs },
      {
        kind: "host.status",
        v: 1,
        id: "busy-repair",
        payload: {
          hostSampleSeq: 1,
          sampledAtMs: nowMs,
          availableSlots: 1,
          activeAttempts: 0,
          degraded: false,
          usableSlots: 1,
          stageSlots: { pickup: 1, repair: 0, review: 1, followup: 1 },
        },
      },
    ),
  ).toMatchObject({ ok: true });
  expect(await on.takeOver()).toEqual({
    workId: PULL_WORK,
    issue: first.issue,
    branch: BRANCH,
    recorded: false,
  });
});

test("a Hub that dies on either side of the record knows it once or not at all", async () => {
  type Append = HostedRecoveryLog["append"];
  let bend: ((append: Append) => Append) | undefined;
  const wrapLog = (log: HostedRecoveryLog): HostedRecoveryLog => ({
    ...log,
    append: (request) => (bend ? bend(log.append) : log.append)(request),
  });
  await using on = await openTakeover({ wrapLog });
  await on.seedIssue();
  show(on.reads, { check: "FAILURE", more: CLOSES });
  // The takeover is the one decision that writes such a record.
  const isTakeover = (request: Parameters<Append>[0]) =>
    new TextDecoder().decode(request.payload).includes("pull-takeover");
  let deaths = 0;
  for (const recorded of [false, true]) {
    bend = (append) => async (request) => {
      if (!isTakeover(request)) return await append(request);
      deaths += 1;
      if (recorded) await append(request);
      throw new Error("the process is gone");
    };
    const ended = await on.takeOver().catch((error: unknown) => error);
    expect(ended).toEqual(refusal("recovery-paused"));
    bend = undefined;
    await on.hub.restart();
    expect(takeovers(on)).toHaveLength(recorded ? 1 : 0);
    expect(on.store().isTakenOver(PULL_WORK)).toBe(recorded);
    expect(on.rounds()).toEqual(recorded ? [PULL_WORK] : []);
  }
  expect(deaths).toBe(2);
});

test("the list shows of a pull request and its issue what each shows alone", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  show(on.reads, { more: CLOSES });
  await on.takeOver();
  await on.store().recordWorkControl({
    requestId: "control-hold",
    target: ISSUE_WORK,
    action: "hold",
    actor: "operator",
    revision: 1,
  });
  const within = [String(REPO_ID)];
  const alone = (id: string) => on.hub.hub.workItem(id, within);
  const listed = (id: string) =>
    on.hub.hub
      .openWorkItems(within, 100, 0)
      .items.find(({ workId }) => workId === id);
  expect(listed(PULL_WORK)?.controls).toEqual(["hold"]);
  expect(listed(PULL_WORK)).toEqual(alone(PULL_WORK));
  await on.read({ more: { ...CLOSES, ...merged } });
  expect(listed(ISSUE_WORK)?.settled?.settlement.outcome).toBe("merged");
  expect(listed(ISSUE_WORK)).toEqual(alone(ISSUE_WORK));
});
