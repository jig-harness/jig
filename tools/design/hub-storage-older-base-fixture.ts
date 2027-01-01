// Scope: shared GitHub readiness and Hub storage fixture for older-base repair
// round tests (SQLite and PostgreSQL 18).
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { expect } from "bun:test";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import { pullFacts } from "../../packages/hub/src/intake/github-facts.ts";
import {
  againstBaseTip,
  readReadiness,
  reviewPoints,
} from "../../packages/hub/src/intake/github-readiness.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { accepted, grant, ownerEnrollment } from "./hub-storage-fixture.ts";
import { pull, readCommit, sha } from "./hub-storage-read-fixture.ts";
import {
  type Fixture,
  offerToRunner,
  open,
  runner,
} from "./hub-storage-recovery-fixture.ts";

export const MINUTE = 60_000;
export const WORK = "pull:forge:repository:7";
export const REPO = "owner/repository";
export const HEAD = sha("a");
export const OTHER_HEAD = sha("f");
export const BASE_0 = sha("b");
export const BASE_1 = sha("c");
export const baseSha = (index: number) =>
  `${index.toString(16).padStart(2, "0")}${"0".repeat(38)}`;

export const CHECK_POLICY = "ci:\n  required_checks: [gates]\n";
export const REVIEWER_POLICY = [
  "ci:",
  "  required_checks: [gates]",
  "review:",
  "  reviewer_app: reviewer",
  "  reviewer_check_pattern: '^AI review$'",
].join("\n");

export const policyBlob = (text: string | null) =>
  text === null
    ? null
    : {
        __typename: "Blob",
        oid: sha("9"),
        text,
        isTruncated: false,
      };

export const checkNode = (
  conclusion: "SUCCESS" | "FAILURE" | "PENDING",
  name = "gates",
  app = "github-actions",
  databaseId = 12,
) => ({
  __typename: "CheckRun",
  databaseId,
  name,
  isRequired: name === "gates",
  startedAt: "2026-12-27T08:00:00Z",
  completedAt: conclusion === "PENDING" ? null : "2026-12-27T08:01:00Z",
  status: conclusion === "PENDING" ? "IN_PROGRESS" : "COMPLETED",
  conclusion: conclusion === "PENDING" ? null : conclusion,
  checkSuite: { app: { slug: app } },
});

export const openThread = (id = "thread-1", comments = 1) => ({
  id,
  isResolved: false,
  comments: {
    totalCount: comments,
    nodes: Array.from({ length: comments }, () => ({
      authorAssociation: "MEMBER",
      author: { __typename: "User", databaseId: 2, login: "alice" },
    })),
  },
});

export interface RawPullOptions {
  readonly state?: "OPEN" | "CLOSED" | "MERGED";
  readonly head?: string | null;
  readonly headTip?: string | null;
  readonly baseTip?: string | null;
  readonly baseName?: string;
  readonly comparedBase?: string | null;
  readonly comparedHead?: string | null;
  readonly includePotentialMerge?: boolean;
  readonly potentialParents?: readonly unknown[];
  readonly mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | null;
  readonly mergeStateStatus?: string | null;
  readonly isDraft?: boolean;
  readonly labels?: readonly string[];
  readonly checks?: readonly unknown[];
  readonly threads?: readonly ReturnType<typeof openThread>[];
  readonly witness?: boolean;
  readonly approved?: boolean;
}

export function rawPull(options: RawPullOptions = {}) {
  const {
    state = "OPEN",
    head = HEAD,
    headTip = head,
    baseTip = BASE_1,
    baseName = "main",
    comparedBase = BASE_0,
    comparedHead = head,
    includePotentialMerge = true,
    potentialParents,
    mergeable = "MERGEABLE",
    mergeStateStatus = mergeable === "MERGEABLE" ? "CLEAN" : "UNKNOWN",
    isDraft = false,
    labels = [],
    checks = [checkNode("SUCCESS")],
    threads = [],
    witness = false,
    approved = false,
  } = options;
  const parents =
    potentialParents ??
    (comparedBase && comparedHead
      ? [{ oid: comparedBase }, { oid: comparedHead }]
      : []);
  return {
    number: 7,
    title: "Repair on older base",
    url: "https://github.com/owner/repository/pull/7",
    state,
    isDraft,
    updatedAt: "2026-12-27T08:05:00Z",
    headRefOid: head,
    headRefName: "change",
    headRepository: { databaseId: "repository" },
    baseRefOid: comparedBase,
    baseRefName: baseName,
    baseRef: baseTip === null ? null : { target: { oid: baseTip } },
    ...(includePotentialMerge
      ? { potentialMergeCommit: { parents: { nodes: parents } } }
      : { potentialMergeCommit: null }),
    mergeable,
    mergeStateStatus,
    reviewDecision: approved ? "APPROVED" : null,
    author: { __typename: "User", databaseId: 1, login: "owner" },
    comments: { totalCount: witness ? 1 : 0 },
    witnessComments: {
      nodes: witness
        ? [
            {
              body: `<!-- ai-code-review -->\n<!-- ai-reviewed-sha: ${head} -->`,
              createdAt: "2026-12-27T08:01:00Z",
              updatedAt: "2026-12-27T08:01:00Z",
              author: { __typename: "Bot", login: "reviewer" },
            },
          ]
        : [],
      pageInfo: { hasNextPage: false },
    },
    labels: {
      nodes: labels.map((name) => ({ name })),
      pageInfo: { hasNextPage: false },
    },
    reviewRequests: { nodes: [], pageInfo: { hasNextPage: false } },
    closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false } },
    reviewThreads: {
      totalCount: threads.length,
      nodes: threads,
      pageInfo: { hasNextPage: false, endCursor: null },
    },
    latestOpinionatedReviews: {
      nodes: [],
      pageInfo: { hasNextPage: false },
    },
    timelineItems: {
      nodes: approved
        ? [
            {
              __typename: "PullRequestReview",
              id: "rev-1",
              fullDatabaseId: "1",
              state: "APPROVED",
              submittedAt: "2026-12-27T08:02:00Z",
              commit: { oid: head },
              author: { __typename: "User", databaseId: 2, login: "alice" },
            },
          ]
        : [],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
    headRef: {
      target: {
        oid: headTip,
        statusCheckRollup: {
          contexts: {
            nodes: checks,
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  };
}

function readFromRaw(
  raw: ReturnType<typeof rawPull>,
  observedAtMs: number,
  policyText: string | null = CHECK_POLICY,
  extraReadiness: Partial<PullReadinessFacts> = {},
) {
  const shown = againstBaseTip(raw);
  const readiness = readReadiness(shown, policyBlob(policyText));
  const facts = pullFacts(
    {
      pull: shown,
      threads: raw.reviewThreads.nodes,
      timeline: raw.timelineItems.nodes,
    },
    {
      forgeId: "forge",
      repositoryId: "repository",
      repo: REPO,
      partial: false,
      observedAtMs,
    },
  );
  assert(facts, "expected valid pullFacts");
  return {
    facts,
    pullReadiness: {
      ...readiness,
      points: reviewPoints(shown, raw.reviewThreads.nodes),
      earlierLine: {},
      ...extraReadiness,
    } satisfies PullReadinessFacts,
  };
}

const WITH_THREAD: RawPullOptions = { threads: [openThread()] };

export async function setupPull(
  f: Fixture,
  initial: RawPullOptions = WITH_THREAD,
  policyText: string | null = CHECK_POLICY,
) {
  const START = Temporal.Instant.from("2026-12-27T08:10:00Z").epochMilliseconds;
  let nowMs = START;
  const now = () => nowMs;
  const expiresAtMs = START + 1_000 * MINUTE;
  ownerEnrollment(
    f.db,
    { ...grant, subject: runner.hostId, expiresAtMs },
    REPO,
  );
  const repositories = [{ repositoryId: "repository", repoId: REPO }];
  const configured = { ...f, config: { ...f.config, repositories } };
  let hub: RecoveredHubStorage = await open(configured, { now });
  await offerToRunner(hub, runner, expiresAtMs);
  let offers = 0;
  let looks: boolean | undefined;
  /** The host asks for its feed, once a test said whether it looks first. */
  const askFeed = () => {
    if (looks !== undefined)
      hub.feedAsked(
        runner.hostId,
        true,
        false,
        runner.grantRevision,
        false,
        looks,
      );
  };

  let isTogether = false;
  const ingest = async (
    options: RawPullOptions,
    policy: string | null = policyText,
    extra: Partial<PullReadinessFacts> = {},
  ) => {
    const raw = rawPull(options);
    const { facts, pullReadiness } = readFromRaw(raw, nowMs, policy, extra);
    const read = readCommit(hub.captureSourceTarget(pull), facts.reads, {
      pullReadiness,
    });
    expect(
      await (isTogether
        ? hub.recordReadsTogether((reads) => reads.recordTrustedRead(read))
        : hub.recordTrustedRead(read)),
    ).toEqual(accepted);
    return pullReadiness;
  };

  await ingest(initial, policyText);
  expect(
    await hub.takeOverPull({
      forgeId: "forge",
      repositoryId: "repository",
      number: 7,
      repo: REPO,
      baseBranch: "main",
      defaultBranch: "main",
      actor: "owner",
    }),
  ).toMatchObject({ ok: true, value: { taken: { repo: REPO } } });

  const offer = () => {
    offers += 1;
    return hub.offerRound({
      ...runner,
      workId: WORK,
      offerId: `round-offer-${offers}`,
      lifetimeMs: MINUTE,
    });
  };

  const claim = () => {
    const order = f.db
      .query<{ evidence: number; evaluation: number }, [string]>(
        "SELECT evidence_rev AS evidence,evaluation FROM work_order WHERE work_id=?",
      )
      .get(WORK);
    assert(order, "expected offered work");
    return hub.claimWork({
      ...runner,
      workId: WORK,
      offerId: `round-offer-${offers}`,
      expectedEvidenceRevision: Number(order.evidence),
      evaluationGeneration: Number(order.evaluation),
      authorityGeneration: 1,
      id: `round-claim-${offers}`,
      idempotencyKey: `round-claim-${offers}`,
      leaseId: `round-lease-${offers}`,
      nowMs,
      expiresAtMs: nowMs + 10 * MINUTE,
    });
  };

  const latestPullReadinessBody = () => {
    const row = f.db
      .query<{ body: string }, [string, string]>(
        "SELECT body FROM event_record WHERE p=? AND family='pull-readiness' AND entity=? ORDER BY revision DESC LIMIT 1",
      )
      .get(pull.partition, pull.target);
    assert(row, "expected pull-readiness row");
    const parsed: unknown = JSON.parse(row.body);
    assert(parsed && typeof parsed === "object" && "facts" in parsed);
    const body = parsed as Record<string, unknown>;
    return {
      facts: body.facts as PullReadinessFacts,
      ...(body.roundWait
        ? {
            roundWait: body.roundWait as {
              reason: string;
              since: number;
              evidence: string;
            },
          }
        : {}),
    };
  };

  const attemptCount = () => {
    const row = f.db
      .query<{ count: number }, [string]>(
        "SELECT count(*) AS count FROM attempt WHERE p='work' AND work_id=?",
      )
      .get(WORK);
    return Number(row?.count ?? 0);
  };

  return {
    hub: () => hub,
    now,
    advance(ms: number) {
      nowMs += ms;
      return nowMs;
    },
    ingest,
    /** From now on the reads are recorded as those of one pass are. */
    readTogether() {
      isTogether = true;
    },
    baseMove: async (shaTag: string) =>
      expect(
        await hub.recordWebhookDelivery({
          partition: pull.partition,
          target: '["base","main"]',
          authenticatedIdentity: `push-${shaTag}`,
          bodyDigest: `sha256:${createHash("sha256").update(shaTag).digest("hex")}`,
          receivedAtMs: nowMs,
          baseMove: { ref: "main" },
          baseOnly: true,
        }),
      ).toMatchObject({ ok: true }),
    roundsToOffer: () => hub.roundsToOffer("forge", "repository"),
    /** From now on the host is present whenever Work is read, and looks before
     * a launch whether a conflict is real, or never does. */
    hostLooks(does: boolean) {
      looks = does;
      askFeed();
    },
    work: () => {
      askFeed();
      return hub.workItem(WORK, ["repository"]);
    },
    offer,
    claim,
    latestPullReadinessBody,
    attemptCount,
    async reopen() {
      hub[Symbol.dispose]();
      const fence = await f.anchor.readCoordinator("sample");
      assert(fence.ok, "no fence");
      hub = await open(configured, {
        now,
        reason: "reconcile",
        expectedFence: fence.value,
      });
    },
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}
