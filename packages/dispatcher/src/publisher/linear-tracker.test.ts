// Scope: what the follow-up of a Linear issue reads of its merge on GitHub.
import { expect, test } from "bun:test";
import { linearClient } from "./linear.ts";
import { followupTrackerFor } from "./linear-tracker.ts";
import type { PublisherSettings, tokenUse } from "./settings.ts";

test("a Linear follow-up knows how many commits its pull request had", async () => {
  const mergeSha = "a".repeat(40);
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        merged: true,
        merge_commit_sha: mergeSha,
        merged_at: "2026-12-20T00:00:00Z",
        body: "",
        commits: 3,
        head: { ref: "jig/issue-item-1" },
        base: { ref: "main" },
      }),
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const settings = {
    forge: { api: origin, git: origin },
    linear: {
      org: {
        tokenFile: "/nonexistent",
        endpoint: origin,
        teams: { team: { repository: "sample/widgets" } },
      },
    },
  } as unknown as PublisherSettings;
  const token = (() => "sample-token") as ReturnType<typeof tokenUse.of>;
  const { tracker } = followupTrackerFor(
    settings,
    "sample/widgets",
    { issueWorkId: "issue:org:team:item" },
    token,
  );
  // Without it, the files of the merge stay unknown and the owner is asked.
  expect(await tracker.merge(41, mergeSha)).toMatchObject({
    issue: "item",
    baseBranch: "main",
    commits: 3,
  });
});

test("a Linear issue counts as reopened only by a move back after the merge", async () => {
  const mergedAtMs = Date.UTC(2026, 11, 20);
  const move = (createdAt: string, from: string, to: string) => ({
    createdAt,
    fromState: { type: from },
    toState: { type: to },
  });
  const reopened = async (state: string, ...history: object[]) => {
    await using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({
          data: {
            organization: { id: "org" },
            team: {
              id: "team",
              issues: {
                nodes: [
                  {
                    id: "item",
                    state: { type: state },
                    history: {
                      nodes: history,
                      pageInfo: { hasNextPage: history.length >= 50 },
                    },
                  },
                ],
              },
            },
          },
        }),
    });
    const client = linearClient("org", server.url.href, () => "sample-token");
    return await client.reopened("team", "item", mergedAtMs);
  };
  const back = move("2026-12-20T01:00:00Z", "completed", "started");
  expect(await reopened("started", back)).toBe(true);
  expect(await reopened("completed", back)).toBe(false);
  expect(
    await reopened(
      "started",
      move("2026-12-20T01:00:00Z", "unstarted", "started"),
      move("2026-12-19T01:00:00Z", "completed", "started"),
    ),
  ).toBe(false);
  // More has happened since the merge than one page shows, so nobody can tell.
  const later = Array.from({ length: 50 }, () => ({
    createdAt: "2026-12-20T02:00:00Z",
  }));
  expect(await reopened("started", ...later)).toBe(true);
  const older = { createdAt: "2026-12-19T02:00:00Z" };
  expect(await reopened("started", ...later.slice(1), older)).toBe(false);
});
