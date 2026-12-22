// Scope: what the Hub lets one repair round do: exactly the push and the
// replies it was offered for, once each, and nothing of another pull request.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  createHarness,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { startDeadline } from "../../packages/hub/src/core/clock.ts";
import {
  createGithubReader,
  createPullLister,
  createSourceRefresher,
} from "../../packages/hub/src/intake/index.ts";
import { governedCall } from "../../packages/hub/src/core/governed-call.ts";
import { governance } from "../../packages/hub/src/program/sources.ts";
import {
  GITHUB_READS,
  repositoryBudgetKey,
  reserveBudgetKey,
} from "../../packages/hub/src/program/github-source-budget.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { hostChoice } from "../../packages/hub/src/program/host-choice.ts";
import { LAPSE_GRACE_MS } from "../../packages/hub/src/storage/lapse.ts";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
  WorkListReply,
  WorkShowReply,
} from "../../packages/protocol/src/contract/entry.ts";
import type { PublishEffect } from "../../packages/dispatcher/src/publisher/effects.ts";
import { openHost, request, scope } from "./hub-enrollment-fixture.ts";
import {
  attemptOnHub,
  claimed,
  launch,
  launched,
  opened,
  PATCH,
  pullRequest,
  push,
  pushed,
  recordProposal,
} from "./hub-effects-fixture.ts";
import {
  OWNER_ID,
  BASE,
  FORGE,
  HEAD,
  REPO_ID,
  REPO_PARTITION,
} from "./hub-intake-fixture.ts";
import {
  list,
  openReads,
  PULL,
  pullData,
  REFRESHED,
  success,
} from "./hub-read-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";

const REPO = "example-owner/sample";
const ISSUE = `issue:${FORGE}:${REPO_ID}:12`;
const ROUND = `pull:${FORGE}:${REPO_ID}:7`;
const digest = `sha256:${"6".repeat(64)}`;
const repositories = [{ repositoryId: String(REPO_ID), repoId: REPO }];

type Author = "member" | "app" | "stranger";
const WRITERS: Readonly<Record<Author, object>> = {
  member: { authorAssociation: "MEMBER", author: { __typename: "User" } },
  app: { authorAssociation: "NONE", author: { __typename: "Bot" } },
  stranger: { authorAssociation: "NONE", author: { __typename: "User" } },
};
/** The comments of each thread: how many of a member's, or who wrote them. */
type Threads = Readonly<Record<string, number | readonly Author[]>>;
const written = (comments: Threads[string]) =>
  typeof comments === "number"
    ? Array.from({ length: comments }, () => "member" as const)
    : comments;

/** A review at the head. */
const review = (threads: Threads, more: Record<string, unknown> = {}) => ({
  mergeable: "MERGEABLE",
  reviewDecision: null,
  witnessComments: list([]),
  latestOpinionatedReviews: list([]),
  reviewThreads: {
    ...list(
      Object.entries(threads).map(([id, comments]) => ({
        id,
        isResolved: false,
        comments: {
          totalCount: written(comments).length,
          nodes: written(comments).map((author) => WRITERS[author]),
        },
      })),
    ),
    totalCount: Object.keys(threads).length,
  },
  headRef: {
    target: { oid: HEAD, statusCheckRollup: { contexts: list([]) } },
  },
  baseRef: { target: { oid: BASE, file: null } },
  ...more,
});

/** How the required check of the head ended. */
const checked = (conclusion: string) => ({
  headRef: {
    target: {
      oid: HEAD,
      statusCheckRollup: {
        contexts: list([
          {
            __typename: "CheckRun",
            databaseId: 12,
            name: "gates",
            isRequired: true,
            startedAt: "2026-12-16T11:00:00Z",
            status: "COMPLETED",
            conclusion,
            checkSuite: { app: { slug: "github-actions" } },
          },
        ]),
      },
    },
  },
});

function openingEffects(repo: string) {
  return [
    [{ ...push, target: { ...push.target, repo } }, pushed],
    [
      { ...pullRequest, target: { ...pullRequest.target, repo } },
      { ...opened, pullRequest: { ...opened.pullRequest, repo } },
    ],
  ] as const;
}

async function pullOnHub(workId = ISSUE, isOpeningKnown = true) {
  const on = await attemptOnHub({
    repositories,
    workId,
    forge: { sourceInstanceId: FORGE, repositoryId: String(REPO_ID) },
  });
  const { hub, scratch, lease, enrollment } = on;
  const store = hub.hub;
  const ledger = on.open();
  for (const [effect, proof] of openingEffects(REPO))
    if (isOpeningKnown || proof === pushed)
      expect(
        await ledger.perform(lease, effect, async () => ({ applied: proof })),
      ).toMatchObject({ state: "applied" });
    else
      expect(
        await ledger.perform(lease, effect, async () => {
          throw new Error("no answer");
        }),
      ).not.toMatchObject({ state: "applied" });
  const host = {
    hostId: enrollment.hostId,
    boot: enrollment.incarnation,
    grantRevision: enrollment.grantRevision,
  };
  type Lease = typeof lease;
  const end = (ended: Lease) =>
    store.releaseLease({
      ...ended,
      hostId: host.hostId,
      authorityGeneration: 1,
      reason: "completed",
      nowMs: scratch.clock.now(),
      id: `release-${ended.leaseId}`,
    });
  expect(await end(lease)).toMatchObject({ ok: true });
  expect(await store.addPartition(REPO_PARTITION)).toMatchObject({ ok: true });
  const reads = await openReads({ storage: store, nowMs: scratch.clock.now });
  const order = () => {
    using db = new Database(hub.config.databasePath, { readonly: true });
    return db
      .query<{ evidence: number; evaluation: number }, [string]>(
        "SELECT evidence_rev AS evidence,evaluation FROM work_order WHERE work_id=?",
      )
      .get(ROUND);
  };
  let offers = 0;
  return {
    ...on,
    ledger,
    end,
    /** Ask the Hub for an effect as a host without a ledger would. */
    reserve(
      { workId, attempt, leaseId, evidenceRevision }: Lease,
      effect: PublishEffect,
    ) {
      const nowMs = scratch.clock.now();
      return store.reserveEffect({
        ...host,
        ...effect,
        workId,
        attempt,
        leaseId,
        authorityGeneration: 1,
        expectedEvidenceRevision: evidenceRevision,
        id: "reserve-again",
        reservationId: randomBytes(16).toString("hex"),
        effectDigest: effectDigest({ ...effect, workId, attempt }),
        evidenceDeadlineAtMs: nowMs + 60_000,
        nowMs,
      });
    },
    /** Let the Hub read the pull request as it is now. */
    async read(
      threads: Threads,
      more?: Record<string, unknown>,
      need?: "pickup",
    ) {
      scratch.advance(1_000);
      reads.answer("JigPullReadiness", () =>
        success({
          repository: {
            databaseId: REPO_ID,
            nameWithOwner: REPO,
            owner: { databaseId: OWNER_ID },
            pullRequest: pullData(review(threads, more)),
          },
        }),
      );
      expect(await reads.refresher.refresh(PULL, undefined, need)).toEqual(
        REFRESHED,
      );
    },
    due: () => store.roundsToOffer(FORGE, String(REPO_ID)),
    /** Offer the next round, and claim it as the dispatcher does. */
    async offer() {
      const offered = await store.offerRound({
        ...host,
        workId: ROUND,
        offerId: `offer-${offers + 1}`,
        lifetimeMs: 60_000,
      });
      if (offered.ok) offers += 1;
      return offered;
    },
    async claim(by: typeof host = host, offerId = `offer-${offers}`) {
      const { evidence, evaluation } = order() ?? {
        evidence: 1,
        evaluation: 1,
      };
      const nowMs = scratch.clock.now();
      const leaseId = randomBytes(16).toString("hex");
      const claim = await store.claimWork({
        hostId: by.hostId,
        boot: by.boot,
        grantRevision: by.grantRevision,
        workId: ROUND,
        offerId,
        expectedEvidenceRevision: evidence,
        evaluationGeneration: evaluation,
        authorityGeneration: 1,
        id: `claim-${offerId}`,
        leaseId,
        nowMs,
        expiresAtMs: nowMs + 600_000,
      });
      return claim.ok
        ? {
            workId: ROUND,
            attempt: claim.value.attempt,
            leaseId,
            grantRevision: host.grantRevision,
            evidenceRevision: evidence,
          }
        : claim.code;
    },
    /** What the host learns when it renews the lease. */
    async renew({ workId, attempt, leaseId }: Lease) {
      const renewed = await store.renewLeases({
        ...host,
        authorityGeneration: 1,
        leases: [{ workId, attempt, leaseId }],
        nowMs: scratch.clock.now(),
      });
      return renewed.ok ? renewed.value[0] : renewed.code;
    },
    async [Symbol.asyncDispose]() {
      ledger[Symbol.dispose]();
      await on[Symbol.asyncDispose]();
    },
  };
}

const reply = (threadId: string, more: object = {}) =>
  ({
    effectKind: "forge.write",
    target: {
      action: "reply-thread",
      repo: REPO,
      prNumber: 7,
      threadId,
      threadRevision: 1,
      bodyDigest: digest,
      bindingAuthorityGeneration: 1,
      ...more,
    },
  }) as Extract<PublishEffect, { effectKind: "forge.write" }>;
const resolve = (threadId: string) =>
  reply(threadId, { action: "resolve-thread" });
const moved = (expectedHeadSha: string | null) =>
  ({
    effectKind: "git.push",
    target: {
      ...push.target,
      repo: REPO,
      expectedHeadSha,
      expectedNewHeadSha: "7".repeat(40),
      patchDigest: PATCH,
    },
  }) as const;

test("Work counts only started repair rounds on a pull request the Hub opened", async () => {
  await using on = await pullOnHub();
  const { hub, scratch, ledger } = on;
  await hub.admin.allowViewer({ ...terms, repositories: [REPO] });
  await on.read({ "thread-1": 1 });
  const atMs = scratch.clock.now();
  expect(
    await hub.hub.recordTrustedRead({
      captured: hub.hub.captureSourceTarget({
        partition: REPO_PARTITION,
        target: '["pull",8]',
      }),
      coverage: "complete",
      sourceUpdatedAtMs: atMs,
      reads: [
        {
          kind: "forge",
          repositoryId: String(REPO_ID),
          observation: {
            sourceInstanceId: FORGE,
            repo: REPO,
            prNumber: 8,
            observedAtMs: atMs,
            headSha: HEAD,
            baseSha: BASE,
            mergeableState: "clean",
            state: "open",
            unresolvedThreadCount: 0,
          },
        },
      ],
    }),
  ).toMatchObject({ ok: true, changed: true });
  const headers = { ...asAlice, "x-jig-work-run-facts": "1" };
  const read = async (path: string, kind: string, payload: object) => {
    const answer = await ask(
      hub,
      "feed",
      `/feed/${path}`,
      headers,
      frame(kind, payload),
    );
    expect(answer.status).toBe(200);
    return answer.payload;
  };
  const snapshot = async () =>
    (await read("snapshot", "viewer.snapshot", {
      views: ["work"],
    })) as unknown as ViewerSnapshotReply["payload"];
  const other = `pull:${FORGE}:${REPO_ID}:8`;
  const first = await snapshot();
  expect(first.rows.find(({ workId }) => workId === ROUND)).toMatchObject({
    repairRounds: 0,
  });
  const external = first.rows.find(({ workId }) => workId === other);
  expect(external).toMatchObject({ workId: other });
  expect(external).not.toHaveProperty("repairRounds");

  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  const claimed = await snapshot();
  expect(claimed.rows.find(({ workId }) => workId === ROUND)).toMatchObject({
    repairRounds: 0,
  });
  let poll: ReturnType<typeof read> | undefined;
  expect(
    await ledger.perform(
      lease,
      { ...launch, target: { ...launch.target, workflow: "review.respond" } },
      async () => {
        const admitted = await snapshot();
        expect(
          admitted.rows.find(({ workId }) => workId === ROUND),
        ).toMatchObject({
          repairRounds: 0,
        });
        poll = read("changes", "viewer.changes", {
          cursor: admitted.cursor,
          waitMs: 2_000,
        });
        return { applied: { ...launched, startedAtMs: scratch.clock.now() } };
      },
    ),
  ).toMatchObject({ state: "running" });
  assert(poll);
  const batch = (await poll) as unknown as ViewerBatchReply["payload"];
  expect(batch.updates.find(({ workId }) => workId === ROUND)).toMatchObject({
    repairRounds: 1,
  });
  const list = (await read(
    "work/list",
    "work.list",
    {},
  )) as unknown as WorkListReply["payload"];
  expect(list.items.find(({ workId }) => workId === ROUND)).toMatchObject({
    repairRounds: 1,
  });
  const detail = (await read("work/show", "work.show", {
    workId: ROUND,
  })) as unknown as WorkShowReply["payload"];
  expect(detail.row).toMatchObject({ repairRounds: 1 });
});

test("a round writes only to what it was offered for, and once", async () => {
  await using on = await pullOnHub();
  await on.read({ "thread-1": 1, "thread-2": 1 });
  expect(on.due()).toEqual([ROUND]);
  expect(await on.offer()).toMatchObject({ ok: true });
  expect(on.due()).toEqual([]);
  expect(await on.offer()).toMatchObject({ code: "already-offered" });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(on.due()).toEqual([]);

  const sent: string[] = [];
  const ask = async (effect: PublishEffect) => {
    const ended = await on.ledger.perform(lease, effect, async () => {
      sent.push("action" in effect.target ? effect.target.action : "push");
      return {
        applied:
          effect.effectKind === "git.push"
            ? { ...pushed, observedCommitSha: effect.target.expectedNewHeadSha }
            : {
                kind: "forge-write-applied",
                forgeRecordId: "PRRC_1",
                observedAtMs: 1,
              },
      };
    });
    return "code" in ended ? ended.code : ended.state;
  };
  // Nothing is said about a result that the Hub has not recorded.
  expect(await ask(reply("thread-1"))).toBe("proposal-mismatch");
  recordProposal(on.hub, lease);
  for (const effect of [
    reply("thread-9"),
    reply("thread-2", { threadRevision: 2 }),
    reply("thread-2", { prNumber: 8 }),
    resolve("thread-1"),
    moved(null),
    moved("8".repeat(40)),
  ])
    expect(await ask(effect)).toBe("effect-forbidden");
  expect(sent).toEqual([]);

  expect(await ask(moved(HEAD))).toBe("applied");
  // The host's own ledger asks for one push only, and the Hub allows no more.
  expect(
    await on.reserve(lease, {
      effectKind: "git.push",
      target: { ...moved(HEAD).target, expectedNewHeadSha: "8".repeat(40) },
    }),
  ).toMatchObject({ ok: false, code: "effect-forbidden" });
  expect(await ask(reply("thread-1"))).toBe("applied");
  expect(await ask(resolve("thread-1"))).toBe("applied");
  expect(await ask(reply("thread-2"))).toBe("applied");
  expect(await ask(reply("thread-1"))).toBe("applied");
  expect(await ask(reply("thread-1", { bodyDigest: PATCH }))).not.toBe(
    "applied",
  );
  expect(sent).toEqual([
    "push",
    "reply-thread",
    "resolve-thread",
    "reply-thread",
  ]);
});

test("a pull request that opened from an issue of another tracker gets rounds too", async () => {
  await using on = await pullOnHub("issue:organization-1:team-1:issue-12");
  await on.read({ "thread-1": 1 });
  expect(on.due()).toEqual([ROUND]);
  expect(await on.offer()).toMatchObject({ ok: true });
  expect(await on.claim()).toMatchObject({ workId: ROUND });
  // Another repository on the same forge has none of it.
  expect(on.hub.hub.roundsToOffer(FORGE, "999")).toEqual([]);
});

test("an offered round ends when what it answers changes", async () => {
  await using on = await pullOnHub();
  await on.read({ "thread-1": 1 });
  expect(await on.offer()).toMatchObject({ ok: true });
  // A read that finds the same leaves it as it is, and a new comment does not.
  await on.read({ "thread-1": 1 });
  expect(on.due()).toEqual([]);
  await on.read({ "thread-1": 2 });
  expect(await on.claim()).toBe("stale-evidence");
  expect(on.due()).toEqual([ROUND]);
  expect(await on.offer()).toMatchObject({ ok: true });
  expect(await on.claim()).toMatchObject({ attempt: 1 });
});

test("a change request with a text of its own asks for a round", async () => {
  await using on = await pullOnHub();
  const requests = (
    commit: string,
    body: string,
    author: Author = "member",
  ) => ({
    latestOpinionatedReviews: list([
      {
        ...WRITERS[author],
        id: "review-1",
        state: "CHANGES_REQUESTED",
        body,
        commit: { oid: commit },
      },
    ]),
  });
  await on.read({}, requests("9".repeat(40), "Do it again."));
  expect(on.due()).toEqual([]);
  await on.read({}, requests(HEAD, ""));
  expect(on.due()).toEqual([]);
  await on.read({}, requests(HEAD, "Do it again.", "stranger"));
  expect(on.due()).toEqual([]);
  await on.read({}, requests(HEAD, "Do it again."));
  expect(on.due()).toEqual([ROUND]);
});

test("a round needs a read after the one that the round before began from", async () => {
  await using on = await pullOnHub();
  await on.read({ "thread-1": 1 });
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(await on.end(lease)).toMatchObject({ ok: true });
  expect(on.due()).toEqual([]);
  await on.read({ "thread-1": 1 });
  expect(on.due()).toEqual([ROUND]);
});

test("a round whose host went away lapses and is offered again, its launch left open", async () => {
  await using on = await pullOnHub();
  const store = on.hub.hub;
  await on.read({ "thread-1": 1 });
  // Before the first round, the host is the one that opened the pull request.
  expect(store.lastHostOf(ROUND)).toBe(on.enrollment.hostId);
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(
    await on.ledger.perform(
      lease,
      { ...launch, target: { ...launch.target, workflow: "review.respond" } },
      async () => {
        throw new Error("the host stopped");
      },
    ),
  ).toMatchObject({ state: "uncertain" });
  on.scratch.advance(600_000 + LAPSE_GRACE_MS);
  expect(await store.lapseAttempts()).toMatchObject({
    ok: true,
    value: [{ workId: ROUND, attempt: 1 }],
  });
  await on.read({ "thread-1": 1 });
  expect(on.due()).toEqual([ROUND]);
  expect(await on.offer()).toMatchObject({ ok: true });
  expect(await on.claim()).toMatchObject({ attempt: 2 });
});

test("a round that its host lets expire goes to another host, and only that one can claim it", async () => {
  await using on = await pullOnHub();
  const { hub, scratch, enrollment } = on;
  const store = hub.hub;
  const second = openHost(scratch, hub, "second");
  await second.join({
    ...request,
    scope: { ...scope, repositories: [REPO] },
    totalSlots: 1,
  });
  await on.read({ "thread-1": 1 });
  for (const { hostId } of store.enrollments()) store.feedAsked(hostId);
  const offered = async () => {
    const choice = hostChoice(store, scratch.clock.now());
    const { host } = choice.pick(REPO, store.lastHostOf(ROUND), ROUND);
    assert(host);
    const offerId = `offer-to-${host.hostId}`;
    expect(
      await store.offerRound({
        ...host,
        workId: ROUND,
        offerId,
        lifetimeMs: choice.lifetime(REPO),
      }),
    ).toMatchObject({ ok: true });
    return { host, offerId };
  };
  const first = await offered();
  expect(first.host.hostId).toBe(enrollment.hostId);
  scratch.advance(60_000);
  const next = await offered();
  expect(next.host.hostId).not.toBe(first.host.hostId);
  const claims = await Promise.all(
    [first, next].map(({ host, offerId }) => on.claim(host, offerId)),
  );
  expect(claims).toEqual([
    expect.any(String),
    expect.objectContaining({ attempt: 1 }),
  ]);
  expect(on.due()).toEqual([]);
});

test("a held pull request gets no round", async () => {
  await using on = await pullOnHub();
  await on.read(
    {},
    { ...checked("FAILURE"), labels: list([{ name: "jig:hold" }]) },
  );
  expect(on.due()).toEqual([]);
  await on.read({}, checked("SUCCESS"));
  expect(on.due()).toEqual([]);
  // A newer state without its labels does not say whether it is held.
  const updatedAt = "2026-12-16T11:30:00Z";
  await on.read({}, { ...checked("FAILURE"), labels: null, updatedAt });
  expect(on.due()).toEqual([]);
  await on.read({}, { ...checked("FAILURE"), updatedAt });
  expect(on.due()).toEqual([ROUND]);
  await on.read({}, { ...checked("FAILURE"), state: "MERGED", updatedAt });
  expect(on.due()).toEqual([]);
});

test("only somebody of the repository or an app of it can start a round", async () => {
  await using on = await pullOnHub();
  await on.read({ "thread-1": ["stranger"] });
  expect(on.due()).toEqual([]);
  await on.read({ "thread-1": ["app"] });
  expect(on.due()).toEqual([ROUND]);
  // What a stranger adds is for nobody, and keeps nobody else's question back.
  await on.read({ "thread-1": ["app", "stranger"] });
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  recordProposal(on.hub, lease);
  expect(
    await on.ledger.perform(lease, reply("thread-1"), async () => ({
      applied: {
        kind: "forge-write-applied",
        forgeRecordId: "PRRC_1",
        observedAtMs: 1,
      },
    })),
  ).toMatchObject({ state: "applied" });
  expect(await on.end(lease)).toMatchObject({ ok: true });
  await on.read({ "thread-1": ["app", "member", "stranger"] });
  expect(on.due()).toEqual([]);
  await on.read({ "thread-1": ["app", "member", "stranger", "member"] });
  expect(on.due()).toEqual([ROUND]);
});

test("a hold or stop of the issue, or a label, reaches the round that runs", async () => {
  await using on = await pullOnHub();
  await on.read({ "thread-1": 1 });
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  recordProposal(on.hub, lease);
  const ask = async () => {
    const asked = await on.reserve(lease, moved(HEAD));
    return asked.ok ? "reserved" : asked.code;
  };
  const updatedAt = "2026-12-16T11:30:00Z";
  const labels = list([{ name: "jig:hold" }]);
  await on.read({ "thread-1": 1 }, { labels, updatedAt });
  expect(await ask()).toBe("stale-evidence");
  expect(await on.renew(lease)).toMatchObject({ stopReason: "hold" });
  await on.read({ "thread-1": 1 }, { updatedAt: "2026-12-16T11:31:00Z" });
  expect(await on.renew(lease)).toMatchObject({ status: "renewed" });
  for (const action of ["hold", "stop"] as const) {
    await on.hub.hub.recordWorkControl({
      requestId: `control-${action}`,
      target: ISSUE,
      action,
      actor: "operator",
      revision: 1,
    });
    expect(await ask()).toBe("stale-evidence");
    expect(await on.renew(lease)).toMatchObject({ stopReason: action });
  }
});

test("a push lets a conflict round outlive its base only while it counts", async () => {
  const conflicting = { mergeable: "CONFLICTING" };
  const later = {
    ...conflicting,
    baseRef: { target: { oid: "9".repeat(40), file: null } },
    updatedAt: "2026-12-16T11:30:00Z",
  };
  const refused = {
    kind: "git-lease-rejected",
    refusedAtMs: 1,
    reason: "stale info",
  } as const;
  const applied = { ...pushed, observedCommitSha: "7".repeat(40) };
  for (const [ended, state, renewal] of [
    [{ refused }, "refused", { stopReason: "round-over" }],
    [{ applied }, "applied", { status: "renewed" }],
  ] as const) {
    await using on = await pullOnHub();
    await on.read({}, conflicting);
    expect(await on.offer()).toMatchObject({ ok: true });
    const lease = await on.claim();
    assert(typeof lease === "object", String(lease));
    recordProposal(on.hub, lease);
    expect(
      await on.ledger.perform(lease, moved(HEAD), async () => ended),
    ).toMatchObject({ state });
    await on.read({}, later);
    expect(await on.renew(lease)).toMatchObject(renewal);
  }
});

test("a conflict round stands only on the two commits it was offered for", async () => {
  await using on = await pullOnHub();
  const conflicting = { mergeable: "CONFLICTING" };
  await on.read({}, { ...checked("SUCCESS"), mergeable: "UNKNOWN" });
  expect(await on.offer()).toMatchObject({ code: "stale-evidence" });
  await on.read({ "thread-1": 1 }, conflicting);
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  recordProposal(on.hub, lease);
  // It answers no thread, and moves the branch only from its own head.
  for (const effect of [reply("thread-1"), moved("8".repeat(40))])
    expect(await on.reserve(lease, effect)).toMatchObject({
      code: "effect-forbidden",
    });

  // Another base ends it, and the conflict with that one asks for a new round.
  const later = {
    ...conflicting,
    baseRef: { target: { oid: "9".repeat(40), file: null } },
    updatedAt: "2026-12-16T11:30:00Z",
  };
  await on.read({ "thread-1": 1 }, later);
  expect(await on.reserve(lease, moved(HEAD))).toMatchObject({
    code: "stale-evidence",
  });
  expect(await on.end(lease)).toMatchObject({ ok: true });
  await on.read({ "thread-1": 1 }, later);
  expect(await on.offer()).toMatchObject({ ok: true });

  // A base that no longer conflicts leaves nothing to claim.
  await on.read({}, { ...later, mergeable: "MERGEABLE" });
  expect(await on.claim()).toBe("stale-evidence");
  expect(on.due()).toEqual([]);
});

test("a pull request that the Hub opened, or may have opened, cannot be handed over", async () => {
  const terms = {
    forgeId: FORGE,
    repositoryId: String(REPO_ID),
    number: 7,
    repo: REPO,
    baseBranch: "main",
    defaultBranch: "main",
    actor: "operator",
  };
  await using own = await pullOnHub();
  await own.read({});
  expect(await own.hub.hub.takeOverPull(terms)).toMatchObject({
    value: { refused: "own-pull" },
  });

  // Its answer got lost, so nobody knows which pull request it opened.
  await using lost = await pullOnHub(ISSUE, false);
  const closes = { number: 12, repository: { databaseId: REPO_ID } };
  await lost.read(
    {},
    {
      headRefName: "someone/sample",
      headRepository: { databaseId: REPO_ID },
      closingIssuesReferences: list([closes]),
    },
    "pickup",
  );
  expect(await lost.hub.hub.takeOverPull(terms)).toMatchObject({
    value: { refused: "publication-unsettled" },
  });
});

test("a busy and a quiet repository of one owner can both offer a repair round before the hour ends", async () => {
  const quietId = String(REPO_ID + 1);
  const githubRepositories = [
    {
      owner: "example-owner",
      name: "sample",
      repositoryId: String(REPO_ID),
      ownerId: String(OWNER_ID),
    },
    {
      owner: "example-owner",
      name: "quiet",
      repositoryId: quietId,
      ownerId: String(OWNER_ID),
    },
  ];
  const repoOf = ({ owner, name }: (typeof githubRepositories)[number]) =>
    `${owner}/${name}`;
  const forge = { sourceInstanceId: FORGE, repositoryId: String(REPO_ID) };
  await using world = await attemptOnHub({
    repositories: githubRepositories.map((repository) => ({
      repositoryId: repository.repositoryId,
      repoId: repoOf(repository),
    })),
    workId: ISSUE,
    forge,
  });
  const { hub, scratch, enrollment } = world;
  const store = hub.hub;
  const quietLease = await claimed(
    hub,
    enrollment,
    scratch.clock.now(),
    `issue:${FORGE}:${quietId}:13`,
    undefined,
    { ...forge, repositoryId: quietId },
  );
  recordProposal(hub, quietLease);
  using ledger = world.open();
  const host = {
    hostId: enrollment.hostId,
    boot: enrollment.incarnation,
    grantRevision: enrollment.grantRevision,
  };
  for (const [index, repository] of githubRepositories.entries()) {
    const lease = index === 0 ? world.lease : quietLease;
    const repo = repoOf(repository);
    for (const [effect, proof] of openingEffects(repo))
      expect(
        await ledger.perform(lease, effect, async () => ({ applied: proof })),
      ).toMatchObject({ state: "applied" });
    expect(
      await store.releaseLease({
        ...lease,
        hostId: host.hostId,
        authorityGeneration: 1,
        reason: "completed",
        nowMs: scratch.clock.now(),
        id: `release-${lease.leaseId}`,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await store.addPartition(repoPartition(FORGE, repository.repositoryId)),
    ).toMatchObject({ ok: true });
  }
  scratch.advance(1_000);

  const baseClock = createHarness().clock;
  const clock = { ...baseClock, wallMs: scratch.clock.now };
  const key = `${GITHUB_READS}.${OWNER_ID}`;
  const governed = governance({
    clock,
    config: {
      registries: [],
      checkpointKeys: [],
      github: {
        callsPerHour: 12,
        webhookSecretFiles: [],
        owners: [{ ownerId: String(OWNER_ID), tokenFile: "/token" }],
        repositories: githubRepositories,
      },
    },
  });
  for (let call = 0; call <= 4; call++) {
    const result = await governedCall(governed, {
      key,
      budgetKey: repositoryBudgetKey(key, String(REPO_ID)),
      cost: 1,
      deadline: startDeadline(clock, { allowancesMs: [1_000] }),
      requestId: uniqueRequestId("busy-background"),
      send: async () => ({ kind: "success", value: null }),
    });
    if (call < 4) expect(result.ok).toBe(true);
    else
      expect(result).toMatchObject({
        ok: false,
        failure: { code: "budget-exhausted" },
      });
  }
  const reader = createGithubReader({
    forgeId: FORGE,
    repositories: githubRepositories,
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    governed,
    key,
    budgetFor: (id, priority) =>
      priority ? reserveBudgetKey(key) : repositoryBudgetKey(key, id),
    requestId: () => uniqueRequestId("round-read"),
    tracksReadiness: (repo, number) => store.tracksPullReadiness(repo, number),
    async transport({ variables }) {
      const repository = githubRepositories.find(
        ({ name }) => variables.name === name,
      );
      assert(repository);
      return success({
        repository: {
          databaseId: Number(repository.repositoryId),
          nameWithOwner: repoOf(repository),
          owner: { databaseId: OWNER_ID },
          pullRequest: pullData(review({}, checked("FAILURE"))),
        },
      });
    },
  });
  const refresher = createSourceRefresher({
    storage: store,
    readers: [reader],
    nowMs: clock.wallMs,
  });
  const lister = createPullLister({
    reader,
    refresher,
    targets: (id) => {
      const repository = githubRepositories.find(
        ({ repositoryId }) => repositoryId === id,
      );
      assert(repository);
      return store.pullsToRead(
        repoPartition(FORGE, id),
        repoOf(repository),
        clock.wallMs(),
      );
    },
    onDefect: ({ cause }) => {
      throw new Error(cause);
    },
  });
  const signal = new AbortController().signal;
  expect(await lister.list(String(REPO_ID), signal)).toMatchObject({
    short: true,
  });
  expect(
    await store.recordWebhookDelivery({
      ...PULL,
      authenticatedIdentity: "busy-pull-check",
      bodyDigest: digest,
      receivedAtMs: clock.wallMs(),
    }),
  ).toMatchObject({ ok: true });
  expect(
    await refresher.refreshPending(PULL.partition, { limit: 1 }),
  ).toMatchObject([{ target: PULL.target, result: { kind: "refreshed" } }]);
  expect(await lister.list(quietId, signal)).toMatchObject({ read: 1 });
  for (const { repositoryId } of githubRepositories) {
    const workId = `pull:${FORGE}:${repositoryId}:7`;
    expect(store.roundsToOffer(FORGE, repositoryId)).toEqual([workId]);
    expect(
      await store.offerRound({
        ...host,
        workId,
        offerId: `offer-${repositoryId}`,
        lifetimeMs: 60_000,
      }),
    ).toMatchObject({ ok: true });
  }
});
