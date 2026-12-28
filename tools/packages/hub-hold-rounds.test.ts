// Scope: pre-launch hold refusal for repair rounds and follow-ups (no round or
// try spent, no rapid spin loop, and recovery when the hold ends), plus
// preserving follow-ups when only a merged pull request carries `jig:hold`.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { SOURCE_INELIGIBLE_COOLDOWN_MS } from "../../packages/hub/src/storage/repo-hold-labels.ts";
import { FORGE, REPO_ID, REPO_PARTITION } from "./hub-intake-fixture.ts";
import { list, PULL } from "./hub-read-fixture.ts";
import {
  type makeGh,
  type makeRepo,
  openPullWorld,
  REPO,
  ROUND,
} from "./hub-hold-rounds-fixture.ts";

test.each<
  [
    string,
    (repo: ReturnType<typeof makeRepo>) => Record<string, unknown>,
    (gh: ReturnType<typeof makeGh>, held: boolean) => void,
    number,
    number,
  ]
>([
  [
    "review.respond",
    (repo) => ({
      reviewThreads: {
        ...list([
          {
            id: "thread-1",
            isResolved: false,
            comments: {
              totalCount: 1,
              nodes: [
                { authorAssociation: "MEMBER", author: { __typename: "User" } },
              ],
            },
          },
        ]),
        totalCount: 1,
      },
      headRef: {
        target: {
          oid: repo.headSha,
          statusCheckRollup: { contexts: list([]) },
        },
      },
    }),
    (gh, held) =>
      gh.set({
        graphql: [
          {
            data: {
              nodes: [
                {
                  id: "thread-1",
                  path: "README.md",
                  line: 1,
                  pullRequest: {
                    number: 7,
                    state: "OPEN",
                    labels: {
                      nodes: held ? [{ name: "ops:hold" }] : [],
                      pageInfo: { hasNextPage: false },
                    },
                    repository: { nameWithOwner: REPO },
                  },
                  comments: {
                    nodes: [
                      {
                        author: { login: "reviewer" },
                        body: "Please fix",
                        createdAt: "2026-12-16T10:00:00Z",
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      }),
    1,
    1,
  ],
  [
    "ci.repair",
    (repo) => ({
      headRef: {
        target: {
          oid: repo.headSha,
          statusCheckRollup: {
            contexts: list([
              {
                __typename: "CheckRun",
                databaseId: 12,
                name: "gates",
                isRequired: true,
                startedAt: "2026-12-16T11:00:00Z",
                status: "COMPLETED",
                conclusion: "FAILURE",
                checkSuite: { app: { slug: "github-actions" } },
              },
            ]),
          },
        },
      },
    }),
    (gh, held) =>
      gh.set({
        rest: {
          "pulls/7": {
            state: "open",
            labels: held ? [{ name: "checks:held" }] : [],
          },
          "actions/jobs/12/logs": "failed test",
        },
      }),
    1,
    1,
  ],
  [
    "conflict.resolve",
    () => ({ mergeable: "CONFLICTING" }),
    (gh, held) =>
      gh.set({
        rest: {
          "pulls/7": {
            state: "open",
            labels: held ? [{ name: "ops:hold" }] : [],
          },
        },
      }),
    1,
    1,
  ],
])(
  "%s refuses a held pull request when webhook was lost, spends no round, does not spin, and resumes when hold ends",
  async (_kind, pullState, setGh, heldRequests, unheldMinRequests) => {
    await using world = await openPullWorld();
    await world.readPull(pullState(world.repo));
    expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);

    // Repeat three times across fresh Hub reads that still missed the hold:
    // none counts toward MAX_IDLE_ROUNDS (2) or MAX_ROUNDS (5).
    for (let repeat = 0; repeat < 3; repeat += 1) {
      if (repeat > 0) await world.readPull(pullState(world.repo));
      expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([
        ROUND,
      ]);
      expect(
        await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
      ).toMatchObject({ ok: true });
      const offer = await world.nextOffer();
      world.gh.clearCalls();
      setGh(world.gh, true);
      const taken = await world.attempts.take(offer);
      assert(
        typeof taken === "object" && "ended" in taken,
        `expected Taken, got ${JSON.stringify(taken)}`,
      );
      await taken.ended;

      expect(world.launches()).toBe(0);
      expect(world.gh.calls()).toHaveLength(heldRequests);
      expect(world.events.at(-1)).toMatchObject({
        event: "released",
        details: { reason: "source-ineligible" },
      });
      // No immediate re-offer while waiting for a fresh Hub read (no spin loop).
      expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([]);
      world.scratch.advance(30_000);
      expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([]);
    }

    // Once the Hub reads the held PR, it still offers no round.
    await world.readPull({
      ...pullState(world.repo),
      labels: list([{ name: "ops:hold" }]),
    });
    expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([]);

    // Hold ends -> Hub reads unheld PR -> round comes back and launches.
    await world.readPull(pullState(world.repo));
    expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);
    expect(
      await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
    ).toMatchObject({ ok: true });
    world.gh.clearCalls();
    setGh(world.gh, false);
    const taken = await world.attempts.take(await world.nextOffer());
    assert(
      typeof taken === "object" && "ended" in taken,
      `expected Taken, got ${JSON.stringify(taken)}`,
    );
    await taken.ended;
    expect(world.launches()).toBe(1);
    expect(world.finished()).toBe(1);
    expect(world.gh.calls().length).toBeGreaterThanOrEqual(unheldMinRequests);
  },
);

test("a follow-up still runs when only the merged pull request carries jig:hold", async () => {
  await using world = await openPullWorld();
  await world.readIssueOnHub([]);
  await world.readPull({
    state: "MERGED",
    mergeCommit: { oid: world.repo.mergeSha },
    labels: list([{ name: "jig:hold" }]),
  });
  // Hub offers the follow-up despite jig:hold on the merged PR.
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);
  expect(
    await world.store.offerFollowup({ workId: ROUND, ...world.hostTerm() }),
  ).toMatchObject({ ok: true });
  world.gh.set({
    rest: {
      "pulls/7": {
        merged: true,
        merge_commit_sha: world.repo.mergeSha,
        merged_at: "2026-12-16T10:00:00Z",
        title: "Merged PR",
        body: "Closes #12",
        labels: [{ name: "jig:hold" }],
        head: { ref: "jig/issue-12-1", sha: world.repo.headSha },
        base: { sha: world.repo.baseSha },
      },
      "issues/12": {
        number: 12,
        state: "closed",
        title: "Sample issue",
        body: "Body",
        comments: 0,
        repository_url: `https://api.github.com/repos/${REPO}`,
        labels: [],
      },
      "issues/12/comments?per_page=50&page=1": [],
      "issues?state=all&sort=created&direction=desc&per_page=100&since=2026-12-16T10:00:00Z":
        [],
    },
  });
  const taken = await world.attempts.take(await world.nextOffer());
  assert(
    typeof taken === "object" && "ended" in taken,
    `expected Taken, got ${JSON.stringify(taken)}`,
  );
  await taken.ended;
  expect(world.launches()).toBe(1);
  expect(world.finished()).toBe(1);
});

test("a follow-up refuses a held issue when webhook was lost, spends no try, cools down, reaches a person at the third, and resumes when hold ends", async () => {
  await using world = await openPullWorld();
  await world.readIssueOnHub([]);
  await world.readPull({
    state: "MERGED",
    mergeCommit: { oid: world.repo.mergeSha },
  });
  const pullRest = {
    merged: true,
    merge_commit_sha: world.repo.mergeSha,
    merged_at: "2026-12-16T10:00:00Z",
    title: "Merged PR",
    body: "Closes #12",
    labels: [],
    head: { ref: "jig/issue-12-1", sha: world.repo.headSha },
    base: { sha: world.repo.baseSha },
  };
  const issueRest = (labels: readonly { name: string }[]) => ({
    number: 12,
    state: "open",
    title: "Sample issue",
    body: "Body",
    comments: 0,
    repository_url: `https://api.github.com/repos/${REPO}`,
    labels,
  });

  for (let repeat = 0; repeat < 3; repeat += 1) {
    if (repeat === 1)
      world.scratch.advance(SOURCE_INELIGIBLE_COOLDOWN_MS + 1_000);
    // A newer Hub read of the issue without the hold lifts the cooldown early.
    if (repeat === 2) await world.readIssueOnHub([]);
    expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([
      ROUND,
    ]);
    expect(
      await world.store.offerFollowup({ workId: ROUND, ...world.hostTerm() }),
    ).toMatchObject({ ok: true });
    world.gh.clearCalls();
    world.gh.set({
      rest: {
        "pulls/7": pullRest,
        "issues/12": issueRest([{ name: "ops:hold" }]),
      },
    });
    const taken = await world.attempts.take(await world.nextOffer());
    assert(
      typeof taken === "object" && "ended" in taken,
      `expected Taken, got ${JSON.stringify(taken)}`,
    );
    await taken.ended;

    expect(world.launches()).toBe(0);
    // Stops after pulls/7 + issues/12 (zero extra requests, no comments/list reads).
    expect(world.gh.calls()).toEqual([
      `repos/${REPO}/pulls/7`,
      `repos/${REPO}/issues/12`,
    ]);
    expect(world.events.at(-1)).toMatchObject({
      event: "released",
      details: { reason: "source-ineligible" },
    });
    // Does not repeat every few seconds while the hold stands.
    expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([]);
    world.scratch.advance(30_000);
    expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([]);
  }

  // The Hub never saw the hold, so the third refusal in a row leaves it to a
  // person: neither time nor another read without the hold offers it again.
  world.scratch.advance(SOURCE_INELIGIBLE_COOLDOWN_MS + 1_000);
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([]);
  await world.readIssueOnHub([]);
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([]);

  // Once a Hub read shows the hold, its end offers the follow-up. The refusals
  // spent no try.
  await world.readIssueOnHub(["ops:hold"]);
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([]);
  await world.readIssueOnHub([]);
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);
  expect(
    await world.store.offerFollowup({ workId: ROUND, ...world.hostTerm() }),
  ).toMatchObject({ ok: true });
  world.gh.set({
    rest: {
      "pulls/7": pullRest,
      "issues/12": issueRest([]),
      "issues/12/comments?per_page=50&page=1": [],
      "issues?state=all&sort=created&direction=desc&per_page=100&since=2026-12-16T10:00:00Z":
        [],
    },
  });
  const taken = await world.attempts.take(await world.nextOffer());
  assert(
    typeof taken === "object" && "ended" in taken,
    `expected Taken, got ${JSON.stringify(taken)}`,
  );
  await taken.ended;
  expect(world.launches()).toBe(1);
  expect(world.finished()).toBe(1);
});

test("a running follow-up agent can still refresh its issue if a hold label arrives mid-run", async () => {
  await using world = await openPullWorld({ requestRefresh: true });
  await world.readIssueOnHub([]);
  await world.readPull({
    state: "MERGED",
    mergeCommit: { oid: world.repo.mergeSha },
  });
  expect(
    await world.store.offerFollowup({ workId: ROUND, ...world.hostTerm() }),
  ).toMatchObject({ ok: true });
  world.gh.set({
    rest: {
      "pulls/7": {
        merged: true,
        merge_commit_sha: world.repo.mergeSha,
        merged_at: "2026-12-16T10:00:00Z",
        title: "Merged PR",
        body: "Closes #12",
        labels: [],
        head: { ref: "jig/issue-12-1", sha: world.repo.headSha },
        base: { sha: world.repo.baseSha },
      },
      // 1st read (pre-launch): unheld; 2nd read (agent refresh): jig:hold added.
      "issues/12": {
        __queue: true,
        items: [
          {
            number: 12,
            state: "open",
            title: "Sample issue",
            body: "Body",
            comments: 0,
            repository_url: `https://api.github.com/repos/${REPO}`,
            labels: [],
          },
          {
            number: 12,
            state: "open",
            title: "Sample issue",
            body: "Body",
            comments: 0,
            repository_url: `https://api.github.com/repos/${REPO}`,
            labels: [{ name: "jig:hold" }],
          },
        ],
      },
      "issues/12/comments?per_page=50&page=1": [],
      "issues?state=all&sort=created&direction=desc&per_page=100&since=2026-12-16T10:00:00Z":
        [],
    },
  });
  const taken = await world.attempts.take(await world.nextOffer());
  assert(
    typeof taken === "object" && "ended" in taken,
    `expected Taken, got ${JSON.stringify(taken)}`,
  );
  await taken.ended;
  expect(world.launches()).toBe(1);
  expect(world.finished()).toBe(1);
  expect(readFileSync(world.harness.answersFile, "utf8")).toContain(
    "worker.evidence.updated",
  );
});

test("a pull request's own base branch policy never replaces the repository's hold labels", async () => {
  await using world = await openPullWorld();
  const { store, repo } = world;
  const before = store.repoHoldLabels(String(REPO_ID));
  // A pull into another branch whose .config/jig.yaml is no valid merge policy
  // (its hold labels are fine) must not hold every issue of the repository.
  await world.readPull({
    baseRefName: "release",
    baseRef: {
      target: {
        oid: repo.baseSha,
        file: {
          object: {
            __typename: "Blob",
            oid: "f".repeat(40),
            text: "ci:\n  required_checks: 5\n",
            isTruncated: false,
          },
        },
      },
    },
  });
  expect(store.repoHoldLabels(String(REPO_ID))).toEqual(before);
});

const failingCheck = (headSha: string) => ({
  headRef: {
    target: {
      oid: headSha,
      statusCheckRollup: {
        contexts: list([
          {
            __typename: "CheckRun",
            databaseId: 12,
            name: "gates",
            isRequired: true,
            startedAt: "2026-12-16T11:00:00Z",
            status: "COMPLETED",
            conclusion: "FAILURE",
            checkSuite: { app: { slug: "github-actions" } },
          },
        ]),
      },
    },
  },
});

const unheldCiGh = (gh: ReturnType<typeof makeGh>) =>
  gh.set({
    rest: {
      "pulls/7": { state: "open", labels: [] },
      "actions/jobs/12/logs": "failed test",
    },
  });

async function retireVerdict(
  world: Awaited<ReturnType<typeof openPullWorld>>,
  seq: number,
) {
  world.scratch.advance(1_000);
  expect(
    await world.store.recordWebhookDelivery({
      partition: REPO_PARTITION,
      target: PULL.target,
      authenticatedIdentity: `webhook-retire-${seq}`,
      bodyDigest: `sha256:${"d".repeat(64)}`,
      receivedAtMs: world.scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });
}

async function runCiRound(world: Awaited<ReturnType<typeof openPullWorld>>) {
  expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);
  expect(
    await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
  ).toMatchObject({ ok: true });
  unheldCiGh(world.gh);
  const taken = await world.attempts.take(await world.nextOffer());
  assert(
    typeof taken === "object" && "ended" in taken,
    `expected Taken, got ${JSON.stringify(taken)}`,
  );
  await taken.ended;
  expect(world.launches()).toBe(1);
  expect(world.finished()).toBe(1);
  expect(world.store.workItem(ROUND, [String(REPO_ID)])?.attempt?.number).toBe(
    1,
  );
}

test("a hold label with a non-current recorded verdict gets no round offer, and taking it off lets the round run with no try lost", async () => {
  await using world = await openPullWorld();
  for (const [index, label] of ["jig:hold", "ops:hold"].entries()) {
    await world.readPull({
      ...failingCheck(world.repo.headSha),
      labels: list([{ name: label }]),
    });
    expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([]);
    await retireVerdict(world, index + 1);
    expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([]);
    expect(
      await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
    ).toMatchObject({ ok: false, code: "stale-evidence" });
  }

  // Removing the hold label lets the round start at attempt 1 (no try lost).
  await world.readPull({
    ...failingCheck(world.repo.headSha),
    labels: list([]),
  });
  await runCiRound(world);
});

test("a hold label set after a round offer refuses the claim even when the recorded verdict is not current, and taking it off lets the round run", async () => {
  await using world = await openPullWorld();
  await world.readPull({
    ...failingCheck(world.repo.headSha),
    labels: list([]),
  });
  expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);
  expect(
    await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
  ).toMatchObject({ ok: true });
  const offer = await world.nextOffer();

  // Hold label lands after the offer was made, and a webhook retires the verdict.
  await world.readPull({
    ...failingCheck(world.repo.headSha),
    labels: list([{ name: "jig:hold" }]),
  });
  await retireVerdict(world, 1);

  const host = world.hostTerm();
  const nowMs = world.scratch.clock.now();
  expect(
    await world.store.claimWork({
      hostId: host.hostId,
      boot: host.boot,
      grantRevision: host.grantRevision,
      workId: ROUND,
      offerId: offer.offerId,
      expectedEvidenceRevision: offer.evidenceRevision,
      evaluationGeneration: offer.evaluationGeneration,
      authorityGeneration: 1,
      id: "claim-held-after-offer",
      leaseId: "1".repeat(32),
      nowMs,
      expiresAtMs: nowMs + 600_000,
    }),
  ).toMatchObject({ ok: false, code: "stale-evidence" });
  expect(world.launches()).toBe(0);

  // Hold removed after the earlier offer expired -> round comes and launches at attempt 1 (no try lost).
  world.scratch.advance(60_000);
  await world.readPull({
    ...failingCheck(world.repo.headSha),
    labels: list([]),
  });
  await runCiRound(world);
});

test("a repository whose hold labels are unknown stays held for repair rounds until valid hold labels are read", async () => {
  await using world = await openPullWorld();
  await world.readPull({
    ...failingCheck(world.repo.headSha),
    labels: list([]),
  });
  expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);

  await world.store.recordRepoHoldLabels(
    String(REPO_ID),
    null,
    world.scratch.clock.now(),
  );
  expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([]);
  expect(
    await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
  ).toMatchObject({ ok: false, code: "stale-evidence" });

  await world.store.recordRepoHoldLabels(
    String(REPO_ID),
    ["jig:hold", "ops:hold", "checks:held"],
    world.scratch.clock.now() + 1_000,
  );
  expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);

  // Invalid base-branch policy on the pull request itself also offers no round.
  await world.readPull({
    ...failingCheck(world.repo.headSha),
    labels: list([]),
    baseRef: {
      target: {
        oid: world.repo.baseSha,
        file: {
          object: {
            __typename: "Blob",
            oid: "f".repeat(40),
            text: "dispatch:\n  labels:\n    enabled: 'yes'\n",
            isTruncated: false,
          },
        },
      },
    },
  });
  expect(world.store.roundsToOffer(FORGE, String(REPO_ID))).toEqual([]);
  expect(
    await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
  ).toMatchObject({ ok: false, code: "stale-evidence" });
});
