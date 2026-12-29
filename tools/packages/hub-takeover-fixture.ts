// One Hub, its host and a pull request that somebody else opened, for the tests
// of what happens once an owner hands it over.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { expect } from "bun:test";
import { createTakeOver } from "../../packages/hub/src/program/take-over.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { LEDGER_MARKER } from "../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { BASE, FORGE, HEAD, REPO_ID } from "./hub-intake-fixture.ts";
import { openOffers } from "./hub-offers-fixture.ts";
import {
  list,
  PULL,
  pullAnswer,
  REFRESHED,
  type Reads,
  success,
} from "./hub-read-fixture.ts";

export const REPO = "example-owner/sample";
export const NUMBER = 7;
export const PULL_WORK = `pull:${FORGE}:${REPO_ID}:${NUMBER}`;
export const ISSUE_WORK = `issue:${FORGE}:${REPO_ID}:12`;
export const BRANCH = "feat/sample";
export const MERGE = "c".repeat(40);
const LABELS = "dispatch:\n  labels:\n    enabled: true\n";

/** A comment of a member who can write, or of somebody else: how GitHub states
 * the association, and the account. */
interface Written {
  readonly body: string;
  readonly by: string;
  readonly author?: {
    __typename: string;
    login?: string;
    databaseId?: number;
  } | null;
  readonly createdAt?: string;
}
type Comments = readonly (string | Written)[];

export const MEMBER = { __typename: "User", login: "member", databaseId: 42 };
export const STRANGER = {
  __typename: "User",
  login: "stranger",
  databaseId: 43,
};

/** GitHub's answer to the permission question, by its published REST schema
 * `repository-collaborator-permission`. It is not captured from an app. */
export const mayDo = (permission: string, login: string, id: unknown) =>
  success({
    permission,
    role_name: permission,
    user: { type: "User", login, id },
  });

/** How the pull request is now. */
export interface Shown {
  readonly comments?: Comments;
  /** What GitHub answers about an account. The member can write, others read. */
  readonly permission?: (login: string) => ReturnType<typeof success>;
  readonly labels?: readonly string[];
  /** How its required check ended. */
  /** How the required check ended, or null while it runs. */
  readonly check?: "SUCCESS" | "FAILURE" | null;
  readonly head?: string;
  readonly more?: Record<string, unknown>;
}

const PAGE = 100;

export function show(
  reads: Pick<Reads, "answer">,
  {
    comments = [],
    permission,
    labels = [],
    check = "SUCCESS",
    head,
    more,
  }: Shown,
) {
  const oid = head ?? HEAD;
  const pageOf = (from: number, isWhole: boolean) =>
    list(
      comments.slice(from, from + PAGE).map((comment) => {
        const {
          body,
          by,
          author = STRANGER,
          createdAt = "2026-12-16T11:00:00Z",
        }: Written = typeof comment === "string"
          ? { body: comment, by: "MEMBER", author: MEMBER }
          : comment;
        // The first page comes with the pull request, and does not say it.
        return {
          body,
          createdAt,
          ...(isWhole ? { authorAssociation: by, author } : {}),
        };
      }),
      from + PAGE < comments.length ? String(from + PAGE) : undefined,
    );
  reads.answer("JigPullReadiness", () =>
    pullAnswer({
      headRefOid: oid,
      headRefName: BRANCH,
      headRepository: { databaseId: REPO_ID },
      labels: list(labels.map((name) => ({ name }))),
      mergeable: "MERGEABLE",
      reviewDecision: null,
      witnessComments: pageOf(0, false),
      latestOpinionatedReviews: list([]),
      reviewThreads: { ...list([]), totalCount: 0 },
      headRef: {
        target: {
          oid,
          statusCheckRollup: {
            contexts: list([
              {
                __typename: "CheckRun",
                databaseId: 12,
                name: "gates",
                isRequired: true,
                startedAt: "2026-12-16T11:00:00Z",
                status: check === null ? "IN_PROGRESS" : "COMPLETED",
                conclusion: check,
                checkSuite: { app: { slug: "github-actions" } },
              },
            ]),
          },
        },
      },
      baseRef: {
        target: {
          oid: BASE,
          file: {
            object: {
              __typename: "Blob",
              oid: "e".repeat(40),
              isTruncated: false,
              text: LABELS,
            },
          },
        },
      },
      ...more,
    }),
  );
  reads.answer("JigReviewPermission", ({ variables }) =>
    (permission ?? permissionOf)(String(variables.login)),
  );
  reads.answer("JigPullComments", ({ variables }) =>
    pullAnswer({ comments: pageOf(Number(variables.cursor ?? 0), true) }),
  );
}

const permissionOf = (login: string) =>
  login === MEMBER.login
    ? mayDo("write", login, MEMBER.databaseId)
    : mayDo("read", login, STRANGER.databaseId);

export const merged = {
  state: "MERGED",
  mergeCommit: { oid: MERGE },
} as const;

/** The status comment of a driver of the earlier line. */
export const ledger = (
  heartbeat: string,
  { state = "running", beatSeconds = 180 } = {},
) =>
  `${LEDGER_MARKER}\n## Drive\n\n<!-- drive-pr-ledger-data\n${JSON.stringify({
    schema: "drive-pr-ledger/v1",
    driver: { state, session: "sample", heartbeat, beatSeconds },
  })}\n-->`;

export async function openTakeover(
  options: Parameters<typeof openOffers>[0] = {},
) {
  const on = await openOffers(options);
  const { hub, reads, scratch, source } = on;
  await on.join();
  expect((await hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  show(reads, {});
  const takenOverPulls = true;
  await on.feed.poll(null, { takenOverPulls });
  const store = () => hub.hub;
  const host = () => {
    const found = store()
      .enrollments()
      .find(({ role }) => role === "dispatcher");
    assert(found);
    return {
      hostId: found.hostId,
      boot: found.boot,
      grantRevision: found.grantRevision,
    };
  };
  const offer = (kind: "offerRound" | "offerFollowup", workId = PULL_WORK) =>
    store()[kind]({
      ...host(),
      workId,
      offerId: randomBytes(16).toString("hex"),
      lifetimeMs: 60_000,
    });
  type Lease = {
    workId: string;
    attempt: number;
    leaseId: string;
    evidenceRevision: number;
  };
  return {
    ...on,
    store,
    host,
    /** The enrolled host as the feed fixture signs for it. */
    hostState: on.host,
    offer,
    at: (seconds = 0) =>
      Temporal.Instant.fromEpochMilliseconds(
        scratch.clock.now() + seconds * 1_000,
      ).toString(),
    takeOver: (
      more: { issue?: string; number?: string } = {},
      storage: RecoveredHubStorage = store(),
    ) =>
      createTakeOver({
        storage,
        clock: { wallMs: scratch.clock.now },
        source,
      })({ repo: REPO, number: String(NUMBER), actor: "operator", ...more }),
    /** Let the Hub read the pull request as it is now. */
    async read(shown: Shown) {
      scratch.advance(1_000);
      show(reads, shown);
      expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    },
    async seedIssue(target = `["${REPO_ID}","12"]`) {
      expect(
        await reads.refresher.refresh({
          partition: `tracker:${FORGE}`,
          target,
        }),
      ).toEqual(REFRESHED);
    },
    rounds: () => store().roundsToOffer(FORGE, String(REPO_ID)),
    followups: () => store().followupsToOffer(FORGE, String(REPO_ID)),
    async claim(
      workId = PULL_WORK,
      carries: object = {},
    ): Promise<Lease | string> {
      const { events } = await on.feed.poll(null, {
        takenOverPulls,
        ...carries,
      });
      const offered = events
        .flatMap((event) => (event.kind === "work.offered" ? [event] : []))
        .find(({ payload }) => payload.workId === workId)?.payload;
      if (!offered) return "not offered";
      const nowMs = scratch.clock.now();
      const leaseId = randomBytes(16).toString("hex");
      const claim = await store().claimWork({
        ...host(),
        workId,
        offerId: offered.offerId,
        expectedEvidenceRevision: offered.evidenceRevision,
        evaluationGeneration: offered.evaluationGeneration,
        authorityGeneration: 1,
        id: `claim-${offered.offerId}`,
        leaseId,
        nowMs,
        expiresAtMs: nowMs + 600_000,
      });
      return claim.ok
        ? {
            workId,
            attempt: claim.value.attempt,
            leaseId,
            evidenceRevision: offered.evidenceRevision,
          }
        : claim.code;
    },
    /** The host says that the attempt is done. */
    complete: (lease: Lease) =>
      store().recordWorkResult({
        id: `result-${lease.leaseId}`,
        hostId: host().hostId,
        authorityGeneration: 1,
        nowMs: scratch.clock.now(),
        result: {
          ...lease,
          idempotencyKey: `result-${lease.leaseId}`,
          resultKind: "terminal",
          outcome: "completed",
          summary: "Did it.",
          completedAtMs: scratch.clock.now(),
        },
      } as Parameters<RecoveredHubStorage["recordWorkResult"]>[0]),
    async renew({ workId, attempt, leaseId }: Lease) {
      const renewed = await store().renewLeases({
        ...host(),
        authorityGeneration: 1,
        leases: [{ workId, attempt, leaseId }],
        nowMs: scratch.clock.now(),
      });
      return renewed.ok ? renewed.value[0] : renewed.code;
    },
    end: ({ workId, attempt, leaseId }: Lease, reason = "completed") =>
      store().releaseLease({
        workId,
        attempt,
        leaseId,
        hostId: host().hostId,
        authorityGeneration: 1,
        reason: reason as "completed",
        nowMs: scratch.clock.now(),
        id: `release-${leaseId}`,
      }),
  };
}
