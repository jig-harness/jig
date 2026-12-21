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
  list,
  PULL,
  pullData,
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";

test("40 open pulls stay inside the hourly budget with fresh evidence", async () => {
  using database = openIntakeStorage();
  const { storage } = database;
  const governed = createHarness({ capacity: 1_200 });
  const nowMs = governed.clock.wallMs;
  const targets = Array.from({ length: 40 }, (_, index) => {
    const number = index + 1;
    return {
      ...PULL,
      target: JSON.stringify(["pull", number]),
      number,
    };
  });
  const headOf = (number: number) => number.toString(16).padStart(40, HEAD[0]);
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
    await governed.clock.advance(90_000);
  }
  expect(comparisons).toBe(40);
  expect(requests).toBe(280);
});
