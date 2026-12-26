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
        teams: { team: { repositories: ["sample/widgets"] } },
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

function filedResponse(nodes: readonly object[], hasNextPage = false) {
  return Response.json({
    data: {
      organization: { id: "org" },
      viewer: { id: "jig" },
      team: {
        id: "team",
        byId: { nodes: [] },
        byMark: {
          nodes,
          pageInfo: { hasNextPage },
        },
      },
    },
  });
}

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
        filedResponse([
          {
            id: "filed-1",
            identifier: "ENG-1000",
            title: "Deferred",
            url: "https://linear.example/issue/ENG-1000",
            description: `Details\n\n${mark}`,
            updatedAt: "2026-12-20T01:00:00Z",
            creator: { id: "jig" },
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
        ]),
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

test("a Linear issue that somebody else filed never counts as Jig's", async () => {
  const mark = "<!-- jig:followup abc 123 -->";
  const issueBy = (creator: object | null) => ({
    id: "filed-1",
    title: "Deferred",
    url: "https://linear.example/issue/ENG-1000",
    description: `Details\n\n${mark}`,
    updatedAt: "2026-12-20T01:00:00Z",
    creator,
    relations: { nodes: [{ type: "related", relatedIssue: { id: "src-1" } }] },
    inverseRelations: { nodes: [] },
  });
  const look = async (nodes: readonly object[]) => {
    await using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => filedResponse(nodes),
    });
    const client = linearClient("org", server.url.href, () => "sample-token");
    return {
      filed: await client.filed("team", "src-1", mark, 0),
      incomplete: await client.incompleteFiling("team", "other", mark),
    };
  };
  for (const creator of [{ id: "somebody" }, null])
    expect(await look([issueBy(creator)])).toEqual({
      filed: undefined,
      incomplete: undefined,
    });
  // Jig's own is found behind it.
  const own = { ...issueBy({ id: "jig" }), id: "filed-2" };
  expect(await look([issueBy({ id: "somebody" }), own])).toMatchObject({
    filed: { url: own.url },
    incomplete: { title: "Deferred" },
  });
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
      return filedResponse([
        {
          id: "filed-1",
          identifier: "ENG-1000",
          title: "Deferred",
          url: "https://linear.example/issue/ENG-1000",
          description: `Details\n\n${mark}`,
          updatedAt: "2026-12-20T01:00:00Z",
          creator: { id: "jig" },
          relations: { nodes: [], pageInfo: { hasNextPage: false } },
          inverseRelations: {
            nodes: related ? [{ type: "related", issue: { id: "src-1" } }] : [],
            pageInfo: { hasNextPage: false },
          },
        },
      ]);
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

test("Linear follow-ups share one stable issue ID per merge and ignore comment marks", async () => {
  const seenIds: string[] = [];
  const createdIds: string[] = [];
  const createdInputs: Record<string, unknown>[] = [];
  const commentOnly = "<!-- jig:followup abc -->";
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const { query, variables } = (await req.json()) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (query.includes("JigHostLinearIssue")) {
        return Response.json({
          data: {
            organization: { id: "org" },
            viewer: { id: "viewer-1", displayName: "Bot" },
            team: {
              id: "team",
              states: {
                nodes: [{ id: "st-backlog", name: "Backlog", type: "backlog" }],
              },
              issues: {
                nodes: [
                  {
                    id: "src-1",
                    identifier: "ENG-1",
                    title: "Source",
                    description: "",
                    url: "https://linear.example/issue/ENG-1",
                    trashed: false,
                    updatedAt: "2026-12-20T01:00:00Z",
                    state: { id: "st-done", name: "Done", type: "completed" },
                    assignee: null,
                    labels: { nodes: [], pageInfo: { hasNextPage: false } },
                    comments: {
                      nodes: [],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                    attachments: { nodes: [] },
                    relations: { nodes: [] },
                    inverseRelations: { nodes: [] },
                  },
                ],
              },
            },
          },
        });
      }
      if (query.includes("issueCreate")) {
        const input = (variables.input ?? {}) as Record<string, unknown>;
        createdInputs.push(input);
        createdIds.push(String(input.id ?? ""));
        return Response.json({
          data: {
            issueCreate: {
              success: true,
              issue: {
                id: input.id,
                identifier: "ENG-1000",
                url: "https://linear.example/issue/ENG-1000",
                updatedAt: "2026-12-20T01:00:00Z",
              },
            },
          },
        });
      }
      if (query.includes("issueRelationCreate")) {
        return Response.json({
          data: { issueRelationCreate: { success: true } },
        });
      }
      seenIds.push(String(variables.id ?? ""));
      return filedResponse([
        {
          id: "comment-bearing-issue",
          identifier: "ENG-999",
          title: "Quoted comment mark",
          url: "https://linear.example/issue/ENG-999",
          description: `Quoted ${commentOnly}`,
          updatedAt: "2026-12-20T01:00:00Z",
          creator: { id: "jig" },
          relations: {
            nodes: [{ type: "related", relatedIssue: { id: "src-1" } }],
            pageInfo: { hasNextPage: false },
          },
          inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      ]);
    },
  });
  const client = linearClient("org", server.url.href, () => "sample-token");
  // A quoted comment mark must not satisfy a filing lookup.
  expect(
    await client.filed("team", "src-1", "<!-- jig:followup abc ", 0),
  ).toBeUndefined();
  await client.createFollowup(
    "team",
    "src-1",
    "Title one",
    "Details",
    "<!-- jig:followup abc 111 -->",
  );
  await client.createFollowup(
    "team",
    "src-1",
    "Title two",
    "Details",
    "<!-- jig:followup abc 222 -->",
  );
  expect(createdIds).toHaveLength(2);
  expect(createdIds[0]).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(new Set(seenIds).size).toBe(1);
  expect(createdIds[1]).toBe(createdIds[0]);
  expect(createdInputs[0]?.assigneeId).toBeNull();
  expect(createdInputs[0]?.labelIds).toBeUndefined();
});

test("reconciling a Linear follow-up rechecks after a refused issueCreate", async () => {
  const mark = "<!-- jig:followup abc 789 -->";
  let reads = 0;
  let relationCreates = 0;
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const { query, variables } = (await req.json()) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (query.includes("JigHostLinearIssue")) {
        return Response.json({
          data: {
            organization: { id: "org" },
            viewer: { id: "viewer-1", displayName: "Bot" },
            team: {
              id: "team",
              states: {
                nodes: [{ id: "st-backlog", name: "Backlog", type: "backlog" }],
              },
              issues: {
                nodes: [
                  {
                    id: "src-1",
                    identifier: "ENG-1",
                    title: "Source",
                    description: "",
                    url: "https://linear.example/issue/ENG-1",
                    trashed: false,
                    updatedAt: "2026-12-20T01:00:00Z",
                    state: { id: "st-done", name: "Done", type: "completed" },
                    assignee: null,
                    labels: { nodes: [], pageInfo: { hasNextPage: false } },
                    comments: {
                      nodes: [],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                    attachments: { nodes: [] },
                    relations: { nodes: [] },
                    inverseRelations: { nodes: [] },
                  },
                ],
              },
            },
          },
        });
      }
      if (query.includes("issueCreate")) {
        return Response.json({
          data: { issueCreate: { success: false, issue: null } },
        });
      }
      if (query.includes("issueRelationCreate")) {
        relationCreates += 1;
        return Response.json({
          data: { issueRelationCreate: { success: true } },
        });
      }
      reads += 1;
      if (reads === 1) return filedResponse([]);
      // Second lookup finds the issue by deterministic ID with description HTML stripped.
      return Response.json({
        data: {
          organization: { id: "org" },
          viewer: { id: "jig" },
          team: {
            id: "team",
            byId: {
              nodes: [
                {
                  id: variables.id,
                  identifier: "ENG-1001",
                  title: "Earlier deferral",
                  url: "https://linear.example/issue/ENG-1001",
                  description: "Plain description without HTML",
                  updatedAt: "2026-12-20T01:00:00Z",
                  creator: { id: "jig" },
                  relations: { nodes: [], pageInfo: { hasNextPage: false } },
                  inverseRelations: {
                    nodes: [],
                    pageInfo: { hasNextPage: false },
                  },
                },
              ],
            },
            byMark: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        },
      });
    },
  });
  const client = linearClient("org", server.url.href, () => "sample-token");
  const written = await client.createFollowup(
    "team",
    "src-1",
    "New deferral",
    `Details\n\n${mark}`,
    mark,
  );
  // The caller can tell that the issue holds other work than it asked for.
  expect(written).toMatchObject({
    url: "https://linear.example/issue/ENG-1001",
    filed: {
      title: "Earlier deferral",
      body: "Plain description without HTML",
    },
  });
  expect(relationCreates).toBe(1);
});

/** An upper bound of the complexity that Linear counts for a query whose
 * connections all name their page size: 0.1 for a property, 1 for an object,
 * and everything inside a connection times its page size. It reads names,
 * aliases, arguments without nested parentheses and selections, and refuses
 * any other syntax. */
function queryComplexity(query: string): number {
  const text = query.slice(query.indexOf("{"));
  const tokens =
    /\s*(?:(?:\w+:\s*)?(?<name>\w+)(?<args>\([^()]*\))?|(?<open>\{)|(?<close>\}))\s*/y;
  const costs = [0];
  const pages: number[] = [];
  let page: number | undefined;
  while (tokens.lastIndex < text.length) {
    const at = tokens.lastIndex;
    const found = tokens.exec(text)?.groups;
    if (!found) throw new Error(`Unmodeled query syntax: ${text.slice(at)}`);
    if (found.name) {
      page = Number(/\bfirst: (\d+)/.exec(found.args ?? "")?.[1] ?? 1);
      costs.push((costs.pop() ?? 0) + 0.1);
    } else if (found.open) {
      pages.push(page ?? 1);
      costs.push(0);
    } else {
      const inside = costs.pop() ?? 0;
      costs.push((costs.pop() ?? 0) + 1 + inside * (pages.pop() ?? 1));
    }
  }
  return costs[0] ?? 0;
}

test("the lookup of a filed follow-up stays below Linear's query complexity limit", async () => {
  expect(
    queryComplexity("query Q { a(first: 50) { nodes { id b { id } } } }"),
  ).toBeGreaterThan(50 * 2.2);
  const queries: string[] = [];
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      queries.push(((await req.json()) as { query: string }).query);
      return filedResponse([], true);
    },
  });
  const client = linearClient("org", server.url.href, () => "sample-token");
  // More issues than the page holds are never read as "not filed".
  await expect(
    client.filed("team", "src-1", "<!-- jig:followup abc 123 -->", 0),
  ).rejects.toThrow("more matching issues than one page");
  expect(queries).toHaveLength(1);
  expect(queryComplexity(queries[0] ?? "")).toBeLessThan(5_000);
});
