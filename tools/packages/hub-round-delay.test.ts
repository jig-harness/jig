// Scope: how soon a pull request the Hub opened gets its repair round while
// 30 more of its pull requests wait for a person, all read on one hourly
// GitHub allowance, measured on the Hub clock.
import { expect, test } from "bun:test";
import { createHarness } from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  createGithubReader,
  createPullLister,
  createSourceRefresher,
} from "../../packages/hub/src/intake/index.ts";
import { governance } from "../../packages/hub/src/program/sources.ts";
import {
  deliveryBudgetKey,
  GITHUB_READS,
  repositoryBudgetKey,
  reserveBudgetKey,
} from "../../packages/hub/src/program/github-source-budget.ts";
import {
  attemptOnHub,
  claimed,
  opened,
  pullRequest,
  push,
  pushed,
  recordProposal,
} from "./hub-effects-fixture.ts";
import {
  BASE,
  FORGE,
  HEAD,
  OWNER_ID,
  REPO_ID,
  REPO_PARTITION,
} from "./hub-intake-fixture.ts";
import { list, PULL, pullData, success } from "./hub-read-fixture.ts";
import { openingEffects, REPO, ROUND, review } from "./hub-rounds-fixture.ts";

const HOUR_MS = 3_600_000;
/** The schedule lists a repository's open pulls this often. */
const POLL_MS = 90_000;
/** The schedule's pass over deliveries comes at least this often. */
const PASS_MS = 10_000;
/** How long a pull that only waits for a person goes unread. */
const QUIET_POLL_MS = 300_000;
const CALLS_PER_HOUR = 1_200;
const QUIET = Array.from({ length: 30 }, (_, index) => 101 + index);
const headOf = (number: number) =>
  number === 7 ? HEAD : number.toString(16).padStart(40, "c");

type State = "checks running" | "checks failed" | "quiet" | "new thread";

/** What GitHub answers about one pull request in one state. */
function facts(number: number, state: State) {
  const head = headOf(number);
  const check = {
    __typename: "CheckRun",
    databaseId: number,
    name: "gates",
    isRequired: true,
    startedAt: "2026-12-16T11:00:00Z",
    status: state === "checks running" ? "IN_PROGRESS" : "COMPLETED",
    conclusion:
      state === "checks running"
        ? null
        : state === "checks failed"
          ? "FAILURE"
          : "SUCCESS",
    checkSuite: { app: { slug: "github-actions" } },
  };
  return pullData(
    review(state === "new thread" ? { "thread-1": 1 } : {}, {
      number,
      isDraft: true,
      url: `https://forge.example/example-owner/sample/pull/${number}`,
      headRefOid: head,
      headRef: {
        target: { oid: head, statusCheckRollup: { contexts: list([check]) } },
      },
      baseRef: { target: { oid: BASE, file: null } },
      latestOpinionatedReviews: list([]),
      witnessComments: list([]),
    }),
  );
}

/** A Hub that opened #7 and the quiet pulls, read on a GitHub allowance of
 * `CALLS_PER_HOUR`, with the schedule's poll and delivery passes. */
async function hubWithOpenPulls() {
  const repositories = [
    {
      owner: "example-owner",
      name: "sample",
      repositoryId: String(REPO_ID),
      ownerId: String(OWNER_ID),
    },
  ];
  const forge = { sourceInstanceId: FORGE, repositoryId: String(REPO_ID) };
  const world = await attemptOnHub({
    repositories: [{ repositoryId: String(REPO_ID), repoId: REPO }],
    workId: `issue:${FORGE}:${REPO_ID}:12`,
    forge,
  });
  const { hub, scratch, enrollment } = world;
  const store = hub.hub;
  /** Each pull is opened and its lease released before the next claim. */
  async function open(lease: typeof world.lease, number: number) {
    const effects =
      number === 7
        ? openingEffects(REPO)
        : ([
            [
              {
                ...push,
                target: {
                  ...push.target,
                  repo: REPO,
                  branch: `topic-${number}`,
                },
              },
              pushed,
            ],
            [
              {
                ...pullRequest,
                target: {
                  ...pullRequest.target,
                  repo: REPO,
                  headBranch: `topic-${number}`,
                },
              },
              {
                ...opened,
                forgeRecordId: String(number),
                pullRequest: {
                  ...opened.pullRequest,
                  repo: REPO,
                  headBranch: `topic-${number}`,
                },
              },
            ],
          ] as const);
    using ledger = world.open();
    for (const [effect, proof] of effects)
      expect(
        await ledger.perform(lease, effect, async () => ({ applied: proof })),
      ).toMatchObject({ state: "applied" });
    expect(
      await store.releaseLease({
        ...lease,
        hostId: enrollment.hostId,
        authorityGeneration: 1,
        reason: "completed",
        nowMs: scratch.clock.now(),
        id: `release-${lease.leaseId}`,
      }),
    ).toMatchObject({ ok: true });
  }
  await open(world.lease, 7);
  for (const number of QUIET) {
    const lease = await claimed(
      hub,
      enrollment,
      scratch.clock.now(),
      `issue:${FORGE}:${REPO_ID}:${number + 1_000}`,
      `refs/heads/topic-${number}`,
      forge,
    );
    recordProposal(hub, lease);
    await open(lease, number);
  }
  expect(await store.addPartition(REPO_PARTITION)).toMatchObject({ ok: true });

  // One clock for the Hub, its store and its allowance.
  const base = createHarness().clock;
  const clock = { ...base, wallMs: scratch.clock.now };
  const advance = async (ms: number) => {
    scratch.advance(ms);
    await base.advance(ms);
  };
  const key = `${GITHUB_READS}.${OWNER_ID}`;
  const governed = governance({
    clock,
    config: {
      registries: [],
      checkpointKeys: [],
      github: {
        callsPerHour: CALLS_PER_HOUR,
        webhookSecretFiles: ["/webhook-secret"],
        owners: [{ ownerId: String(OWNER_ID), tokenFile: "/token" }],
        repositories,
      },
    },
  });
  let seven: State = "checks running";
  const sent: number[] = [];
  let sevenReadAtMs = 0;
  const answer = (number: number) => {
    if (number === 7) sevenReadAtMs = clock.wallMs();
    return facts(number, number === 7 ? seven : "quiet");
  };
  const identity = {
    databaseId: REPO_ID,
    owner: { databaseId: OWNER_ID },
    nameWithOwner: REPO,
  };
  const reader = createGithubReader({
    forgeId: FORGE,
    repositories,
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    governed,
    key,
    deliveryBudgetKey: deliveryBudgetKey(key),
    budgetFor: (id, priority) =>
      priority ? reserveBudgetKey(key) : repositoryBudgetKey(key, id),
    requestId: () => crypto.randomUUID(),
    comparisonFiles: true,
    tracksReadiness: (repo, number) => store.tracksPullReadiness(repo, number),
    async transport({ operation, query, variables }) {
      sent.push(clock.wallMs());
      if (operation === "JigCompareFiles")
        return success({
          base_commit: { sha: BASE },
          merge_base_commit: { sha: BASE },
          files: [],
        });
      const aliases = [
        ...query.matchAll(/(pull\d+): pullRequest\(number: (\d+)\)/g),
      ];
      return success({
        repository: {
          ...identity,
          file: null,
          ...(aliases.length > 0
            ? Object.fromEntries(
                aliases.map(([, alias, number]) => [
                  String(alias),
                  answer(Number(number)),
                ]),
              )
            : { pullRequest: answer(Number(variables.number)) }),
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
    targets: () =>
      store.capturePullsToRead(REPO_PARTITION, REPO, clock.wallMs()),
    onDefect: ({ cause }) => {
      throw new Error(cause);
    },
  });
  const signal = new AbortController().signal;
  let sinceListMs = POLL_MS;
  /** One step of the schedule: its delivery pass, and its poll when due. */
  async function step() {
    if (sinceListMs >= POLL_MS) {
      sinceListMs = 0;
      expect(await lister.list(String(REPO_ID), signal)).not.toMatchObject({
        short: true,
      });
    }
    for (const { result } of await refresher.refreshPending(REPO_PARTITION, {
      limit: 100,
    }))
      expect(result.kind).not.toBe("refused");
    await advance(PASS_MS);
    sinceListMs += PASS_MS;
  }
  return {
    world,
    clock,
    sent,
    step,
    /** When GitHub was last asked about #7. */
    readAt: () => sevenReadAtMs,
    set: (state: State) => {
      seven = state;
    },
    deliver: () =>
      store.recordWebhookDelivery({
        ...PULL,
        authenticatedIdentity: `delivery-${clock.wallMs()}`,
        bodyDigest: `sha256:${"d".repeat(64)}`,
        receivedAtMs: clock.wallMs(),
      }),
    due: () => store.roundsToOffer(FORGE, String(REPO_ID)),
  };
}

/** Run the schedule until a round of #7 is due, and answer how long that took
 * from `fromMs`, or undefined when none came within `withinMs`. */
async function waitForRound(
  hub: Awaited<ReturnType<typeof hubWithOpenPulls>>,
  fromMs: number,
  withinMs: number,
) {
  while (hub.clock.wallMs() - fromMs <= withinMs) {
    await hub.step();
    if (hub.due().includes(ROUND)) return hub.clock.wallMs() - fromMs;
  }
  return undefined;
}

test.each([
  {
    change: "its checks end",
    before: "checks running",
    after: "checks failed",
    delivered: false,
    // The pull is polled while its checks run.
    withinMs: POLL_MS + PASS_MS,
  },
  {
    change: "a review thread is delivered",
    before: "quiet",
    after: "new thread",
    delivered: true,
    withinMs: PASS_MS,
  },
  {
    change: "a review thread comes without a delivery",
    before: "quiet",
    after: "new thread",
    delivered: false,
    // A pull that only waits for a person is polled again after its slower poll.
    withinMs: QUIET_POLL_MS + POLL_MS + PASS_MS,
  },
] as const)(
  "with 30 quiet pulls of the Hub, a round comes within its delay when $change late in the hour",
  async ({ before, after, delivered, withinMs }) => {
    const hub = await hubWithOpenPulls();
    await using _ = hub.world;
    hub.set(before);
    // The first hour, with every comparison still cold.
    const hourStartMs = Math.floor(hub.clock.wallMs() / HOUR_MS) * HOUR_MS;
    // Late in the hour, early enough that the round is due within it, while
    // the polls of the hour have spent their requests.
    const changeAtMs =
      hourStartMs + HOUR_MS - 2 * (QUIET_POLL_MS + POLL_MS + PASS_MS);
    // The change comes right after a read of #7, the longest it can wait
    // for the next one. Reads of #7 are at most a slow poll apart, so one
    // that never comes fails on the Hub clock, not at the test's time limit.
    while (
      hub.clock.wallMs() < changeAtMs ||
      hub.clock.wallMs() - hub.readAt() > PASS_MS
    ) {
      expect(hub.clock.wallMs() - changeAtMs).toBeLessThanOrEqual(
        QUIET_POLL_MS + POLL_MS + PASS_MS,
      );
      await hub.step();
      expect(hub.due()).toEqual([]);
    }
    hub.set(after);
    if (delivered) expect(await hub.deliver()).toMatchObject({ ok: true });
    const tookMs = await waitForRound(hub, hub.clock.wallMs(), withinMs);
    expect(tookMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(withinMs);
    expect(hub.clock.wallMs()).toBeLessThan(hourStartMs + HOUR_MS);
    while (hub.clock.wallMs() < hourStartMs + HOUR_MS) await hub.step();
    const inHour = hub.sent.filter(
      (atMs) => atMs >= hourStartMs && atMs < hourStartMs + HOUR_MS,
    );
    // Room is left for deliveries, scans, listings and publication.
    expect(inHour.length).toBeLessThan(CALLS_PER_HOUR / 2);
  },
  // Each read of the hour is a durable write: about 5 s a case on a memory
  // disk, 25 to 45 s on a hosted runner, over 120 s on a busy disk.
  360_000,
);
