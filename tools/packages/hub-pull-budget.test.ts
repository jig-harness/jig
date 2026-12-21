import { describe, expect, test } from "bun:test";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  createGithubReader,
  createPullLister,
  createSourceRefresher,
  type SourceReader,
} from "../../packages/hub/src/intake/index.ts";
import { unread } from "../../packages/hub/src/intake/read.ts";
import {
  BASE,
  FORGE,
  HEAD,
  openIntakeStorage,
  OWNER_ID,
  REPO_ID,
} from "./hub-intake-fixture.ts";
import {
  deliver,
  list,
  PULL,
  pullData,
  refused,
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";
import type { SourceTarget } from "../../packages/hub/src/storage/index.ts";
import { CLOCK_MS } from "./hub-server-data.ts";

const targets = Array.from({ length: 40 }, (_, index) => {
  const number = index + 1;
  return { ...PULL, target: JSON.stringify(["pull", number]), number };
});
const headOf = (number: number) => number.toString(16).padStart(40, HEAD[0]);

/** `broken` is what GitHub refuses of a query for several pulls at once. */
function standIn(delayMs = 0, broken?: "batch" | "slow batch" | "one pull") {
  const governed = createHarness({ capacity: 1_200 });
  const facts = (number: number) =>
    pullData({
      number,
      isDraft: true,
      url: `https://forge.example/example-owner/sample/pull/${number}`,
      headRefOid: headOf(number),
      headRef: { target: { oid: headOf(number), statusCheckRollup: null } },
      baseRef: { target: { oid: BASE, file: null } },
      reviewThreads: { ...list([]), totalCount: 0 },
    });
  const identity = {
    databaseId: REPO_ID,
    owner: { databaseId: OWNER_ID },
    nameWithOwner: "Example-Owner/Sample",
  };
  let requests = 0;
  let comparisons = 0;
  const reader = createGithubReader({
    forgeId: FORGE,
    repositories: [REPOSITORY],
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    governed,
    key: TRACKER,
    requestId: () => uniqueRequestId("budget"),
    comparisonFiles: true,
    tracksReadiness: () => true,
    async transport({ operation, query, variables }) {
      requests++;
      if (delayMs > 0) await governed.clock.advance(delayMs);
      if (operation === "JigCompareFiles") {
        comparisons++;
        return success({
          base_commit: { sha: BASE },
          merge_base_commit: { sha: BASE },
          files: [],
        });
      }
      const aliases = [
        ...query.matchAll(/(pull\d+): pullRequest\(number: (\d+)\)/g),
      ];
      if (aliases.length > 0 && broken === "batch")
        return refused("invalid-reply");
      if (aliases.length > 0 && broken === "slow batch") {
        await governed.clock.advance(10_001);
        return refused("invalid-reply");
      }
      const failed = aliases.length > 0 && broken === "one pull";
      const data = {
        repository: {
          ...identity,
          ...(aliases.length
            ? Object.fromEntries(
                aliases.map(([, alias, number]) => [
                  String(alias),
                  facts(Number(number)),
                ]),
              )
            : { pullRequest: facts(Number(variables.number)) }),
          ...(failed ? { pull1: null } : {}),
        },
      };
      return failed
        ? success(data, [{ path: ["repository", "pull1"] }])
        : success(data);
    },
  });
  return {
    reader,
    clock: governed.clock,
    counts: () => ({ comparisons, requests }),
  };
}

test("40 open pulls stay inside the hourly budget with fresh evidence", async () => {
  // Thousands of commits, none of which has to survive a crash.
  using database = openIntakeStorage(memoryScratchRoot());
  const { storage } = database;
  const { reader, clock, counts } = standIn();
  const nowMs = clock.wallMs;
  const refresher = createSourceRefresher({
    storage,
    readers: [reader],
    nowMs,
  });
  const lister = createPullLister({
    targets: () => targets,
    reader,
    refresher,
    onDefect: ({ cause }) => {
      throw new Error(cause);
    },
  });
  const signal = new AbortController().signal;
  for (let pass = 0; pass < 40; pass++) {
    expect(await lister.list(REPOSITORY.repositoryId, signal)).toEqual({
      read: 40,
      holdUntilAtMs: null,
    });
    for (const { partition, target, number } of targets)
      expect(storage.sourceItem(partition, target)).toMatchObject({
        headSha: headOf(number),
        readinessExpiresAtMs: nowMs() + 120_000,
      });
    await clock.advance(90_000);
  }
  expect(counts()).toEqual({ comparisons: 40, requests: 280 });
}, 90_000);

test("a slow batch gives each comparison its own deadline and preserves the first page time", async () => {
  const { reader, clock } = standIn(1_000);
  const startedAtMs = clock.wallMs();
  const answers = await reader.readPulls(
    REPOSITORY.repositoryId,
    targets.slice(0, 8),
  );
  expect(answers).toHaveLength(8);
  for (const [index, answer] of answers.entries())
    expect(answer).toMatchObject({
      ok: true,
      value: {
        reads: [{ observation: { observedAtMs: startedAtMs } }],
        pullReadiness: { changedFiles: { headSha: headOf(index + 1) } },
      },
    });
});

test("a failed batch cannot hold back a newer delivery", async () => {
  using database = openIntakeStorage();
  const { storage } = database;
  const { reader, clock } = standIn();
  const refresher = createSourceRefresher({
    storage,
    readers: [reader],
    nowMs: clock.wallMs,
  });
  const result = await refresher.refreshBatch([PULL], async () => {
    deliver(storage, PULL);
    throw new Error("transport failed");
  });
  expect(result).toMatchObject([{ kind: "unread", reason: "stale-evidence" }]);
});

test.each([
  // The query, then three requests for each of the three pulls.
  ["batch", 10],
  ["slow batch", 10],
  // The query and two requests for each pull, and one pull read again alone.
  ["one pull", 8],
] as const)(
  "a refused %s holds back no pull that answers alone",
  async (broken, requests) => {
    using database = openIntakeStorage();
    const { storage } = database;
    const { reader, clock, counts } = standIn(0, broken);
    const refresher = createSourceRefresher({
      storage,
      readers: [reader],
      nowMs: clock.wallMs,
    });
    const batch = targets.slice(0, 3);
    const results = await refresher.refreshBatch(batch, (idle) =>
      reader.readPulls(REPOSITORY.repositoryId, idle),
    );
    expect(results).toEqual(batch.map(() => ({ kind: "refreshed" })));
    for (const { partition, target, number } of batch)
      expect(storage.sourceItem(partition, target)).toMatchObject({
        headSha: headOf(number),
      });
    expect(counts().requests).toBe(requests);
  },
);

describe("a managed pull's repair read with the background share spent", () => {
  /** Only pull 2 is the Hub's own, and only its reads may use the reserve. */
  function open() {
    const database = openIntakeStorage();
    let nowMs = CLOCK_MS;
    const asked: string[] = [];
    const refresher = createSourceRefresher({
      storage: database.storage,
      nowMs: () => nowMs,
      readers: [
        {
          subjectOf: () => ({
            kind: "repository",
            forgeId: FORGE,
            ownerId: REPOSITORY.ownerId,
            repoId: REPOSITORY.repositoryId,
          }),
          isManaged: ({ target }: SourceTarget) => target === '["pull",2]',
          async read({ target }, _signal, priority) {
            asked.push(target);
            return priority === "repair"
              ? { ok: true, value: { kind: "absent", authorityGeneration: 1 } }
              : unread("budget-exhausted", nowMs + 3_000_000);
          },
        } as Partial<SourceReader> as SourceReader,
      ],
    });
    const pull = (number: number) => ({
      partition: PULL.partition,
      target: JSON.stringify(["pull", number]),
    });
    return {
      ...database,
      asked,
      pull,
      wait: (ms: number) => {
        nowMs += ms;
      },
      pass: () => refresher.refreshPending(PULL.partition, { limit: 10 }),
    };
  }

  test("does not wait behind another pull's background read", async () => {
    const hub = open();
    using _ = hub;
    for (const number of [1, 2]) deliver(hub.storage, hub.pull(number));
    await hub.pass();
    expect(hub.asked).toEqual(['["pull",1]', '["pull",2]']);
  });

  test("still uses the reserve after a short hold ended", async () => {
    const hub = open();
    using _ = hub;
    deliver(hub.storage, hub.pull(2));
    const captured = hub.storage.captureSourceTarget(hub.pull(2));
    hub.storage.recordCoverageGap({
      ...hub.pull(2),
      watermark: captured.watermark,
      reason: "quota-wait",
      observedAtMs: CLOCK_MS,
      holdUntilAtMs: CLOCK_MS + 60_000,
    });
    expect(await hub.pass()).toEqual([]);
    hub.wait(60_000);
    expect(await hub.pass()).toMatchObject([{ result: { kind: "absent" } }]);
  });
});
