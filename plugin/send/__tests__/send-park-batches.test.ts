import { afterEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  comment,
  ledgerOn,
  parkedLedger,
  pullRequest,
  REPO,
  type SendWorld,
  sendWorld,
} from "./send-fixtures.ts";

let world: SendWorld | undefined;
afterEach(() => world?.close());

function manyThreads(count: number, last?: Record<string, unknown> | null) {
  const w = sendWorld();
  world = w;
  w.env.ASK_FORGE_DELAY_MS = "10";
  const ledger = parkedLedger(12);
  ledger.parked = Array.from({ length: count }, (_, index) => {
    const key = `PRRT_park${index}`;
    const node = {
      repository: { nameWithOwner: REPO },
      pullRequest: { number: 12, repository: { nameWithOwner: REPO } },
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            author: { login: "reviewer" },
            authorAssociation: "MEMBER",
            createdAt: "2026-10-01T10:00:00Z",
            url: `https://example.test/review/${index}`,
            body: "Please review.",
          },
        ],
      },
    };
    const data =
      index === count - 1 && last !== undefined
        ? { node: last === null ? null : { ...node, ...last } }
        : { node };
    writeFileSync(join(w.dir, `thread-${key}.json`), JSON.stringify({ data }));
    return {
      key,
      kind: "thread",
      reason: "Keep it?",
      round: 2,
      at: "2026-11-01T09:00:00.000Z",
    };
  });
  pullRequest(
    w,
    12,
    [],
    [ledgerOn(701, ledger), comment(702, "Hello", "reviewer")],
  );
  return w;
}

const args = [
  `drive@${REPO}#12`,
  "answer",
  "PRRT_park0",
  "Keep it",
  "--dry-run",
];

for (const count of [60, 101]) {
  it(`reads ${count} parked threads within the answer deadline in batches of 100`, async () => {
    const w = manyThreads(count);
    const result = await w.send(args);
    expectSpawnExit(result, 0);
    const calls = w.calls();
    const batches = calls.filter((c) => c.includes("api graphql"));
    expect(batches).toHaveLength(Math.ceil(count / 100));
    expect(batches.map((c) => c.split("ids[]=").length - 1)).toEqual(
      count === 60 ? [60] : [100, 1],
    );
    // The transport can separately discover its quota owner with "api user --include".
    expect(calls.filter((c) => c.includes("api -i user"))).toHaveLength(1);
    expect(calls.some((c) => c.includes("api user --jq"))).toBe(false);
    expect(
      calls.filter((c) => c.includes("/collaborators/reviewer/permission")),
    ).toHaveLength(1);
    expect(w.writes()).toEqual([]);
  }, 60_000);
}

it("refuses a dry run for one key when a different thread in its batch failed", async () => {
  const w = manyThreads(60, null);
  const result = await w.send(args);
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain("not every place");
  expect(result.stderr).toContain("pull request comment");
  expect(result.stderr).toContain("answer <key>: choose <option> [<digest>]");
  expect(w.writes()).toEqual([]);
}, 60_000);

for (const [problem, patch] of Object.entries({
  "a different pull request": {
    pullRequest: { number: 13, repository: { nameWithOwner: REPO } },
  },
  "a different repository": { repository: { nameWithOwner: "other/repo" } },
  "a mismatched node id": { id: "PRRT_park0" },
  "a truncated comment page": {
    comments: { pageInfo: { hasNextPage: true }, nodes: [] },
  },
})) {
  it(`refuses an answer when a sibling thread returned ${problem}`, async () => {
    const w = manyThreads(2, patch);
    const result = await w.send(args);
    expectSpawnExit(result, 1);
    expect(result.stderr).toContain("not every place");
    expect(w.writes()).toEqual([]);
  }, 60_000);
}
