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

test("a Linear follow-up counts as filed only when related to the source issue", async () => {
  const mark = "<!-- jig:followup abc 123 -->";
  const filedWith = async (
    relations: { nodes: object[]; hasNextPage?: boolean },
    inverseRelations: { nodes: object[]; hasNextPage?: boolean },
  ) => {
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
                    id: "filed-1",
                    identifier: "ENG-1000",
                    url: "https://linear.example/issue/ENG-1000",
                    description: `Details\n\n${mark}`,
                    updatedAt: "2026-12-20T01:00:00Z",
                    relations: {
                      nodes: relations.nodes,
                      pageInfo: { hasNextPage: relations.hasNextPage ?? false },
                    },
                    inverseRelations: {
                      nodes: inverseRelations.nodes,
                      pageInfo: {
                        hasNextPage: inverseRelations.hasNextPage ?? false,
                      },
                    },
                  },
                ],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        }),
    });
    const client = linearClient("org", server.url.href, () => "sample-token");
    return await client.filed("team", "src-1", mark, 0);
  };

  // Unrelated, wrong relation type, or related to another issue all read as incomplete.
  expect(await filedWith({ nodes: [] }, { nodes: [] })).toBeUndefined();
  expect(
    await filedWith(
      { nodes: [{ type: "blocks", relatedIssue: { id: "src-1" } }] },
      { nodes: [] },
    ),
  ).toBeUndefined();
  expect(
    await filedWith(
      { nodes: [{ type: "related", relatedIssue: { id: "other" } }] },
      { nodes: [] },
    ),
  ).toBeUndefined();
  // Forward or inverse "related" relation settles the filing.
  expect(
    await filedWith(
      { nodes: [{ type: "related", relatedIssue: { id: "src-1" } }] },
      { nodes: [] },
    ),
  ).toMatchObject({ url: "https://linear.example/issue/ENG-1000" });
  expect(
    await filedWith(
      { nodes: [] },
      { nodes: [{ type: "related", issue: { id: "src-1" } }] },
    ),
  ).toMatchObject({ url: "https://linear.example/issue/ENG-1000" });
  // Unmatched relation pages fail closed instead of pretending the relation is absent.
  await expect(
    filedWith({ nodes: [], hasNextPage: true }, { nodes: [] }),
  ).rejects.toThrow("more relations than one page");
});

test("reconciling a Linear follow-up tolerates a duplicate-relation refusal when the relation exists", async () => {
  const mark = "<!-- jig:followup abc 456 -->";
  let reads = 0;
  let issueCreates = 0;
  let relationCreates = 0;
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const { query } = (await req.json()) as { query: string };
      if (query.includes("issueCreate")) {
        issueCreates += 1;
        return Response.json({ errors: [{ message: "unexpected" }] });
      }
      if (query.includes("issueRelationCreate")) {
        relationCreates += 1;
        return Response.json({
          data: { issueRelationCreate: { success: false } },
        });
      }
      reads += 1;
      const related = reads > 1;
      return Response.json({
        data: {
          organization: { id: "org" },
          team: {
            id: "team",
            issues: {
              nodes: [
                {
                  id: "filed-1",
                  identifier: "ENG-1000",
                  url: "https://linear.example/issue/ENG-1000",
                  description: `Details\n\n${mark}`,
                  updatedAt: "2026-12-20T01:00:00Z",
                  relations: { nodes: [], pageInfo: { hasNextPage: false } },
                  inverseRelations: {
                    nodes: related
                      ? [{ type: "related", issue: { id: "src-1" } }]
                      : [],
                    pageInfo: { hasNextPage: false },
                  },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      });
    },
  });
  const client = linearClient("org", server.url.href, () => "sample-token");
  const written = await client.createFollowup(
    "team",
    "src-1",
    "Deferred",
    `Details\n\n${mark}`,
    mark,
  );
  expect(written).toMatchObject({
    url: "https://linear.example/issue/ENG-1000",
  });
  expect(issueCreates).toBe(0);
  expect(relationCreates).toBe(1);
});
