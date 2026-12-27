// Scope: a pull request that a Hub opened and reads again, with the rounds it
// offers and a host that claims them.
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import type { Effect } from "../../packages/dispatcher/src/effects/ledger.ts";
import type { PublishEffect } from "../../packages/dispatcher/src/publisher/effects.ts";
import {
  attemptOnHub,
  opened,
  pullRequest,
  push,
  pushed,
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
import { HubFixtureError } from "./hub-server-data.ts";

export const REPO = "example-owner/sample";
export const ISSUE = `issue:${FORGE}:${REPO_ID}:12`;
export const ROUND = `pull:${FORGE}:${REPO_ID}:7`;
export const digest = `sha256:${"6".repeat(64)}`;
const repositories = [{ repositoryId: String(REPO_ID), repoId: REPO }];

export type Author = "member" | "app" | "stranger";
export const WRITERS: Readonly<Record<Author, object>> = {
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
export const review = (
  threads: Threads,
  more: Record<string, unknown> = {},
) => ({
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
export const checked = (conclusion: string) => ({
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

/** A read whose head is `head`, with the failed check of `checked`. */
export const readAtHead = (head: string) => ({
  headRefOid: head,
  headRef: {
    target: {
      oid: head,
      statusCheckRollup: checked("FAILURE").headRef.target.statusCheckRollup,
    },
  },
});

export function openingEffects(repo: string) {
  return [
    [{ ...push, target: { ...push.target, repo } }, pushed],
    [
      { ...pullRequest, target: { ...pullRequest.target, repo } },
      { ...opened, pullRequest: { ...opened.pullRequest, repo } },
    ],
  ] as const;
}

/** `isEnded` false leaves the attempt that opened it without its last report. */
export async function pullOnHub(
  workId = ISSUE,
  isOpeningKnown = true,
  isEnded = true,
) {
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
          throw new HubFixtureError("no answer");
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
  if (isEnded) expect(await end(lease)).toMatchObject({ ok: true });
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
      effect: PublishEffect | Effect,
      id = "reserve-again",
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
        id,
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
      reads.answer("JigPullReadiness", ({ query }) => {
        const { baseChecksRef, ...rest } = more ?? {};
        const pull = pullData(review(threads, rest));
        return success({
          repository: {
            databaseId: REPO_ID,
            nameWithOwner: REPO,
            owner: { databaseId: OWNER_ID },
            pullRequest: query.includes("baseChecksRef: baseRef")
              ? { ...pull, baseChecksRef }
              : pull,
          },
        });
      });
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
