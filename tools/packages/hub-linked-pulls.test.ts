// Scope: how a person's dispatch or retry reads and names the pull requests
// that keep an issue from starting, when there are many of them.
import { expect, test } from "bun:test";
import type { LinkedPull } from "../../packages/hub/src/storage/index.ts";
import {
  asSentence,
  forOperator,
  pullOpenReason,
  pullsAfterReading,
  type RefusalReader,
} from "../../packages/hub/src/viewer/linked-pulls.ts";

/** The longest owner and repository names GitHub allows. */
const LONG = `${"o".repeat(39)}/${"r".repeat(100)}`;

const stale = (count: number, repositoryId = "1001"): LinkedPull[] =>
  Array.from({ length: count }, (_, index) => ({
    partition: `repo ${repositoryId}`,
    target: `["pull",${index + 1}]`,
    repositoryId,
    number: 100_000_000_000_000 + index,
    current: false,
  }));

test("a refusal with many pull requests in the way fits the protocol's reason", () => {
  const pulls = stale(12);
  const reason = asSentence(
    pullOpenReason(
      { pulls, unread: pulls.slice(0, 6) },
      forOperator({ nameOf: () => LONG }),
    ),
  );
  expect(reason.length).toBeLessThanOrEqual(512);
  expect(reason).toContain(`${LONG}#100000000000000 changed`);
  expect(reason).toMatch(/and \d+ more\.$/);
});

test("pull requests that cannot be read do not keep the others from ever being read", async () => {
  const pulls = stale(6);
  const tried = new Set<string>();
  const hub = { linkedPullsInTheWay: () => pulls };
  const refresher = {
    async refresh({ target }: { target: string }) {
      tried.add(target);
      return { kind: "refused", code: "busy" } as const;
    },
  };
  for (let round = 0; round < 30; round += 1)
    await pullsAfterReading(
      hub,
      forOperator({ refresher, nameOf: () => undefined }),
      "issue:forge:1001:12",
      AbortSignal.timeout(5_000),
    );
  expect(tried.size).toBe(pulls.length);
});

/** Reads for a person who may see repository 1001 and no other. */
const readerOf = (refresher: RefusalReader["refresher"]): RefusalReader => ({
  refresher,
  nameOf: (repositoryId) => repositoryId,
  mayRead: (repository) => repository === "1001",
});

test("what the reader may see is read first, however many others there are", async () => {
  const seen = stale(2);
  const pulls = [...stale(9, "1002"), ...seen];
  for (let round = 0; round < 30; round += 1) {
    const tried: string[] = [];
    const { unread } = await pullsAfterReading(
      { linkedPullsInTheWay: () => pulls },
      readerOf({
        async refresh({ partition }) {
          tried.push(partition);
          return { kind: "refused", code: "busy" };
        },
      }),
      "issue:forge:1001:12",
      AbortSignal.timeout(5_000),
    );
    expect(tried).toHaveLength(4);
    expect(unread).toEqual(expect.arrayContaining(seen));
  }
});

test("the reads of one request run side by side", async () => {
  let running = 0;
  let most = 0;
  await pullsAfterReading(
    { linkedPullsInTheWay: () => stale(4, "1002") },
    readerOf({
      async refresh() {
        running += 1;
        most = Math.max(most, running);
        await Promise.resolve();
        running -= 1;
        return { kind: "refreshed" };
      },
    }),
    "issue:forge:1001:12",
    AbortSignal.timeout(5_000),
  );
  expect(most).toBe(4);
});
