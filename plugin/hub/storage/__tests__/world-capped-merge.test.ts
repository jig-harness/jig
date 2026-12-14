/**
 * hub: how the store confirms a merged pull request's read the hub held at
 * its fact cap, as the dispatcher reads it (`dispatch/lib/hub-forge-facts.ts`).
 * The held read's header facts are confirmed with its `pullReadIncomplete`
 * reason, so the dispatcher serves the merge from the copy; its comments,
 * which an earlier read left, are not served. A header fact the held read
 * could not replace, because the copy already holds a newer value a webhook
 * delivered, keeps its earlier confirmation, and the dispatcher does not
 * serve the merge; a fact a webhook replaces afterwards keeps that
 * confirmation but is written later, and is not served either.
 */
import { expect, test } from "bun:test";
import {
  heldComments,
  heldMerge,
} from "../../../dispatch/lib/hub-forge-facts.ts";
import type { HubHeld } from "../../../dispatch/lib/hub-tick.ts";
import { parseMs } from "../../../shared/time.ts";
import { repositoryPartition } from "../../core/partitions.ts";
import {
  PULL_READ_INCOMPLETE,
  readWorldTargets,
  type TargetWrite,
  writeWorld,
} from "../../core/world-operations.ts";
import {
  mergedPull,
  readCappedPull,
  repository,
  unitAt,
} from "../../core/__tests__/capped-pull-fixture.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const now = 1_800_000_000_000;
const merged = mergedPull(now);
const partition = repositoryPartition(repository);
const context = unitAt(now);

/** An earlier, whole read of PR #7, at `at`: another title and a comment. */
const earlier = (at: number): TargetWrite => {
  const version = parseMs(merged.updated_at) - 60_000;
  return {
    target: "pull:7",
    kind: "pull",
    open: { value: false, version },
    facts: [
      { fact: "title", value: "Earlier", version },
      { fact: "commentsHeld", value: true, version: at },
      {
        fact: "comment:9",
        value: {
          author: "maintainer",
          association: "MEMBER",
          body: "an earlier marker",
          createdAt: merged.created_at,
          updatedAt: merged.created_at,
          url: `${merged.html_url}#issuecomment-9`,
        },
        version: at,
      },
      { fact: PULL_READ_INCOMPLETE, value: false, version: at },
    ],
  };
};

/** The store, holding `writes` in turn, each with its read (null for a webhook's). */
async function stored(
  writes: ReadonlyArray<{
    write: TargetWrite;
    readAt: number | null;
    /** When the write commits; its read's time when absent. */
    at?: number;
  }>,
): Promise<HubHeld> {
  const sqlite = openHubSqlite(":memory:");
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  try {
    const storage = createStorage(sqlite.value.db, sqlite.value);
    for (const { write, readAt, at } of writes) {
      const saved = await storage.run(context, partition, writeWorld, {
        writes: [write],
        read: readAt === null ? null : { at: readAt, swept: false },
        now: at ?? readAt ?? now,
        applied: [],
      });
      expect(saved.ok).toBe(true);
    }
    const copy = await storage.run(context, partition, readWorldTargets, {
      targets: ["pull:7"],
    });
    if (!copy.ok || copy.value[0] === undefined)
      throw new Error("the store holds no copy of PR #7");
    return copy.value[0] as unknown as HubHeld;
  } finally {
    sqlite.value.close();
  }
}

/** The held read of PR #7 at `now`. */
async function cappedWrite(): Promise<TargetWrite> {
  const answer = await readCappedPull(now);
  if (!answer.ok || answer.value.writes[0] === undefined)
    throw new Error("the capped read wrote nothing");
  return answer.value.writes[0];
}

test("the store confirms a capped merge's header with its hold, so the merge is served and its earlier comments are not", async () => {
  const copy = await stored([
    { write: earlier(now - 600_000), readAt: now - 600_000 },
    { write: await cappedWrite(), readAt: now },
  ]);
  expect(copy.facts[PULL_READ_INCOMPLETE]).toMatchObject({
    value: "the hub's pull request read exceeded its fact cap",
    confirmedAt: now,
  });
  expect(heldMerge(copy, true)).toEqual({
    ok: true,
    value: {
      number: 7,
      url: merged.html_url,
      title: "Work",
      head: "feature/7",
      headOid: merged.head.sha,
      mergeOid: merged.merge_commit_sha,
      mergedAt: merged.merged_at,
      createdAt: merged.created_at,
      labels: ["area:dispatch", "drive"],
      body: "Closes #3",
    },
  });
  // The earlier read's comment is still held, but not served.
  expect(copy.facts["comment:9"]?.value).not.toBeNull();
  expect(heldComments(copy)).toBeNull();
});

test("a header fact a newer webhook value kept from the capped read stays confirmed by the earlier read, and the merge is not served", async () => {
  const renamed: TargetWrite = {
    target: "pull:7",
    kind: "pull",
    facts: [
      {
        fact: "title",
        value: "Renamed",
        version: parseMs(merged.updated_at) + 60_000,
      },
    ],
  };
  const copy = await stored([
    { write: earlier(now - 600_000), readAt: now - 600_000 },
    { write: renamed, readAt: null },
    { write: await cappedWrite(), readAt: now },
  ]);
  expect(copy.facts.title).toMatchObject({
    value: "Renamed",
    confirmedAt: now - 600_000,
  });
  expect(heldMerge(copy, true)).toEqual({
    ok: false,
    failure: expect.objectContaining({
      code: "not-held",
      reason:
        "the copy of PR #7 is incomplete (the hub's pull request read exceeded its fact cap)",
    }),
  });
});

test("a header fact a webhook replaced after the capped read carries its value but not the read, and the merge is not served", async () => {
  const renamed: TargetWrite = {
    target: "pull:7",
    kind: "pull",
    facts: [
      {
        fact: "title",
        value: "Renamed",
        version: parseMs(merged.updated_at) + 60_000,
      },
    ],
  };
  const copy = await stored([
    { write: earlier(now - 600_000), readAt: now - 600_000 },
    { write: await cappedWrite(), readAt: now },
    { write: renamed, readAt: null, at: now + 60_000 },
  ]);
  expect(copy.facts.title).toMatchObject({
    value: "Renamed",
    confirmedAt: now,
    copiedAt: now + 60_000,
  });
  expect(heldMerge(copy, true)).toEqual({
    ok: false,
    failure: expect.objectContaining({
      code: "not-held",
      reason:
        "the copy of PR #7 is incomplete (the hub's pull request read exceeded its fact cap)",
    }),
  });
});
