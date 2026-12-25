// Scope: how a person's dispatch or retry reads and names the pull requests
// that keep an issue from starting, when there are many of them.
import { expect, test } from "bun:test";
import type { LinkedPull } from "../../packages/hub/src/storage/index.ts";
import {
  asSentence,
  forOperator,
  pullOpenReason,
  pullsAfterReading,
} from "../../packages/hub/src/viewer/linked-pulls.ts";

/** The longest owner and repository names GitHub allows. */
const LONG = `${"o".repeat(39)}/${"r".repeat(100)}`;

const stale = (count: number): LinkedPull[] =>
  Array.from({ length: count }, (_, index) => ({
    partition: "repo",
    target: `["pull",${index + 1}]`,
    repositoryId: "1001",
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
      { refresher, nameOf: () => undefined },
      "issue:forge:1001:12",
      AbortSignal.timeout(5_000),
    );
  expect(tried.size).toBe(pulls.length);
});
