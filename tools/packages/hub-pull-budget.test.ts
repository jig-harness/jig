import { expect, test } from "bun:test";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  createGithubReader,
  createPullLister,
  createSourceRefresher,
} from "../../packages/hub/src/intake/index.ts";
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
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";

const targets = Array.from({ length: 40 }, (_, index) => {
  const number = index + 1;
  return { ...PULL, target: JSON.stringify(["pull", number]), number };
});
const headOf = (number: number) => number.toString(16).padStart(40, HEAD[0]);

function standIn(delayMs = 0) {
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
      return success({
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
        },
      });
    },
  });
  return {
    reader,
    clock: governed.clock,
    counts: () => ({ comparisons, requests }),
  };
}

test("40 open pulls stay inside the hourly budget with fresh evidence", async () => {
  using database = openIntakeStorage();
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
});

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
