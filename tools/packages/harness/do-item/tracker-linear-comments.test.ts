/**
 * The Linear adapter's comment facts name each comment's author, its link
 * and its last edit, read in the same request as its body and trust, so a
 * reader of a person's answer on an item needs no second request.
 */
import { describe, expect, it } from "bun:test";
import { parseTrackerConfig } from "../../../../plugin/shared/tracker/config.ts";
import {
  LinearApiError,
  type LinearTransport,
  linearTracker,
} from "../../../../packages/harness/src/shared/tracker/linear.ts";
import { parseMs } from "../../../../plugin/shared/time.ts";

import { failureExit } from "../../../../packages/harness/src/shared/pickup/failure-exit.ts";
import { issueResult } from "../../../../packages/harness/src/skills/do-item/get_issue.ts";

const STATES = parseTrackerConfig({}).states;

function tracker(nodes: unknown[]) {
  const queries: string[] = [];
  const transport: LinearTransport = async (query) => {
    queries.push(query);
    return {
      issue: {
        id: "uuid-1",
        comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
      },
    };
  };
  return {
    t: linearTracker({ team: "ENG", states: STATES, transport }),
    queries,
  };
}

describe("Linear adapter: comment authors", () => {
  it("lists each comment with its author and what Linear vouches for about them", async () => {
    const { t } = tracker([
      {
        id: "c1",
        body: "a",
        createdAt: "2026-01-01T00:00:00Z",
        user: {
          id: "u1",
          name: "Dana",
          guest: false,
          teams: { nodes: [{ key: "ENG" }] },
        },
      },
      {
        id: "c2",
        body: "b",
        createdAt: "2026-01-02T00:00:00Z",
        user: { id: "u2", name: "Visitor", guest: true },
      },
      { id: "c3", body: "c", createdAt: "2026-01-03T00:00:00Z", user: null },
    ]);
    expect(await t.listComments("ENG-1")).toEqual([
      {
        body: "a",
        createdAt: "2026-01-01T00:00:00Z",
        author: "Dana",
        authorAssociation: "MEMBER",
      },
      {
        body: "b",
        createdAt: "2026-01-02T00:00:00Z",
        author: "Visitor",
        authorAssociation: "GUEST",
      },
      {
        body: "c",
        createdAt: "2026-01-03T00:00:00Z",
        authorAssociation: "UNKNOWN",
      },
    ]);
  });

  it("keeps a malformed edit time as written so the answer reader rejects the comment", async () => {
    const { t } = tracker([
      {
        id: "c1",
        body: "answer pickup: approve",
        createdAt: "2026-09-02T00:00:00.000Z",
        editedAt: "not-a-time",
        user: {
          id: "u-dana",
          name: "Dana Lee",
          guest: false,
          teams: { nodes: [{ key: "ENG" }] },
        },
      },
    ]);
    const { comments } = await t.issueComments("ENG-1");
    expect(comments[0]?.editedAt).toBe("not-a-time");
  });

  it("rejects a present non-string editedAt in issueComments and commentsContaining", async () => {
    const { t } = tracker([
      {
        id: "c1",
        body: "<!-- epic-acceptance-verdict: ACCEPT -->",
        createdAt: "2026-09-02T00:00:00.000Z",
        editedAt: 12345,
        user: {
          id: "u-dana",
          name: "Dana Lee",
          guest: false,
          teams: { nodes: [{ key: "ENG" }] },
        },
      },
    ]);
    await expect(t.issueComments("ENG-1")).rejects.toThrow(
      /unreadable comment node/,
    );
    const searchTracker = linearTracker({
      team: "ENG",
      states: STATES,
      transport: async () => ({
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              id: "c1",
              body: "<!-- epic-acceptance-verdict: ACCEPT -->",
              createdAt: "2026-09-02T00:00:00.000Z",
              editedAt: { at: "2026-09-02T01:00:00.000Z" },
              issue: { identifier: "ENG-1" },
              user: {
                id: "u-dana",
                name: "Dana Lee",
                guest: false,
                teams: { nodes: [{ key: "ENG" }] },
              },
            },
          ],
        },
      }),
    });
    await expect(
      searchTracker.commentsContaining({
        text: "epic-acceptance-verdict",
        issueLabel: "epic",
        createdIn: {
          sinceMs: parseMs("2026-09-01T00:00:00Z"),
          untilMs: parseMs("2026-09-10T00:00:00Z"),
        },
      }),
    ).rejects.toThrow(/unreadable node/);
  });

  it("names each comment's author, its link and its last edit, in one request", async () => {
    const { t, queries } = tracker([
      {
        id: "c2",
        url: "https://linear.app/acme/issue/ENG-1/x#comment-c2",
        body: "answer pickup: approve",
        createdAt: "2026-09-02T00:00:00.000Z",
        editedAt: "2026-09-02T01:00:00.000Z",
        user: {
          id: "u-dana",
          name: "Dana Lee",
          guest: false,
          teams: { nodes: [{ key: "ENG" }] },
        },
      },
      {
        id: "c1",
        url: "https://linear.app/acme/issue/ENG-1/x#comment-c1",
        body: "from an integration",
        createdAt: "2026-09-01T00:00:00.000Z",
        editedAt: null,
        user: null,
      },
    ]);
    expect(t.commentAuthors).toBe(true);
    const { comments } = await t.issueComments("ENG-1");
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("user { id name guest");
    expect(
      comments.map((c) => ({
        id: c.id,
        author: c.author,
        url: c.url,
        editedAt: c.editedAt,
        trusted: c.trusted,
      })),
    ).toEqual([
      {
        id: "c1",
        author: null,
        url: "https://linear.app/acme/issue/ENG-1/x#comment-c1",
        editedAt: null,
        trusted: false,
      },
      {
        id: "c2",
        author: { id: "u-dana", name: "Dana Lee" },
        url: "https://linear.app/acme/issue/ENG-1/x#comment-c2",
        editedAt: "2026-09-02T01:00:00.000Z",
        trusted: true,
      },
    ]);
  });
});

describe("Linear adapter: commenting on references", () => {
  const page = { pageInfo: { hasNextPage: false }, nodes: [] };
  function reference(archivedAt: string | null) {
    const queries: string[] = [];
    const t = linearTracker({
      team: "ENG",
      states: STATES,
      transport: async (query) => {
        queries.push(query);
        if (query.includes("commentCreate"))
          throw new LinearApiError("Entity not found: Issue", 400, "not-found");
        return {
          issue: {
            id: "uuid-1",
            identifier: "ENG-1",
            title: "Test",
            team: { id: "t", key: "ENG" },
            state: { name: "Todo", type: "unstarted" },
            priority: 2,
            children: page,
            labels: page,
            archivedAt,
            completedAt: "2026-01-14T00:00:00Z",
          },
        };
      },
    });
    return { t, queries };
  }

  it("requests and exposes the archive time on a single issue", async () => {
    const archivedAt = "2026-01-15T00:00:00Z";
    const { t, queries } = reference(archivedAt);
    const issue = await t.getIssue("ENG-1");
    expect(queries[0]).toContain("archivedAt");
    expect(issue?.archivedAt).toBe(archivedAt);
    expect(issue && issueResult(issue).archivedAt).toBe(archivedAt);
  });

  it("reads only the archive and completion times before a reference comment", async () => {
    const { t, queries } = reference("2026-01-15T00:00:00Z");
    expect(await t.archiveStatus?.("ENG-1")).toEqual({
      archivedAt: "2026-01-15T00:00:00Z",
      completedAt: "2026-01-14T00:00:00Z",
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("TrackerIssueArchiveStatus");
    expect(queries[0]).not.toContain("children");
    expect(queries[0]).not.toContain("labels");
  });

  it("keeps a missing comment target on a live issue as exit 10", async () => {
    const { t, queries } = reference(null);
    expect((await t.getIssue("ENG-1"))?.archivedAt).toBeNull();
    expect(
      await t.postComment("ENG-1", "reference").catch(failureExit),
    ).toMatchObject({
      code: 10,
      line: "NOT-FOUND: Entity not found: Issue",
    });
    expect(queries.at(-1)).toContain("commentCreate");
  });
});
